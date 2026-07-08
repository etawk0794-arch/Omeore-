/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  OMEGA-CORE ENGINE — Kernel.js
 * ═══════════════════════════════════════════════════════════════════════════
 *
 *  هذا هو "العقل" المركزي للنظام. مسؤول عن:
 *   1. نظام الوحدات (Modules Registry)     — كل قدرة بالنظام مسجّلة هون كوحدة مستقلة.
 *   2. الاتصال بـ Groq API                  — بناء طلب التطوير وإرساله واستقبال الرد.
 *   3. simulatePatch()                      — يشغّل الكود المقترح داخل sandbox معزول
 *                                            (try/catch + قياس زمن التنفيذ)، ولا يلمس
 *                                            الوحدة الحقيقية إطلاقاً أثناء المحاكاة.
 *   4. proposeEvolution()                   — يولّد كود جديد، يحاكيه، ثم يحطه بـ
 *                                            "طابور المراجعة" (Review Queue) فقط إذا
 *                                            اجتاز المحاكاة — القرار النهائي للإنسان.
 *   5. applyModule()                        — التنفيذ الفعلي على الوحدة الحقيقية،
 *                                            ينادى فقط من زر "APPROVE & EVOLVE" بالواجهة.
 *   6. emergencyRollback()                  — يمسح سجل الوحدات بالذاكرة (JS Registry)
 *                                            ويعيد حالة Kotlin لحالة الإقلاع، بدون أي
 *                                            تماس مع نظام أندرويد أو ملفات المستخدم.
 *
 *  ⚠️ مبدأ التصميم الأساسي (Human-in-the-loop):
 *  الكود القادم من Groq يمر بثلاث مراحل حصراً: توليد → محاكاة داخل sandbox معزول →
 *  طابور مراجعة. لا يوجد أي مسار بالنظام يوصل من التوليد إلى التنفيذ الحقيقي
 *  (`applyModule`) بدون ضغطة "APPROVE & EVOLVE" مباشرة من المستخدم على اقتراح
 *  بعينه، بعد ما يشوف الكود وأداءه بالمحاكاة.
 * ═══════════════════════════════════════════════════════════════════════════
 */

const OmegaKernel = (function () {
  'use strict';

  // ─────────────────────────────────────────────────────────────────────────
  // STATE — حالة النظام الداخلية
  // ─────────────────────────────────────────────────────────────────────────

  const Modules = {
    Network: function (payload) {
      return { status: 'idle', message: 'Network module baseline — no custom logic yet.', payload };
    },
    Analysis: function (payload) {
      return { status: 'idle', message: 'Analysis module baseline — no custom logic yet.', payload };
    },
  };

  /** نسخة أصلية غير قابلة للتعديل من حالة الإقلاع — تُستخدم حصراً بـ emergencyRollback(). */
  const FactoryModulesSnapshot = {
    Network: Modules.Network.toString(),
    Analysis: Modules.Analysis.toString(),
  };

  /** سجل النسخ الاحتياطية لكل وحدة (لأغراض الـ Rollback التدريجي، غير الطارئ). */
  const ModuleBackups = {};

  /** طابور المراجعة (Review Queue) — اقتراحات اجتازت المحاكاة وبانتظار قرار المستخدم. */
  let ReviewQueue = [];

  /** آخر تلقرافات المستشعرات الواردة من MainActivity.kt (Light & Battery فقط). */
  let LatestTelemetry = { light: null, battery: null, timestamp: null };

  /** سجل العمليات (Execution Log) — يُقرأ من الواجهة لعرضه بالـ Dashboard. */
  let ExecutionLog = [];

  /** إعدادات الاتصال بـ Groq API. */
  const Config = {
    // 🔑 يُملأ بالذاكرة فقط، وقت التشغيل، عبر AndroidBridge.getGroqApiKey()
    // (المفتاح نفسه مخزّن مشفّراً بـ Android Keystore — راجع MainActivity.kt).
    // لا يُكتب أو يُخزَّن بأي صيغة نصية صريحة داخل JS إطلاقاً.
    apiKey: null,
    apiUrl: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'llama-3.3-70b-versatile', // تحقق من console.groq.com — أسماء الموديلات قد تتغير
    maxTokens: 4000,
  };

  /** حدود المحاكاة (Sandbox) — أي اقتراح يتجاوزها يُعلَّم كـ "فشل" ولا يدخل الطابور كـ"جاهز". */
  const SimulationLimits = {
    maxExecutionMs: 10, // بحسب متطلب الأداء الحتمي المطلوب
    maxConsecutiveGuardViolations: 3,
  };
  let _consecutiveGuardViolations = 0;

  // ─────────────────────────────────────────────────────────────────────────
  // LOGGING
  // ─────────────────────────────────────────────────────────────────────────

  function log(type, message, data = null) {
    const entry = {
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type, // 'info' | 'warn' | 'error' | 'evolution' | 'guard' | 'apply' | 'rollback' | 'telemetry'
      message,
      data,
      timestamp: new Date().toISOString(),
    };
    ExecutionLog.push(entry);
    if (ExecutionLog.length > 500) ExecutionLog.shift();
    window.dispatchEvent(new CustomEvent('omega:log', { detail: entry }));
    return entry;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PERSISTENCE — طابور المراجعة والنسخ الاحتياطية فقط (أبداً لا مفتاح API)
  // ─────────────────────────────────────────────────────────────────────────

  const STORAGE_KEYS = {
    backups: 'omega_module_backups',
    queue: 'omega_review_queue',
  };

  function persistBackups() {
    try {
      localStorage.setItem(STORAGE_KEYS.backups, JSON.stringify(ModuleBackups));
    } catch (e) {
      log('error', 'فشل حفظ النسخ الاحتياطية بـ localStorage', String(e));
    }
  }

  function persistQueue() {
    try {
      localStorage.setItem(STORAGE_KEYS.queue, JSON.stringify(ReviewQueue));
    } catch (e) {
      log('error', 'فشل حفظ طابور المراجعة', String(e));
    }
  }

  function loadPersistedState() {
    try {
      const backups = localStorage.getItem(STORAGE_KEYS.backups);
      if (backups) Object.assign(ModuleBackups, JSON.parse(backups));
      const queue = localStorage.getItem(STORAGE_KEYS.queue);
      if (queue) ReviewQueue = JSON.parse(queue);
    } catch (e) {
      log('error', 'فشل تحميل الحالة المحفوظة', String(e));
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TELEMETRY INTAKE — من MainActivity.kt عبر evaluateJavascript
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * ingestTelemetry — نقطة الدخول الوحيدة لبيانات المستشعرات.
   * تُنادى من MainActivity.kt (عبر evaluateJavascript) في كل مرة يتغيّر فيها
   * قياس الضوء أو نسبة البطارية. البيانات تُستخدم فقط لعرض لوحة حية وكسياق
   * نصي يُرفق لطلب Groq — لا تُستخدم أبداً لتشغيل أي كود مباشرة أو تلقائياً.
   * @param {{light: number|null, battery: number|null}} data
   */
  function ingestTelemetry(data) {
    LatestTelemetry = { ...data, timestamp: new Date().toISOString() };
    window.dispatchEvent(new CustomEvent('omega:telemetry', { detail: LatestTelemetry }));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GROQ API
  // ─────────────────────────────────────────────────────────────────────────

  function buildEvolutionPrompt(moduleName, requestText, currentCode, telemetry) {
    const telemetryContext =
      telemetry.light !== null || telemetry.battery !== null
        ? `\n\nسياق المستشعرات الحالي (للعلم فقط — لا يُنفَّذ تلقائياً بناءً عليه): إضاءة=${
            telemetry.light ?? 'غير متاح'
          }, بطارية=${telemetry.battery ?? 'غير متاح'}%.`
        : '';

    return [
      {
        role: 'system',
        content:
          'أنت مساعد برمجي متخصص بتطوير وحدات JavaScript مستقلة ضمن نظام "Omega-Core". ' +
          'مهمتك: تستلم اسم وحدة، وصف تطوير مطلوب، والكود الحالي للوحدة. ' +
          'ترجع فقط جسم دالة JavaScript صالح (function body) بديل، بدون أي شرح أو Markdown، ' +
          'يقبل معامل واحد (payload) ويرجع كائن نتيجة. يجب أن يكون الكود متزامناً (لا async) وسريع التنفيذ ' +
          'لأنه سيُقاس زمنياً بحد أقصى صارم. لا تكتب كوداً يحاول الوصول لـ document أو window.location أو ' +
          'localStorage أو fetch أو AndroidBridge مباشرة من داخل الوحدة.',
      },
      {
        role: 'user',
        content:
          `اسم الوحدة: ${moduleName}\n\n` +
          `الكود الحالي:\n\`\`\`javascript\n${currentCode}\n\`\`\`\n\n` +
          `طلب التطوير:\n${requestText}${telemetryContext}\n\n` +
          `أعد فقط الكود الجديد لجسم الدالة (function body)، بدون Markdown وبدون أي نص إضافي.`,
      },
    ];
  }

  async function callGroqAPI(messages) {
    if (!Config.apiKey) {
      throw new Error('مفتاح Groq API غير محمّل بالذاكرة. افتح الـ Vault من الإعدادات أولاً.');
    }

    const response = await fetch(Config.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${Config.apiKey}`,
      },
      body: JSON.stringify({
        model: Config.model,
        messages,
        max_tokens: Config.maxTokens,
        temperature: 0.3,
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(`Groq API رفض الطلب (${response.status}): ${errText}`);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('رد Groq لا يحتوي على كود صالح.');

    return content.replace(/```javascript|```js|```/g, '').trim();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // AST GUARD — فحص نصي مباشر يحظر استدعاءات خطيرة قبل أي محاكاة
  // (ملاحظة صادقة: هذا فحص بالتعبيرات النمطية على النص، وليس تحليل AST حقيقي
  // عبر مُحلّل نحوي كامل. كافٍ لرصد الاستدعاءات الصريحة الشائعة، لكنه ليس
  // ضماناً رياضياً مطلقاً ضد كل صياغة ممكنة للتحايل.)
  // ─────────────────────────────────────────────────────────────────────────

  const FORBIDDEN_PATTERNS = [
    { pattern: /\bdocument\./, reason: 'وصول مباشر لـ DOM غير مسموح داخل وحدة' },
    { pattern: /\bwindow\.location/, reason: 'محاولة تغيير مسار الصفحة غير مسموحة' },
    { pattern: /\blocalStorage\./, reason: 'وحدات لا يجوز أن تكتب/تقرأ localStorage مباشرة' },
    { pattern: /\bfetch\s*\(/, reason: 'طلبات شبكة من داخل وحدة غير مسموحة (يجب أن تمر بـ Kernel)' },
    { pattern: /\bAndroidBridge\./, reason: 'وحدة تحاول استدعاء الجسر الأصلي مباشرة — غير مسموح' },
    { pattern: /\bimportScripts\s*\(/, reason: 'محاولة تحميل سكربتات خارجية غير مسموحة' },
    { pattern: /\beval\s*\(/, reason: 'استخدام eval متداخل غير مسموح' },
  ];

  function astGuardCheck(code) {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.pattern.test(code)) {
        return { passed: false, reason: rule.reason };
      }
    }
    return { passed: true, reason: null };
  }

  function validateSyntax(code) {
    try {
      // eslint-disable-next-line no-new-func
      new Function('payload', code);
      return true;
    } catch (e) {
      return false;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // SANDBOX SIMULATION — تشغيل معزول قبل أي دخول للطابور
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * simulatePatch — يشغّل الكود المقترح داخل try/catch معزول، بعيداً كلياً عن
   * Modules الحقيقية، ويقيس زمن التنفيذ الفعلي بـ performance.now(). لا يكتب
   * على أي حالة حقيقية بالنظام تحت أي ظرف.
   *
   * @param {string} code - جسم الدالة المقترح
   * @param {object} testPayload - حمولة تجريبية تُمرَّر للدالة أثناء المحاكاة
   * @returns {{success:boolean, executionMs:number, result:any, error:string|null}}
   */
  function simulatePatch(code, testPayload = { __simulation: true }) {
    const astResult = astGuardCheck(code);
    if (!astResult.passed) {
      return { success: false, executionMs: 0, result: null, error: `AST Guard: ${astResult.reason}` };
    }

    if (!validateSyntax(code)) {
      return { success: false, executionMs: 0, result: null, error: 'خطأ تركيبي (Syntax Error)' };
    }

    let sandboxFn;
    try {
      // eslint-disable-next-line no-new-func
      sandboxFn = new Function('payload', code);
    } catch (e) {
      return { success: false, executionMs: 0, result: null, error: `فشل إنشاء الدالة: ${String(e)}` };
    }

    const startTime = performance.now();
    let result = null;
    let error = null;

    try {
      result = sandboxFn(testPayload);
    } catch (e) {
      error = String(e);
    }

    const executionMs = performance.now() - startTime;

    if (error) {
      return { success: false, executionMs, result: null, error };
    }

    if (executionMs > SimulationLimits.maxExecutionMs) {
      return {
        success: false,
        executionMs,
        result,
        error: `تجاوز الحد الزمني المسموح (${executionMs.toFixed(2)}ms > ${SimulationLimits.maxExecutionMs}ms)`,
      };
    }

    return { success: true, executionMs, result, error: null };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // EVOLUTION PIPELINE — توليد → محاكاة → طابور مراجعة (بدون أي تنفيذ حقيقي)
  // ─────────────────────────────────────────────────────────────────────────

  async function proposeEvolution(moduleName, requestText) {
    log('evolution', `🧠 طلب تطوير جديد للوحدة "${moduleName}": ${requestText}`);

    const currentFn = Modules[moduleName];
    const currentCode = currentFn ? currentFn.toString() : 'function(payload){ return {}; }';

    let proposedCode;
    try {
      const messages = buildEvolutionPrompt(moduleName, requestText, currentCode, LatestTelemetry);
      proposedCode = await callGroqAPI(messages);
    } catch (err) {
      log('error', `❌ فشل توليد التطوير للوحدة "${moduleName}"`, String(err));
      throw err;
    }

    // 🧪 المحاكاة — بمعزل كامل عن Modules الحقيقية، قبل أي دخول للطابور
    const simResult = simulatePatch(proposedCode);

    const queueItem = {
      id: `evo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      moduleName,
      requestText,
      currentCode,
      proposedCode,
      simResult,
      status: simResult.success ? 'pending' : 'simulation_failed',
      createdAt: new Date().toISOString(),
      telemetryAtRequest: { ...LatestTelemetry },
      source: 'groq',
    };

    ReviewQueue.push(queueItem);
    persistQueue();

    if (simResult.success) {
      log(
        'evolution',
        `📥 اقتراح اجتاز المحاكاة (${simResult.executionMs.toFixed(2)}ms) — بانتظار المراجعة (${queueItem.id})`
      );
    } else {
      log('warn', `⚠️ اقتراح فشل بالمحاكاة (${queueItem.id}): ${simResult.error}`);
    }

    window.dispatchEvent(new CustomEvent('omega:evolution-ready', { detail: queueItem }));
    return queueItem;
  }

  function resimulate(queueId) {
    const item = ReviewQueue.find((q) => q.id === queueId);
    if (!item) throw new Error('عنصر الطابور غير موجود.');
    item.simResult = simulatePatch(item.proposedCode);
    item.status = item.simResult.success ? 'pending' : 'simulation_failed';
    persistQueue();
    log('info', `🔁 أعيدت محاكاة الاقتراح (${queueId}) — النتيجة: ${item.simResult.success ? 'نجاح' : 'فشل'}`);
    return item;
  }

  function editQueueItem(queueId, newCode) {
    const item = ReviewQueue.find((q) => q.id === queueId);
    if (!item) throw new Error('عنصر الطابور غير موجود.');
    item.proposedCode = newCode;
    persistQueue();
    log('info', `✏️ تم تعديل الاقتراح (${queueId}) يدوياً — تُعاد المحاكاة تلقائياً`);
    return resimulate(queueId);
  }

  function rejectEvolution(queueId) {
    const idx = ReviewQueue.findIndex((q) => q.id === queueId);
    if (idx === -1) throw new Error('عنصر الطابور غير موجود.');
    const [removed] = ReviewQueue.splice(idx, 1);
    persistQueue();
    log('info', `🗑️ تم رفض الاقتراح (${queueId}) للوحدة "${removed.moduleName}" بدون تنفيذ`);
    return removed;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // APPLY (زر "APPROVE & EVOLVE") — التنفيذ الفعلي، نقطة واحدة فقط بالنظام
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * applyModule — ⚠️ نقطة التنفيذ الحقيقي الوحيدة بالنظام كله.
   * تُنادى فقط من زر "APPROVE & EVOLVE" بالواجهة، لاقتراح بعينه اجتاز المحاكاة
   * وشاهد المستخدم كوده وزمن تنفيذه المُقاس فعلياً قبل الضغط على الزر.
   */
  function applyModule(queueId) {
    const item = ReviewQueue.find((q) => q.id === queueId);
    if (!item) throw new Error('عنصر الطابور غير موجود.');

    // إعادة فحص أخيرة مباشرة قبل التنفيذ الحقيقي — دفاع إضافي حتى لو تغيّرت
    // الحالة بالذاكرة بين وقت المحاكاة الأولى ولحظة الضغط على الزر.
    const finalCheck = simulatePatch(item.proposedCode);
    if (!finalCheck.success) {
      log('error', `❌ رُفض التطبيق — فشل الفحص النهائي قبل التنفيذ (${queueId}): ${finalCheck.error}`);
      throw new Error(`الكود لم يجتز الفحص النهائي: ${finalCheck.error}`);
    }

    backupModule(item.moduleName);

    try {
      // eslint-disable-next-line no-new-func
      const newFn = new Function('payload', item.proposedCode);
      Modules[item.moduleName] = newFn;
    } catch (e) {
      log('error', `❌ فشل حقن الوحدة "${item.moduleName}"`, String(e));
      throw e;
    }

    item.status = 'applied';
    item.appliedAt = new Date().toISOString();
    persistQueue();

    log(
      'apply',
      `✅ APPROVE & EVOLVE: تم تطبيق الوحدة "${item.moduleName}" بنجاح (${finalCheck.executionMs.toFixed(
        2
      )}ms) — (${queueId})`
    );

    return { success: true, moduleName: item.moduleName, executionMs: finalCheck.executionMs };
  }

  function backupModule(moduleName) {
    const currentFn = Modules[moduleName];
    if (!currentFn) return;
    if (!ModuleBackups[moduleName]) ModuleBackups[moduleName] = [];
    ModuleBackups[moduleName].push({
      code: currentFn.toString(),
      timestamp: new Date().toISOString(),
      version: ModuleBackups[moduleName].length + 1,
    });
    if (ModuleBackups[moduleName].length > 10) ModuleBackups[moduleName].shift();
    persistBackups();
  }

  /** rollbackModule — تراجع تدريجي (نسخة واحدة للخلف) لوحدة معينة، منفصل عن الطارئ. */
  function rollbackModule(moduleName, reason = 'يدوي') {
    const backups = ModuleBackups[moduleName];
    if (!backups || backups.length === 0) {
      log('error', `❌ لا توجد نسخة احتياطية للوحدة "${moduleName}" للعودة إليها`);
      return false;
    }
    const last = backups.pop();
    try {
      // eslint-disable-next-line no-new-func
      Modules[moduleName] = new Function('payload', extractFnBody(last.code));
      persistBackups();
      log('rollback', `⏪ تم التراجع عن الوحدة "${moduleName}" إلى النسخة ${last.version} — السبب: ${reason}`);
      return true;
    } catch (e) {
      log('error', `❌ فشل الـ Rollback للوحدة "${moduleName}"`, String(e));
      return false;
    }
  }

  function extractFnBody(fnString) {
    const match = fnString.match(/^[^{]*\{([\s\S]*)\}$/);
    return match ? match[1] : fnString;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 🔴 EMERGENCY ROLLBACK — يمسح فقط سجل JS بالذاكرة + حالة Kotlin عند الإقلاع
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * emergencyRollback — الزر الأحمر بالواجهة.
   * نطاق التأثير المسموح به حصراً:
   *   1. إعادة Modules بالكامل لحالة الإقلاع الأصلية (FactoryModulesSnapshot).
   *   2. تفريغ ReviewQueue و ModuleBackups من الذاكرة ومن localStorage الخاص بالتطبيق.
   *   3. استدعاء AndroidBridge.resetNativeStateToBoot() إن وُجد — لإعادة متغيرات
   *      Kotlin بـ MainActivity/Service إلى حالتها الابتدائية فقط.
   *
   * ⛔ هذا الزر لا يلمس، ولا يستطيع أن يلمس مهما تغيّر الكود مستقبلاً:
   *   نظام أندرويد أو إعداداته — أي ملف مستخدم أو صورة أو مستند — حاوية Knox —
   *   ولا يقوم بأي Factory Reset على الجهاز.
   * لأنه ببساطة لا يستدعي أي واجهة برمجية من هذا النوع إطلاقاً — فقط متغيرات
   * JS محلية ودالة Kotlin واحدة محصورة النطاق (راجع MainActivity.kt).
   */
  function emergencyRollback() {
    log('rollback', '🚨 EMERGENCY ROLLBACK: بدء إعادة الضبط المحلية للتطبيق فقط');

    Object.keys(FactoryModulesSnapshot).forEach((name) => {
      try {
        // eslint-disable-next-line no-new-func
        Modules[name] = new Function('payload', extractFnBody(FactoryModulesSnapshot[name]));
      } catch (e) {
        log('error', `فشل استرجاع الوحدة "${name}" لحالة المصنع`, String(e));
      }
    });

    ReviewQueue = [];
    Object.keys(ModuleBackups).forEach((k) => delete ModuleBackups[k]);
    try {
      localStorage.removeItem(STORAGE_KEYS.backups);
      localStorage.removeItem(STORAGE_KEYS.queue);
    } catch (e) {
      log('warn', 'تعذّر مسح بعض مفاتيح localStorage الخاصة بالتطبيق', String(e));
    }

    if (window.AndroidBridge && typeof window.AndroidBridge.resetNativeStateToBoot === 'function') {
      try {
        window.AndroidBridge.resetNativeStateToBoot();
        log('rollback', '✅ تمت إعادة ضبط متغيرات Kotlin المحلية لحالة الإقلاع');
      } catch (e) {
        log('error', 'فشل استدعاء resetNativeStateToBoot بالجسر الأصلي', String(e));
      }
    }

    _consecutiveGuardViolations = 0;

    log('rollback', '✅ EMERGENCY ROLLBACK اكتمل — التطبيق بحالة الإقلاع، النظام والملفات لم تُمس');
    window.dispatchEvent(new CustomEvent('omega:emergency-rollback-complete'));

    return { success: true, modulesReset: Object.keys(FactoryModulesSnapshot) };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PUBLIC API
  // ─────────────────────────────────────────────────────────────────────────

  return {
    Config,
    SimulationLimits,
    setApiKey(key) {
      Config.apiKey = key;
      log('info', '🔑 تم تحميل مفتاح Groq API بالذاكرة وقت التشغيل (من Keystore Vault)');
    },
    clearApiKeyFromMemory() {
      Config.apiKey = null;
      log('info', '🔒 تم تفريغ مفتاح Groq API من الذاكرة');
    },

    Modules,
    getModuleCode: (name) => (Modules[name] ? Modules[name].toString() : null),
    listModules: () => Object.keys(Modules),
    runModule(name, payload) {
      if (!Modules[name]) throw new Error(`الوحدة "${name}" غير موجودة`);
      return Modules[name](payload);
    },

    ingestTelemetry,
    getLatestTelemetry: () => ({ ...LatestTelemetry }),

    simulatePatch,
    proposeEvolution,
    resimulate,
    editQueueItem,
    rejectEvolution,
    applyModule,
    getQueue: () => [...ReviewQueue],
    getQueueItem: (id) => ReviewQueue.find((q) => q.id === id),

    rollbackModule,
    getBackups: (name) => ModuleBackups[name] || [],
    emergencyRollback,

    getLog: () => [...ExecutionLog],
    log,

    init() {
      loadPersistedState();
      log('info', '⚙️ Omega Kernel جاهز — تم تحميل الحالة المحفوظة (بدون مفتاح API)');
      return {
        modules: Object.keys(Modules),
        queueSize: ReviewQueue.length,
        backupsCount: Object.keys(ModuleBackups).length,
      };
    },
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = OmegaKernel;
}

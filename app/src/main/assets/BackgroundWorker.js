/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  OMEGA-CORE ENGINE — BackgroundWorker.js
 * ═══════════════════════════════════════════════════════════════════════════
 *
 *  ⚠️ ملاحظة معمارية صادقة (اقرأها قبل أي تعديل):
 *  هذا الملف يعمل كـ Web Worker حقيقي (new Worker('BackgroundWorker.js')) —
 *  بسياق منفصل تماماً عن الخيط الرئيسي، بلا وصول مباشر لـ DOM أو لـ window
 *  أو لـ OmegaKernel مباشرة (هذا قيد حقيقي بمواصفة Web Workers نفسها، وليس
 *  قصوراً بالتصميم). لذلك دور هذا الملف محصور بـ:
 *
 *   1. تحليل بيانات خارج الخيط الرئيسي (مثلاً معالجة نصوص أخبار تقنية طويلة)
 *      بدون تجميد واجهة المستخدم أثناء المعالجة.
 *   2. استقبال "نبضة" (tick) عبر postMessage من الخيط الرئيسي — والتي بدورها
 *      قد تصل أصلاً من EngineForegroundService.kt عبر evaluateJavascript
 *      (راجع onNativeTick بالخيط الرئيسي أدناه).
 *   3. إرسال نتيجة التحليل (النص المُجهَّز فقط، وليس أي كود منفَّذ) رجوعاً
 *      للخيط الرئيسي عبر postMessage، حيث تستقبله Interface.html وتُمرره
 *      لـ OmegaKernel.proposeEvolution() — أي أن كل خطوات التوليد والمحاكاة
 *      والطابور تبقى بالضبط كما هي مكتوبة بـ Kernel.js، بدون أي تكرار أو
 *      مسار موازٍ للتنفيذ داخل هذا العامل.
 *
 *  البنية: Module Pattern يعمل بسياقين:
 *   - إن استُدعي هذا الملف فعلياً كـ new Worker(...): يعمل self.onmessage.
 *   - إن استُدعي (لأغراض اختبار) بسياق نافذة عادية: يُصدَّر ككائن عادي.
 * ═══════════════════════════════════════════════════════════════════════════
 */

const OmegaBackgroundWorker = (function () {
  'use strict';

  const IS_REAL_WORKER = typeof self !== 'undefined' && typeof importScripts === 'function';

  // ─────────────────────────────────────────────────────────────────────────
  // STATE
  // ─────────────────────────────────────────────────────────────────────────

  let _lastFeedCheck = null;
  const ProcessedNewsIds = new Set();

  const Settings = {
    tickIntervalMs: 30 * 60 * 1000, // طابق مع EngineForegroundService.kt (TICK_INTERVAL_MS)
    maxItemsPerTick: 1,
  };

  /** مصادر أخبار تقنية للمراقبة — استبدلها بمصادر RSS/API فعلية موثوقة لديك. */
  const NewsFeedSources = [
    // مثال placeholder:
    // { name: 'ExampleAIFeed', url: 'https://example.com/api/ai-news.json' },
  ];

  // ─────────────────────────────────────────────────────────────────────────
  // LOGGING — عبر postMessage دائماً (هذا العامل لا يفترض وجود OmegaKernel محلياً)
  // ─────────────────────────────────────────────────────────────────────────

  function log(type, message, data) {
    const payload = { channel: 'omega-worker-log', type, message, data, timestamp: new Date().toISOString() };
    if (IS_REAL_WORKER) {
      postMessage(payload);
    } else if (typeof window !== 'undefined' && window.dispatchEvent) {
      // سياق اختباري بدون Worker حقيقي — نستخدم حدث نافذة كبديل مباشر
      window.dispatchEvent(new CustomEvent('omega:worker-message', { detail: payload }));
    } else {
      console.log(`[OmegaWorker:${type}]`, message, data || '');
    }
  }

  function sendStatus(active) {
    const payload = { channel: 'omega-worker-status', active };
    if (IS_REAL_WORKER) postMessage(payload);
    else if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('omega:worker-message', { detail: payload }));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // NEWS FETCHING & ANALYSIS — العمل الفعلي الذي يبرر تشغيله خارج الخيط الرئيسي
  // ─────────────────────────────────────────────────────────────────────────

  async function fetchLatestTechNews() {
    if (NewsFeedSources.length === 0) {
      log('info', 'لا توجد مصادر أخبار مُعرّفة بعد — أضفها بـ NewsFeedSources.');
      return [];
    }

    const allItems = [];
    for (const source of NewsFeedSources) {
      try {
        const res = await fetch(source.url); // fetch متاحة داخل Web Worker حقيقي
        if (!res.ok) {
          log('warn', `فشل جلب المصدر "${source.name}" (${res.status})`);
          continue;
        }
        const data = await res.json();
        const items = Array.isArray(data.items) ? data.items : [];
        items.forEach((it) =>
          allItems.push({
            id: it.id || it.guid || it.link,
            title: it.title || '',
            summary: it.summary || it.description || '',
            source: source.name,
          })
        );
      } catch (e) {
        log('error', `خطأ بجلب المصدر "${source.name}"`, String(e));
      }
    }
    return allItems;
  }

  function filterNewItems(items) {
    return items.filter((it) => it.id && !ProcessedNewsIds.has(it.id));
  }

  /**
   * analyzeAndPrepareRequest — التحليل الفعلي (خارج الخيط الرئيسي) الذي يحوّل
   * عنصر خبر خام إلى نص طلب تطوير جاهز. هذا العمل النصي هو تحديداً ما يستفيد
   * من العمل بخيط منفصل عند وجود معالجة أثقل (تلخيص، تصنيف، إلخ).
   */
  function analyzeAndPrepareRequest(newsItem) {
    return (
      `بناءً على تطور تقني حديث بعنوان "${newsItem.title}" (المصدر: ${newsItem.source}): ` +
      `${newsItem.summary}\n\n` +
      `اقترح تحسيناً محدداً وقابلاً للتطبيق يستفيد من هذا التطور، مع الحفاظ على نفس ` +
      `توقيع الدالة (معامل payload واحد وإرجاع كائن نتيجة، كود متزامن وسريع التنفيذ).`
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TICK — الدورة الدورية؛ تُرسل طلبات جاهزة للخيط الرئيسي فقط، لا تنفّذ شيئاً
  // ─────────────────────────────────────────────────────────────────────────

  async function runFeedingTick() {
    _lastFeedCheck = new Date().toISOString();
    log('info', '🔄 دورة تحليل جديدة بدأت (خارج الخيط الرئيسي)');

    let newsItems;
    try {
      const all = await fetchLatestTechNews();
      newsItems = filterNewItems(all);
    } catch (e) {
      log('error', 'فشل جلب الأخبار التقنية بهذه الدورة', String(e));
      return;
    }

    if (newsItems.length === 0) {
      log('info', 'لا توجد أخبار جديدة بهذه الدورة.');
      return;
    }

    const toProcess = newsItems.slice(0, Settings.maxItemsPerTick);

    for (const item of toProcess) {
      const requestText = analyzeAndPrepareRequest(item);
      ProcessedNewsIds.add(item.id);

      // 📤 نرسل طلب "جاهز للتوليد" فقط — الخيط الرئيسي (Interface.html) هو من
      // ينادي OmegaKernel.proposeEvolution() فعلياً، فتمر النتيجة بنفس مسار
      // المحاكاة والطابور تماماً كأي طلب صوتي أو نصي يدوي، بدون أي استثناء.
      const payload = {
        channel: 'omega-worker-evolution-request',
        moduleName: 'Analysis', // الوحدة الافتراضية المستهدفة بالتحديثات الذاتية
        requestText,
        sourceNewsTitle: item.title,
      };

      if (IS_REAL_WORKER) {
        postMessage(payload);
      } else if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('omega:worker-message', { detail: payload }));
      }

      log('evolution', `📰 طلب تحليل جاهز من خبر "${item.title}" أُرسل للخيط الرئيسي`);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // MESSAGE BRIDGE — الاستماع لأوامر الخيط الرئيسي (start/stop/tick)
  // ─────────────────────────────────────────────────────────────────────────

  if (IS_REAL_WORKER) {
    let _tickIntervalId = null;

    self.onmessage = function (e) {
      const cmd = e.data?.command;

      if (cmd === 'start') {
        if (_tickIntervalId) return;
        const interval = e.data?.intervalMs || Settings.tickIntervalMs;
        _tickIntervalId = setInterval(runFeedingTick, interval);
        sendStatus(true);
        log('info', `🟢 العامل الخلفي بدأ (فترة كل ${Math.round(interval / 60000)} دقيقة)`);
        runFeedingTick(); // تشغيل فوري أول مرة
      }

      if (cmd === 'stop') {
        if (_tickIntervalId) {
          clearInterval(_tickIntervalId);
          _tickIntervalId = null;
        }
        sendStatus(false);
        log('info', '🔴 العامل الخلفي توقف');
      }

      // 'tick' تصل عادة من EngineForegroundService.kt عبر الخيط الرئيسي —
      // راجع onNativeTick بكائن التصدير أدناه للسياق غير-Worker المكافئ.
      if (cmd === 'tick') {
        runFeedingTick();
      }
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PUBLIC API (يُستخدم بسياق اختباري بدون Worker حقيقي فقط)
  // ─────────────────────────────────────────────────────────────────────────

  return {
    runFeedingTick,
    onNativeTick: runFeedingTick, // اسم بديل واضح عند الاستدعاء من نبضة الخدمة الأصلية
    Settings,
    NewsFeedSources,
    getLastFeedCheck: () => _lastFeedCheck,
    getProcessedCount: () => ProcessedNewsIds.size,
    isRealWorkerContext: () => IS_REAL_WORKER,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = OmegaBackgroundWorker;
}

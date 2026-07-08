package com.example

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.webkit.JavascriptInterface
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import android.util.Base64

class MainActivity : ComponentActivity(), SensorEventListener {

    private lateinit var webView: WebView
    private lateinit var sensorManager: SensorManager
    private lateinit var prefs: SharedPreferences

    private var lightSensor: Sensor? = null
    private var latestLight: Float? = null
    private var latestBattery: Int? = null

    companion object {
        const val NOTIFICATION_CHANNEL_ID = "omega_core_evolution_channel"
        const val NOTIFICATION_ID = 1001

        // مرجع ثابت للـ WebView الحالي — يستخدمه EngineForegroundService لاستدعاء JS
        // حتى لما الـ Activity نفسها بالخلفية. يصبح null إذا دُمّرت الـ Activity كلياً.
        var webViewRef: WebView? = null

        // ═══════ Android Keystore Vault Config ═══════
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "omega_core_groq_vault_key"
        private const val PREFS_NAME = "omega_secure_prefs"
        private const val PREF_ENCRYPTED_KEY = "encrypted_groq_api_key"
        private const val PREF_IV = "encrypted_groq_api_key_iv"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_LENGTH_BITS = 128

        // فحص صارم لأصل أي استدعاء IPC — نتحقق أن الصفحة المحمّلة فعلياً هي
        // ملف الأصول المحلي المتوقع، وليس أي صفحة أخرى قد يحاول WebView تحميلها.
        private const val EXPECTED_ORIGIN_PREFIX = "file:///android_asset/"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        createNotificationChannel()
        prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        setupWebView()
        setupSensors()
    }

    // ═══════════════════════════════════════════════════════════════════════
    // WEBVIEW SETUP
    // ═══════════════════════════════════════════════════════════════════════

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        webView = WebView(this)
        webViewRef = webView
        setContentView(webView)

        val settings: WebSettings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = true
        settings.allowContentAccess = true

        webView.webViewClient = WebViewClient()

        // 🔌 حقن الجسر — بعد هذا السطر، JS بـ Interface.html يقدر ينادي
        // window.AndroidBridge.<method>(...) لكل الدوال المعلَّمة @JavascriptInterface أدناه.
        webView.addJavascriptInterface(AndroidBridge(this), "AndroidBridge")

        webView.loadUrl("$EXPECTED_ORIGIN_PREFIX" + "Interface.html")
    }

    override fun onDestroy() {
        sensorManager.unregisterListener(this)
        webViewRef = null
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        lightSensor?.let { sensorManager.registerListener(this, it, SensorManager.SENSOR_DELAY_NORMAL) }
    }

    override fun onPause() {
        super.onPause()
        sensorManager.unregisterListener(this, lightSensor)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                "Omega-Core Evolution Alerts",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "إشعارات عند جهوزية اقتراح تطوير جديد للمراجعة"
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // SENSORS — Light & Battery فقط (لا كاميرا، لا مايكروفون)
    // ═══════════════════════════════════════════════════════════════════════

    private fun setupSensors() {
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as SensorManager
        lightSensor = sensorManager.getDefaultSensor(Sensor.TYPE_LIGHT)

        // البطارية تُقرأ عبر Intent Sticky القياسي — لا حاجة لـ listener منفصل دائم التشغيل
        readBatteryLevel()
    }

    override fun onSensorChanged(event: SensorEvent?) {
        if (event?.sensor?.type == Sensor.TYPE_LIGHT) {
            latestLight = event.values.getOrNull(0)
            readBatteryLevel() // نحدّث البطارية كل ما تغيّرت الإضاءة، لتقليل الاستدعاءات المتكررة
            pushTelemetryToJs()
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) { /* غير مستخدم */ }

    private fun readBatteryLevel() {
        val batteryManager = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        latestBattery = batteryManager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
    }

    /**
     * pushTelemetryToJs — يبث آخر قراءات المستشعرات لـ OmegaKernel.ingestTelemetry()
     * عبر evaluateJavascript. هذا البث للعرض وللسياق النصي المرفق بطلبات Groq فقط —
     * لا يُشغّل أي كود ولا يُدخل أي اقتراح تلقائياً للتنفيذ الحقيقي.
     */
    private fun pushTelemetryToJs() {
        val webView = webViewRef ?: return
        val lightJson = latestLight?.toString() ?: "null"
        val batteryJson = latestBattery?.toString() ?: "null"

        val js = """
            if (typeof OmegaKernel !== 'undefined' && OmegaKernel.ingestTelemetry) {
                OmegaKernel.ingestTelemetry({ light: $lightJson, battery: $batteryJson });
            }
        """.trimIndent()

        runOnUiThread { webView.evaluateJavascript(js, null) }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 🔐 ANDROID KEYSTORE VAULT — تشفير/فك تشفير مفتاح Groq
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * يجلب (أو ينشئ إن لم يوجد) مفتاح AES-256-GCM محفوظ داخل Secure Hardware
     * (StrongBox أو TEE حسب الجهاز). هذا المفتاح نفسه لا يُصدَّر أبداً ولا يغادر
     * الـ Keystore — فقط عمليات التشفير/فك التشفير تحدث بداخله.
     */
    private fun getOrCreateVaultKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }

        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }

        val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()

        keyGenerator.init(spec)
        return keyGenerator.generateKey()
    }

    /** يشفّر المفتاح الخام ويخزّنه (مشفَّراً فقط) بـ SharedPreferences. */
    private fun encryptAndStoreApiKey(rawKey: String) {
        val secretKey = getOrCreateVaultKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)

        val encryptedBytes = cipher.doFinal(rawKey.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv

        prefs.edit()
            .putString(PREF_ENCRYPTED_KEY, Base64.encodeToString(encryptedBytes, Base64.NO_WRAP))
            .putString(PREF_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
            .apply()
    }

    /** يفك تشفير المفتاح المخزَّن ويعيده — أو null إن لم يوجد مفتاح محفوظ بعد. */
    private fun decryptStoredApiKey(): String? {
        val encryptedB64 = prefs.getString(PREF_ENCRYPTED_KEY, null) ?: return null
        val ivB64 = prefs.getString(PREF_IV, null) ?: return null

        return try {
            val secretKey = getOrCreateVaultKey()
            val cipher = Cipher.getInstance(TRANSFORMATION)
            val spec = GCMParameterSpec(GCM_TAG_LENGTH_BITS, Base64.decode(ivB64, Base64.NO_WRAP))
            cipher.init(Cipher.DECRYPT_MODE, secretKey, spec)

            val decrypted = cipher.doFinal(Base64.decode(encryptedB64, Base64.NO_WRAP))
            String(decrypted, Charsets.UTF_8)
        } catch (e: Exception) {
            // مفتاح تالف، أو تغيّر الـ Keystore (مثلاً بعد إعادة تهيئة أمان الجهاز) — نتعامل بأمان
            null
        }
    }

    private fun hasStoredApiKey(): Boolean = prefs.contains(PREF_ENCRYPTED_KEY)

    private fun clearStoredApiKey() {
        prefs.edit().remove(PREF_ENCRYPTED_KEY).remove(PREF_IV).apply()
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 🔴 SCOPED LOCAL RESET — النطاق الوحيد المسموح لأي "rollback" من الجهة الأصلية
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * resetNativeStateToBoot — تُنادى حصراً من OmegaKernel.emergencyRollback() بـ JS.
     * تعيد متغيرات هذا الملف (قراءات المستشعرات المخزَّنة مؤقتاً) لقيمها الابتدائية.
     *
     * ⛔ هذه الدالة لا تستدعي، ولا يمكن أن تستدعي مهما تطوّر الكود مستقبلاً:
     *    - أي DevicePolicyManager أو wipeData()
     *    - أي تعديل على إعدادات النظام
     *    - أي حذف لملفات المستخدم
     *    - أي تماس مع Knox container
     * لأنها ببساطة لا تحتوي أي استدعاء من هذا نوع — فقط تصفير متغيرين محليين.
     */
    fun resetNativeStateToBoot() {
        latestLight = null
        latestBattery = null
        readBatteryLevel() // إعادة قراءة القيمة الحالية الفعلية للبطارية (حالة واقعية، لا حالة وهمية)
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ANDROID BRIDGE — الكائن المحقون بسياق JavaScript
    // ═══════════════════════════════════════════════════════════════════════

    inner class AndroidBridge(private val activity: MainActivity) {

        /**
         * فحص أصل الاستدعاء — نتحقق أن الصفحة الحالية المحمَّلة بالـ WebView هي
         * فعلياً من مجلد الأصول المحلي المتوقع، وليست أي صفحة خارجية حُقنت لاحقاً.
         */
        private fun isCallOriginValid(): Boolean {
            val currentUrl = activity.webView.url ?: return false
            return currentUrl.startsWith(EXPECTED_ORIGIN_PREFIX)
        }

        /** يعيد مفتاح Groq API بالذاكرة فقط، وقت التشغيل — لا يُكتب أبداً بأي ملف JS. */
        @JavascriptInterface
        fun getGroqApiKey(): String {
            if (!isCallOriginValid()) return ""
            return decryptStoredApiKey() ?: ""
        }

        @JavascriptInterface
        fun saveGroqApiKey(rawKey: String) {
            if (!isCallOriginValid()) return
            if (rawKey.isBlank()) return
            activity.encryptAndStoreApiKey(rawKey)
        }

        @JavascriptInterface
        fun hasGroqApiKey(): Boolean {
            if (!isCallOriginValid()) return false
            return activity.hasStoredApiKey()
        }

        @JavascriptInterface
        fun clearGroqApiKey() {
            if (!isCallOriginValid()) return
            activity.clearStoredApiKey()
        }

        /** يُنادى حصراً من OmegaKernel.emergencyRollback() — راجع التعليق أعلى الدالة الأصلية. */
        @JavascriptInterface
        fun resetNativeStateToBoot() {
            if (!isCallOriginValid()) return
            activity.resetNativeStateToBoot()
        }

        @JavascriptInterface
        fun showEvolutionNotification(moduleName: String, requestText: String) {
            if (!isCallOriginValid()) return
            val context = activity.applicationContext

            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingIntent = PendingIntent.getActivity(
                context, 0, openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val notification = NotificationCompat.Builder(context, NOTIFICATION_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info) // 🔧 استبدلها بأيقونة التطبيق الفعلية
                .setContentTitle("Omega-Core: اقتراح جاهز بطابور المراجعة")
                .setContentText("الوحدة: $moduleName — $requestText")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .build()

            try {
                NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification)
            } catch (e: SecurityException) {
                // Handle notification permission lack in Android 13+
            }
        }

        @JavascriptInterface
        fun startBackgroundService() {
            if (!isCallOriginValid()) return
            val intent = Intent(activity, EngineForegroundService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                activity.startForegroundService(intent)
            } else {
                activity.startService(intent)
            }
        }

        @JavascriptInterface
        fun stopBackgroundService() {
            if (!isCallOriginValid()) return
            val intent = Intent(activity, EngineForegroundService::class.java)
            activity.stopService(intent)
        }

        @JavascriptInterface
        fun isServiceRunning(): Boolean = EngineForegroundService.isRunning
    }
}

package com.example

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat

class EngineForegroundService : Service() {

    companion object {
        const val SERVICE_NOTIFICATION_ID = 2001
        const val TICK_INTERVAL_MS = 30 * 60 * 1000L // كل 30 دقيقة — طابق مع BackgroundWorker.js

        @Volatile
        var isRunning: Boolean = false
            private set
    }

    private val handler = Handler(Looper.getMainLooper())
    private var tickRunnable: Runnable? = null

    override fun onCreate() {
        super.onCreate()
        isRunning = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(SERVICE_NOTIFICATION_ID, buildPersistentNotification())
        scheduleRecurringTick()
        return START_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        tickRunnable?.let { handler.removeCallbacks(it) }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun buildPersistentNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this, 0, openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, MainActivity.NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_info_details) // 🔧 استبدلها بأيقونة التطبيق
            .setContentTitle("Omega-Core نشط بالخلفية")
            .setContentText("مراقبة التطور الذاتي مستمرة — اضغط للفتح")
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun scheduleRecurringTick() {
        tickRunnable?.let { handler.removeCallbacks(it) }
        tickRunnable = object : Runnable {
            override fun run() {
                triggerJsTick()
                handler.postDelayed(this, TICK_INTERVAL_MS)
            }
        }
        handler.post(tickRunnable!!)
    }

    /**
     * triggerJsTick — يستدعي OmegaBackgroundWorker.onNativeTick() بجافاسكريبت
     * عبر الـ WebView المرجعي بـ MainActivity.webViewRef، إن كان لسا حياً بالذاكرة.
     * إذا رجع null (التطبيق أُغلق كلياً)، هذه النبضة تُتخطى بأمان والخدمة تبقى
     * منتظرة لحد فتح التطبيق مجدداً.
     */
    private fun triggerJsTick() {
        val webView = MainActivity.webViewRef ?: return

        handler.post {
            webView.evaluateJavascript(
                "if (typeof OmegaBackgroundWorker !== 'undefined') { OmegaBackgroundWorker.onNativeTick(); }",
                null
            )
        }
    }
}

package com.autodrops.android.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.autodrops.android.AutoDropsApplication
import com.autodrops.android.MainActivity
import com.autodrops.android.R
import com.autodrops.android.model.AppSnapshot
import com.autodrops.android.model.MinerPhase
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

class DropsForegroundService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var collectorJob: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var lastWakeRenewMs = 0L

    override fun onCreate() {
        super.onCreate()
        ensureChannels(this)
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AutoDrops::WatchLock")?.apply {
            setReferenceCounted(false)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val app = application as AutoDropsApplication
        when (intent?.action) {
            ACTION_STOP -> {
                app.engine.stopMining()
                releaseWakeLock()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START, null -> {
                val initialNotif = buildStatusNotification(app.engine.snapshot.value)
                val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                } else {
                    0
                }
                ServiceCompat.startForeground(this, NOTIF_ID, initialNotif, fgsType)
                if (!app.engine.isMiningRunning()) {
                    app.engine.startMining()
                }
                observeEngine(app)
            }
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        (application as? AutoDropsApplication)?.engine?.stopMining()
        releaseWakeLock()
        stopSelf()
    }

    private fun observeEngine(app: AutoDropsApplication) {
        if (collectorJob?.isActive == true) return
        collectorJob = serviceScope.launch {
            app.engine.snapshot.collectLatest { snap ->
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                nm?.notify(NOTIF_ID, buildStatusNotification(snap))

                if (snap.miner.running && (snap.miner.phase == MinerPhase.WATCHING || snap.miner.phase == MinerPhase.PROBING)) {
                    ensureWakeLockHeld()
                } else {
                    releaseWakeLock()
                }

                if (!snap.miner.running) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
    }

    private fun ensureWakeLockHeld() {
        val now = System.currentTimeMillis()
        val wl = wakeLock ?: return
        if (!wl.isHeld || now - lastWakeRenewMs > 120_000L) {
            runCatching { wl.acquire(WAKE_LOCK_TIMEOUT_MS) }
            lastWakeRenewMs = now
        }
    }

    private fun releaseWakeLock() {
        runCatching {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        }
        lastWakeRenewMs = 0L
    }

    private fun buildStatusNotification(snap: AppSnapshot): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val stopIntent = Intent(this, DropsForegroundService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPi = PendingIntent.getService(
            this,
            1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val activeCamp = snap.campaigns.firstOrNull { it.id == snap.miner.currentCampaignId }
        val activeDrop = activeCamp?.drops?.firstOrNull { it.id == snap.miner.currentDropId }
        val title = when (snap.miner.phase) {
            MinerPhase.WATCHING -> "AutoDrops · ${snap.miner.activeChannel?.displayName ?: "적립 중"}"
            MinerPhase.PROBING -> "AutoDrops · 신규 드롭스 탐색 중"
            MinerPhase.CLAIMING -> "AutoDrops · 보상 자동 수령 중"
            MinerPhase.WAITING_FOR_CAMPAIGN -> "AutoDrops · 새 캠페인 대기 중"
            else -> "AutoDrops · 동기화/탐색 중"
        }

        val hls = snap.miner.hlsStatus?.let { "HLS $it" }
        val beacon = snap.miner.beaconStatus?.let { "Beacon $it" }
        val hbSummary = listOfNotNull(hls, beacon).joinToString(" · ")
        val detail = if (activeDrop != null && activeDrop.requiredMinutesWatched > 0) {
            "${activeDrop.name} (${activeDrop.currentMinutesWatched}/${activeDrop.requiredMinutesWatched}분)" +
                if (hbSummary.isNotEmpty()) "\n$hbSummary" else ""
        } else {
            snap.miner.statusText
        }

        val builder = NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(detail)
            .setStyle(NotificationCompat.BigTextStyle().bigText(detail))
            .setContentIntent(openPi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .addAction(0, "중지", stopPi)

        if (activeDrop != null && activeDrop.requiredMinutesWatched > 0) {
            builder.setProgress(
                activeDrop.requiredMinutesWatched,
                activeDrop.currentMinutesWatched.coerceAtMost(activeDrop.requiredMinutesWatched),
                false,
            )
        }
        return builder.build()
    }

    override fun onDestroy() {
        releaseWakeLock()
        collectorJob?.cancel()
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val CHANNEL_SERVICE = "autodrops_service"
        const val CHANNEL_CLAIMS = "autodrops_claims"
        const val ACTION_START = "com.autodrops.android.START"
        const val ACTION_STOP = "com.autodrops.android.STOP"
        private const val NOTIF_ID = 1001
        private const val WAKE_LOCK_TIMEOUT_MS = 3L * 60_000L

        fun ensureChannels(context: Context) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val serviceChannel = NotificationChannel(
                CHANNEL_SERVICE,
                context.getString(R.string.notif_channel_service),
                NotificationManager.IMPORTANCE_LOW,
            )
            val claimsChannel = NotificationChannel(
                CHANNEL_CLAIMS,
                context.getString(R.string.notif_channel_claims),
                NotificationManager.IMPORTANCE_DEFAULT,
            )
            nm.createNotificationChannel(serviceChannel)
            nm.createNotificationChannel(claimsChannel)
        }

        fun showClaimNotification(context: Context, gameName: String, dropName: String) {
            ensureChannels(context)
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val openPi = PendingIntent.getActivity(
                context,
                2,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notif = NotificationCompat.Builder(context, CHANNEL_CLAIMS)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle("드롭스 자동 수령 완료!")
                .setContentText("[$gameName] $dropName 보상을 받았습니다.")
                .setContentIntent(openPi)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .build()
            nm.notify((System.currentTimeMillis() and 0x7FFFFFFF).toInt(), notif)
        }

        fun start(context: Context) {
            val intent = Intent(context, DropsForegroundService::class.java).apply {
                action = ACTION_START
            }
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, DropsForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }
}

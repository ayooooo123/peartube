package com.peartube.receiver

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log

/** Keeps the TV reachable by other devices, independently of local playback. */
class ReceiverService : Service() {
    private var promoted = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // An accepted boot start owes Android a foreground notification even if the user
        // opted out before delivery. Never activate the receiver for that cancelled start.
        val enabled = ReceiverPreference.read(this)
        val foreground = (enabled || intent?.action == BOOT_START) && promoteIfNeeded()
        if (!foreground || !enabled) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        (application as ReceiverApp).ensureRunning()
        return START_STICKY
    }

    private fun promoteIfNeeded(): Boolean {
        if (promoted) return true
        promoted = request("foreground promotion") {
            ensureChannel()
            startForeground(NOTIFICATION_ID, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        }
        return promoted
    }

    override fun onDestroy() {
        if (promoted) stopForeground(STOP_FOREGROUND_REMOVE)
        (application as ReceiverApp).serviceStopped()
        super.onDestroy()
    }

    private fun ensureChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(CHANNEL_ID, "Receiver", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Keeps this TV available for casts and remote commands"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, ReceiverActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("PearTube Receiver")
            .setContentText("Casts and remote commands")
            .setSmallIcon(android.R.drawable.ic_menu_share)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setContentIntent(open)
            .build()
    }

    companion object {
        private const val BOOT_START = "com.peartube.receiver.BOOT_START"
        private const val CHANNEL_ID = "receiver"
        private const val NOTIFICATION_ID = 0x9e21

        private const val TAG = "PearTubeReceiver"

        /** Called while visible. A quick toggle off can cancel this start before promotion. */
        fun start(context: Context) {
            if (!ReceiverPreference.read(context)) return
            request("start") { context.startService(Intent(context, ReceiverService::class.java)) }
        }

        /** Boot has a foreground-service exemption, not a visible activity. */
        internal fun startAtBoot(context: Context) {
            request("boot start") {
                context.startForegroundService(Intent(context, ReceiverService::class.java).setAction(BOOT_START))
            }
        }

        fun stop(context: Context) {
            request("stop") { context.stopService(Intent(context, ReceiverService::class.java)) }
        }

        private inline fun request(operation: String, action: () -> Unit): Boolean {
            try {
                action()
                return true
            } catch (error: IllegalStateException) {
                Log.w(TAG, "Android refused receiver $operation", error)
            } catch (error: SecurityException) {
                Log.w(TAG, "Android denied receiver $operation", error)
            }
            return false
        }
    }
}

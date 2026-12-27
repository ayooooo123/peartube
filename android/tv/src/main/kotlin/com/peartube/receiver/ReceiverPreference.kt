package com.peartube.receiver

import android.content.Context
import android.content.pm.PackageManager
import android.util.Log

internal object ReceiverPreference {
    private const val KEY = "keep_receiver_available"

    private fun preferences(context: Context) =
        context.getSharedPreferences("peartube_tv_receiver", Context.MODE_PRIVATE)

    internal fun initialValue(firstInstallTime: Long, lastUpdateTime: Long): Boolean =
        firstInstallTime > 0L && lastUpdateTime > firstInstallTime

    @Synchronized
    fun read(context: Context): Boolean {
        val prefs = preferences(context)
        if (prefs.contains(KEY)) return prefs.getBoolean(KEY, false)

        val enabled = try {
            @Suppress("DEPRECATION")
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            initialValue(info.firstInstallTime, info.lastUpdateTime)
        } catch (error: PackageManager.NameNotFoundException) {
            Log.w("PearTubeReceiver", "Cannot determine install history; leaving background receiver off", error)
            false
        }
        // Save even a fresh install's false so its first update cannot enable the receiver.
        prefs.edit().putBoolean(KEY, enabled).apply()
        return enabled
    }

    @Synchronized
    fun write(context: Context, enabled: Boolean) {
        preferences(context).edit().putBoolean(KEY, enabled).apply()
    }
}

package com.peartube.receiver

import android.app.Application
import android.net.wifi.WifiManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.system.Os
import android.util.Log
import com.peartube.app.Settings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.File

/**
 * TV application (`com.peartube.receiver`):
 * owns the background Cast Receiver worklet, process-scoped [TvModel], and wake/multicast locks
 * so Kotlin GC never drops them while waiting for or playing an incoming cast or local stream.
 */
class ReceiverApp : Application() {
    lateinit var worker: ReceiverWorker
        private set
    lateinit var model: TvModel
        private set
    lateinit var remoteServer: TvRemoteServer
        private set
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var multicastLock: WifiManager.MulticastLock? = null
    private var highPerfWifiLock: WifiManager.WifiLock? = null
    private var cpuWakeLock: PowerManager.WakeLock? = null

    private var running = false
    private val startedAtMs = SystemClock.elapsedRealtime()

    override fun onCreate() {
        super.onCreate()
        // Native Rust/Bare addons (including peartube-ubit-bare audio_config) read $TMPDIR
        // via std::env::temp_dir(); without it Android falls back to /data/local/tmp (EACCES).
        runCatching {
            val tmpDir = File(cacheDir, "tmp").apply { mkdirs() }
            Os.setenv("TMPDIR", tmpDir.absolutePath, true)
        }
        worker = ReceiverWorker(this)
        model = TvModel(this, worker)
        remoteServer = TvRemoteServer(
            context = this,
            stateProvider = { model.buildRemoteStateJson() },
            onCommand = { cmd -> model.handleRemoteCommand(cmd) },
            onLoad = { req -> model.handleRemoteLoad(req) },
        )
        model.attachRemoteServer(remoteServer)
        appScope.launch {
            worker.events.collect { if (it == ReceiverEvent.Exited) recoverEngine() }
        }
        ensureRunning()
    }

    /**
     * The worklet and its bridge are created once per process, so a stopped engine only comes
     * back in a new process. An engine that stops during startup keeps the banner instead.
     */
    private fun recoverEngine() {
        val uptimeMs = SystemClock.elapsedRealtime() - startedAtMs
        val recovery = EngineRestartPolicy.afterExit(uptimeMs, screenVisible = worker.activityResumed)
        Log.e("PearTubeTV", "Receiver engine stopped after ${uptimeMs}ms; recovery=$recovery")
        when (recovery) {
            EngineRecovery.Banner -> return
            EngineRecovery.RelaunchScreen -> runCatching {
                startActivity(
                    Intent(this, ReceiverActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
                )
            }.onFailure { Log.e("PearTubeTV", "Receiver relaunch failed", it) }
            EngineRecovery.RestartProcess -> Unit
        }
        Process.killProcess(Process.myPid())
    }

    /**
     * Locks and worklet start, once per process. The foreground service calls
     * this too, so a boot start and a launcher start converge on one receiver.
     */
    fun ensureRunning() {
        if (running) return
        running = true
        val tvName = Build.MODEL?.takeIf { it.isNotBlank() }?.let { "PearTube TV · $it" } ?: "PearTube TV"
        remoteServer.start(tvName)
        val castDir = File(noBackupFilesDir, "cast")
        appScope.launch {
            val savedSettings = model.bootSettings(Settings.scrubMnemonic(castDir))
            val bootGuest = model.shouldBootAsGuest()
            runCatching {
                worker.ensureStarted(
                    tvName,
                    openAuth = true,
                    settings = savedSettings,
                    guest = bootGuest,
                    storageDirOverride = model.linkedStorageDirOrNull(),
                    skipAutoMigrate = model.shouldSkipAutoMigrate(),
                )
            }
                .onFailure { err ->
                    Log.e("PearTubeTV", "Receiver ensureStarted failed", err)
                    if (worker.apiUrl.value.isNullOrBlank()) {
                        model.reportStartupError(err.message ?: err.toString())
                    }
                }
            // Catch USB 3.0 SSDs that finish vold mounting a few seconds after Android TV boot.
            for (waitMs in listOf(5_000L, 15_000L)) {
                delay(waitMs)
                runCatching {
                    worker.ensureStarted(
                        tvName,
                        openAuth = true,
                        settings = model.bootSettings(savedSettings),
                        forceRefreshStorage = true,
                        guest = model.shouldBootAsGuest(),
                        storageDirOverride = model.linkedStorageDirOrNull(),
                        skipAutoMigrate = model.shouldSkipAutoMigrate(),
                    )
                }.onFailure { err ->
                    Log.e("PearTubeTV", "Receiver refresh ensureStarted failed", err)
                }
            }
        }
        val mediaFilter = IntentFilter().apply {
            addAction(Intent.ACTION_MEDIA_MOUNTED)
            addAction(Intent.ACTION_MEDIA_UNMOUNTED)
            addAction(Intent.ACTION_MEDIA_EJECT)
            addDataScheme("file")
        }
        val mediaReceiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                appScope.launch {
                    delay(1200)
                    val savedSettings = model.bootSettings(Settings.scrubMnemonic(castDir))
                    runCatching {
                        worker.ensureStarted(
                            tvName,
                            openAuth = true,
                            settings = savedSettings,
                            forceRefreshStorage = true,
                            guest = model.shouldBootAsGuest(),
                            storageDirOverride = model.linkedStorageDirOrNull(),
                            skipAutoMigrate = model.shouldSkipAutoMigrate(),
                        )
                    }
                }
            }
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(mediaReceiver, mediaFilter, RECEIVER_EXPORTED)
        else registerReceiver(mediaReceiver, mediaFilter)
        val wifi = getSystemService(WifiManager::class.java)
        multicastLock = wifi.createMulticastLock("PearTube TV mDNS").apply {
            setReferenceCounted(false)
            acquire()
        }
        @Suppress("DEPRECATION")
        highPerfWifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "PearTube TV wifi").apply {
            setReferenceCounted(false)
            acquire()
        }
        cpuWakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "peartube:receiver")
            .apply {
                setReferenceCounted(false)
                acquire()
            }
    }
}

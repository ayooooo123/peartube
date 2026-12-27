package com.peartube.receiver

import android.app.Activity
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.system.Os
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import java.io.File

/** The model and engine belong to the process; visibility or a promoted service owns their active time. */
class ReceiverApp : Application() {
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var availability: ReceiverAvailability
    val keepReceiverAvailable: StateFlow<Boolean> get() = availability.keepReceiverAvailable
    private var multicastLock: WifiManager.MulticastLock? = null
    private var highPerfWifiLock: WifiManager.WifiLock? = null
    private var cpuWakeLock: PowerManager.WakeLock? = null
    private var storageRefresh: Job? = null
    private var bootChecks: Job? = null
    private var mountJob: Job? = null

    // Activity creation may read the model before onStart. A boot broadcast needs neither singleton.
    val worker by lazy {
        // Native Rust/Bare addons (including peartube-ubit-bare audio_config) read $TMPDIR
        // via std::env::temp_dir(); without it Android falls back to /data/local/tmp (EACCES).
        runCatching {
            val tmpDir = File(cacheDir, "tmp").apply { mkdirs() }
            Os.setenv("TMPDIR", tmpDir.absolutePath, true)
        }
        val engine = ReceiverWorker(this) { availability.backgroundAllowed }
        val startedAtMs = SystemClock.elapsedRealtime()
        appScope.launch {
            engine.events.collect { if (it == ReceiverEvent.Exited) recoverEngine(startedAtMs) }
        }
        engine
    }
    val model by lazy { TvModel(this, worker) }
    val remoteServer by lazy {
        TvRemoteServer(
            context = this,
            stateProvider = { model.buildRemoteStateJson() },
            onCommand = { cmd -> if (availability.active) model.handleRemoteCommand(cmd) },
            onLoad = { req -> if (availability.active) model.handleRemoteLoad(req) },
        ).also(model::attachRemoteServer)
    }

    override fun onCreate() {
        super.onCreate()
        availability = ReceiverAvailability(
            enabled = ReceiverPreference.read(this),
            startService = { ReceiverService.start(this) },
            stopService = { ReceiverService.stop(this) },
            onActiveChanged = { active -> if (active) activate() else deactivate() },
        )
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) = availability.activityStarted()
            override fun onActivityStopped(activity: Activity) = availability.activityStopped()
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
    }

    fun setKeepReceiverAvailable(enabled: Boolean) {
        if (enabled == keepReceiverAvailable.value) return
        ReceiverPreference.write(this, enabled)
        availability.setEnabled(enabled)
    }

    /** Called only after ReceiverService has entered the foreground. */
    fun ensureRunning() = availability.serviceStarted()

    fun serviceStopped() = availability.serviceStopped()

    /**
     * The worklet and its bridge are created once per process, so a stopped engine only comes
     * back in a new process. An engine that stops during startup keeps the banner instead.
     */
    private fun recoverEngine(startedAtMs: Long) {
        if (!availability.active || (!worker.activityResumed && !availability.backgroundAllowed)) return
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

    private fun refreshStorage() {
        // Cancelling an already submitted node start loses its reply, not the start itself.
        // Let that one operation finish on resume instead of submitting a second start.
        if (!availability.active || storageRefresh?.isActive == true) return
        storageRefresh = appScope.launch(Dispatchers.IO) {
            try {
                worker.ensureStarted(
                    name = model.defaultTvName(),
                    openAuth = true,
                    settings = model.bootSettings(),
                    forceRefreshStorage = true,
                    guest = model.shouldBootAsGuest(),
                    storageDirOverride = model.linkedStorageDirOrNull(),
                    skipAutoMigrate = model.shouldSkipAutoMigrate(),
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (err: Exception) {
                Log.e("PearTubeTV", "Receiver ensureStarted failed", err)
                if (availability.active && worker.apiUrl.value.isNullOrBlank()) {
                    model.reportStartupError(err.message ?: err.toString())
                }
            }
        }
    }

    private val mediaReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (!availability.active) return
            mountJob?.cancel()
            mountJob = appScope.launch {
                delay(1_200)
                refreshStorage()
            }
        }
    }

    private fun activate() {
        val defaultName = model.defaultTvName()
        worker.resume()
        remoteServer.start { worker.info.value?.name?.takeIf { it.isNotBlank() } ?: defaultName }
        refreshStorage()
        bootChecks = appScope.launch {
            // External drives may mount a few seconds after Android TV boot.
            delay(5_000)
            refreshStorage()
            delay(15_000)
            refreshStorage()
        }
        val mediaFilter = IntentFilter().apply {
            addAction(Intent.ACTION_MEDIA_MOUNTED)
            addAction(Intent.ACTION_MEDIA_UNMOUNTED)
            addAction(Intent.ACTION_MEDIA_EJECT)
            addDataScheme("file")
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(mediaReceiver, mediaFilter, RECEIVER_EXPORTED)
        else registerReceiver(mediaReceiver, mediaFilter)
        val wifi = getSystemService(WifiManager::class.java)
        multicastLock = wifi?.createMulticastLock("PearTube TV mDNS")?.apply {
            setReferenceCounted(false)
            acquire()
        }
        @Suppress("DEPRECATION")
        highPerfWifiLock = wifi?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "PearTube TV wifi")?.apply {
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

    private fun deactivate() {
        worker.suspend()
        bootChecks?.cancel()
        bootChecks = null
        mountJob?.cancel()
        mountJob = null
        unregisterReceiver(mediaReceiver)
        remoteServer.stop()
        multicastLock?.release()
        multicastLock = null
        highPerfWifiLock?.release()
        highPerfWifiLock = null
        cpuWakeLock?.release()
        cpuWakeLock = null
    }
}

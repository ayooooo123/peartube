package com.peartube.app

import android.app.Application
import android.system.Os
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import java.io.File

class PearTubeApp : Application() {
    lateinit var model: AppModel
        private set

    override fun onCreate() {
        super.onCreate()
        // Native Rust/Bare addons (including peartube-ubit-bare audio_config) read $TMPDIR
        // via std::env::temp_dir(); without it Android falls back to /data/local/tmp (EACCES).
        runCatching {
            val tmpDir = File(cacheDir, "tmp").apply { mkdirs() }
            Os.setenv("TMPDIR", tmpDir.absolutePath, true)
        }
        ExternalImageCache.init(this)
        model = AppModel(this)
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                model.onForeground()
            }

            override fun onStop(owner: LifecycleOwner) {
                model.inForeground = false
                model.onBackground()
            }
        })
    }
}

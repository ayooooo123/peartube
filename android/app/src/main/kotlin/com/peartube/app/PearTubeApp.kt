package com.peartube.app

import android.app.Application
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.system.Os
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import java.io.File

internal const val SHORTCUT_ACTION_GLOBAL_RADIO = "com.peartube.app.shortcut.GLOBAL_RADIO"
internal const val SHORTCUT_ACTION_LISTEN = "com.peartube.app.shortcut.LISTEN"
internal const val SHORTCUT_ACTION_SHUFFLE_LIKED = "com.peartube.app.shortcut.SHUFFLE_LIKED"
internal const val SHORTCUT_ACTION_SEARCH_MUSIC = "com.peartube.app.shortcut.SEARCH_MUSIC"

class PearTubeApp : Application() {
    lateinit var model: AppModel
        private set

    override fun onCreate() {
        super.onCreate()
        // First, so a crash anywhere after this leaves its crash.json (Diagnostics.kt) for the next export.
        Diagnostics.installCrashCapture(Diagnostics.crashDir(this))
        // Native Rust/Bare addons (including peartube-ubit-bare audio_config) read $TMPDIR
        // via std::env::temp_dir(); without it Android falls back to /data/local/tmp (EACCES).
        runCatching {
            val tmpDir = File(cacheDir, "tmp").apply { mkdirs() }
            Os.setenv("TMPDIR", tmpDir.absolutePath, true)
        }
        ExternalImageCache.init(this)
        model = AppModel(this)
        registerMusicLauncherShortcuts()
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

    private fun registerMusicLauncherShortcuts() {
        runCatching {
            val sm = getSystemService(ShortcutManager::class.java) ?: return
            val shortcuts = listOf(
                ShortcutInfo.Builder(this, "music_global_radio")
                    .setShortLabel("Global Radio")
                    .setLongLabel("Play Global Radio")
                    .setIcon(Icon.createWithResource(this, android.R.drawable.ic_media_play))
                    .setIntent(
                        Intent(this, MainActivity::class.java)
                            .setAction(SHORTCUT_ACTION_GLOBAL_RADIO)
                            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    )
                    .setRank(0)
                    .build(),
                ShortcutInfo.Builder(this, "music_listen")
                    .setShortLabel("Play Music")
                    .setLongLabel("Open Music Library")
                    .setIcon(Icon.createWithResource(this, android.R.drawable.ic_media_play))
                    .setIntent(
                        Intent(this, MainActivity::class.java)
                            .setAction(SHORTCUT_ACTION_LISTEN)
                            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    )
                    .setRank(1)
                    .build(),
                ShortcutInfo.Builder(this, "music_shuffle_liked")
                    .setShortLabel("Shuffle Liked")
                    .setLongLabel("Shuffle Liked Songs")
                    .setIcon(Icon.createWithResource(this, android.R.drawable.ic_menu_rotate))
                    .setIntent(
                        Intent(this, MainActivity::class.java)
                            .setAction(SHORTCUT_ACTION_SHUFFLE_LIKED)
                            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    )
                    .setRank(2)
                    .build(),
                ShortcutInfo.Builder(this, "music_search")
                    .setShortLabel("Search Music")
                    .setLongLabel("Search Songs & Artists")
                    .setIcon(Icon.createWithResource(this, android.R.drawable.ic_menu_search))
                    .setIntent(
                        Intent(this, MainActivity::class.java)
                            .setAction(SHORTCUT_ACTION_SEARCH_MUSIC)
                            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    )
                    .setRank(3)
                    .build(),
            )
            sm.dynamicShortcuts = shortcuts
        }
    }
}

package com.peartube.app.player

import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.media.ImageReader
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLSurface
import android.opengl.GLES20
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.view.Surface
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Off-screen [Surface] that drains video frames while the Activity's [android.view.SurfaceView]
 * is destroyed (screen locked or app backgrounded). Keeping a live video surface registered with
 * [NativePlayer] prevents `peartube-media`'s video pipeline from stalling on `SinkError::Unavailable`
 * and blocking the demuxer / starving audio on interleaved streams (such as Rumble MPEG-TS).
 *
 * Uses a 1x1 EGL pbuffer + [SurfaceTexture] drainer (compatible with both hardware MediaCodec and
 * software `ANativeWindow_lock` paths), falling back to a private [ImageReader] if EGL is absent.
 */
internal class BackgroundVideoSurface private constructor(
    val surface: Surface,
    private val thread: HandlerThread,
    private val glHandler: Handler,
    private val cleanup: () -> Unit,
) {
    private val released = AtomicBoolean(false)

    fun release() {
        if (!released.compareAndSet(false, true)) return
        glHandler.post {
            runCatching(cleanup)
            runCatching { thread.quitSafely() }
        }
    }

    companion object {
        private const val TAG = "PearTubeBgSurface"

        fun create(): BackgroundVideoSurface? {
            val thread = HandlerThread("peartube-bg-surface").apply { start() }
            val looper = thread.looper
            if (looper == null) {
                runCatching { thread.quitSafely() }
                return null
            }
            val handler = Handler(looper)
            var result: BackgroundVideoSurface? = null
            val latch = CountDownLatch(1)
            handler.post {
                result = createEglSurface(thread, handler) ?: createImageReaderSurface(thread, handler)
                latch.countDown()
            }
            val ready = runCatching { latch.await(500L, TimeUnit.MILLISECONDS) }.getOrDefault(false)
            if (!ready || result == null) {
                if (result != null) {
                    result?.release()
                } else {
                    handler.post { runCatching { thread.quitSafely() } }
                }
                return null
            }
            return result
        }

        private fun createEglSurface(thread: HandlerThread, handler: Handler): BackgroundVideoSurface? {
            var display: EGLDisplay = EGL14.EGL_NO_DISPLAY
            var context: EGLContext = EGL14.EGL_NO_CONTEXT
            var pbuffer: EGLSurface = EGL14.EGL_NO_SURFACE
            var texId = 0
            var surfaceTexture: SurfaceTexture? = null
            var surface: Surface? = null
            try {
                display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
                if (display == EGL14.EGL_NO_DISPLAY) return null
                val version = IntArray(2)
                if (!EGL14.eglInitialize(display, version, 0, version, 1)) return null

                val configAttrs = intArrayOf(
                    EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                    EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
                    EGL14.EGL_RED_SIZE, 8,
                    EGL14.EGL_GREEN_SIZE, 8,
                    EGL14.EGL_BLUE_SIZE, 8,
                    EGL14.EGL_ALPHA_SIZE, 8,
                    EGL14.EGL_NONE,
                )
                val configs = arrayOfNulls<EGLConfig>(1)
                val numConfigs = IntArray(1)
                if (!EGL14.eglChooseConfig(display, configAttrs, 0, configs, 0, 1, numConfigs, 0) ||
                    numConfigs[0] <= 0
                ) {
                    EGL14.eglTerminate(display)
                    return null
                }
                val config = configs[0] ?: run {
                    EGL14.eglTerminate(display)
                    return null
                }

                val ctxAttrs = intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE)
                context = EGL14.eglCreateContext(display, config, EGL14.EGL_NO_CONTEXT, ctxAttrs, 0)
                if (context == EGL14.EGL_NO_CONTEXT) {
                    EGL14.eglTerminate(display)
                    return null
                }

                val pbAttrs = intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE)
                pbuffer = EGL14.eglCreatePbufferSurface(display, config, pbAttrs, 0)
                if (pbuffer == EGL14.EGL_NO_SURFACE || !EGL14.eglMakeCurrent(display, pbuffer, pbuffer, context)) {
                    if (pbuffer != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display, pbuffer)
                    EGL14.eglDestroyContext(display, context)
                    EGL14.eglTerminate(display)
                    return null
                }

                val textures = IntArray(1)
                GLES20.glGenTextures(1, textures, 0)
                texId = textures[0]
                if (texId == 0) {
                    teardownEgl(display, pbuffer, context, 0, null, null)
                    return null
                }

                val st = SurfaceTexture(texId).apply {
                    setDefaultBufferSize(16, 16)
                    setOnFrameAvailableListener({ tex -> runCatching { tex.updateTexImage() } }, handler)
                }
                surfaceTexture = st
                val surf = Surface(st)
                surface = surf

                val d = display
                val pb = pbuffer
                val ctx = context
                val tid = texId
                return BackgroundVideoSurface(surf, thread, handler) {
                    teardownEgl(d, pb, ctx, tid, st, surf)
                }
            } catch (err: Exception) {
                Log.w(TAG, "EGL background video surface unavailable, falling back to ImageReader", err)
                teardownEgl(display, pbuffer, context, texId, surfaceTexture, surface)
                return null
            }
        }

        private fun teardownEgl(
            display: EGLDisplay,
            pbuffer: EGLSurface,
            context: EGLContext,
            texId: Int,
            surfaceTexture: SurfaceTexture?,
            surface: Surface?,
        ) {
            runCatching { surfaceTexture?.setOnFrameAvailableListener(null) }
            runCatching { surface?.release() }
            runCatching { surfaceTexture?.release() }
            if (texId != 0 && display != EGL14.EGL_NO_DISPLAY && context != EGL14.EGL_NO_CONTEXT) {
                runCatching { GLES20.glDeleteTextures(1, intArrayOf(texId), 0) }
            }
            if (display != EGL14.EGL_NO_DISPLAY) {
                runCatching {
                    EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
                }
                if (pbuffer != EGL14.EGL_NO_SURFACE) {
                    runCatching { EGL14.eglDestroySurface(display, pbuffer) }
                }
                if (context != EGL14.EGL_NO_CONTEXT) {
                    runCatching { EGL14.eglDestroyContext(display, context) }
                }
                runCatching { EGL14.eglReleaseThread() }
                runCatching { EGL14.eglTerminate(display) }
            }
        }

        private fun createImageReaderSurface(thread: HandlerThread, handler: Handler): BackgroundVideoSurface? =
            runCatching {
                val reader = ImageReader.newInstance(16, 16, ImageFormat.PRIVATE, 4)
                reader.setOnImageAvailableListener({ r ->
                    runCatching { r.acquireLatestImage()?.close() }
                }, handler)
                BackgroundVideoSurface(reader.surface, thread, handler) {
                    runCatching { reader.setOnImageAvailableListener(null, null) }
                    runCatching { reader.close() }
                }
            }.onFailure { err ->
                Log.w(TAG, "ImageReader background video surface unavailable", err)
            }.getOrNull()
    }
}

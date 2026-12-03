package com.peartube.app.ui

import android.graphics.Bitmap
import android.util.LruCache
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.lerp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.abs

data class ShowAtmosphere(
    val ambientGlow: Color = AmbientBrandGlow,
    val tintedCanvas: Color = Bg,
    val subtleAccent: Color = Pearl,
)

private object AtmosphereCache {
    val lru = LruCache<String, ShowAtmosphere>(64)
}

/**
 * Zero-dependency OLED-safe ambient color extractor from show/album artwork.
 * Clamps lightness tightly so the page breathes with the film's color grade
 * without ever turning dark mode into muddy neon or hurting contrast.
 */
suspend fun extractShowAtmosphere(
    cacheKey: String,
    bitmap: ImageBitmap?,
): ShowAtmosphere {
    if (bitmap == null || cacheKey.isBlank()) return ShowAtmosphere()
    AtmosphereCache.lru.get(cacheKey)?.let { return it }
    val computed = withContext(Dispatchers.Default) {
        val src = bitmap.asAndroidBitmap()
        if (src.isRecycled || src.width <= 0 || src.height <= 0) {
            return@withContext ShowAtmosphere()
        }
        val sampleW = 24
        val sampleH = 14
        val scaled = if (src.width > sampleW || src.height > sampleH) {
            Bitmap.createScaledBitmap(src, sampleW, sampleH, true)
        } else {
            src
        }
        val pixels = IntArray(scaled.width * scaled.height)
        try {
            scaled.getPixels(pixels, 0, scaled.width, 0, 0, scaled.width, scaled.height)
        } finally {
            if (scaled !== src) scaled.recycle()
        }

        val hueWeights = FloatArray(30) // 12-degree hue bins
        val hsv = FloatArray(3)
        for (px in pixels) {
            val a = (px ushr 24) and 0xFF
            if (a < 180) continue
            android.graphics.Color.colorToHSV(px, hsv)
            val sat = hsv[1]
            val value = hsv[2]
            if (sat < 0.16f || value < 0.16f || value > 0.94f) continue
            val bin = ((hsv[0] / 12f).toInt()).coerceIn(0, 29)
            val midBonus = 1f - abs(value - 0.55f)
            hueWeights[bin] += sat * sat * (0.4f + midBonus)
        }

        var bestBin = -1
        var bestWeight = 0f
        for (i in hueWeights.indices) {
            if (hueWeights[i] > bestWeight) {
                bestWeight = hueWeights[i]
                bestBin = i
            }
        }
        if (bestBin < 0 || bestWeight < 0.25f) {
            ShowAtmosphere()
        } else {
            val hue = (bestBin * 12f + 6f) % 360f
            val deepTint = Color.hsl(hue = hue, saturation = 0.42f, lightness = 0.11f)
            val glow = Color.hsl(hue = hue, saturation = 0.58f, lightness = 0.44f).copy(alpha = 0.22f)
            val softAccent = Color.hsl(hue = hue, saturation = 0.45f, lightness = 0.78f)
            ShowAtmosphere(
                ambientGlow = glow,
                tintedCanvas = lerp(Bg, deepTint, 0.42f),
                subtleAccent = softAccent,
            )
        }
    }
    AtmosphereCache.lru.put(cacheKey, computed)
    return computed
}

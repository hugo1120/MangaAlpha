package io.github.xjogger.fakekomga115.reader.data

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import tachiyomi.decoder.ImageDecoder

// For full pages the decoder already defines its coordinates relative to the cropped image.
internal fun pageImageRegion(decoder: ImageDecoder, half: PageHalf, cropBorders: Boolean): Rect {
    val region = half.region(decoder.width, decoder.height)
    return if (cropBorders && half != PageHalf.FULL) cropSplitRegion(region, decoder::decode) else region
}

/** Inspect a bounded sample inside the raw half, then use the resulting region for tiled decoding. */
internal fun cropSplitRegion(region: Rect, decode: (Rect, Int) -> Bitmap?): Rect {
    if (region.isEmpty) return region
    var sample = 1
    while (maxOf(region.width(), region.height()) / sample > 512) sample *= 2
    val bitmap = decode(region, sample) ?: return region
    try {
        val width = bitmap.width
        val height = bitmap.height
        if (width <= 0 || height <= 0) return region
        val pixels = IntArray(width * height)
        bitmap.getPixels(pixels, 0, width, 0, 0, width, height)
        fun tone(color: Int): Int = when {
            Color.alpha(color) < 16 -> 1
            minOf(Color.red(color), Color.green(color), Color.blue(color)) >= 245 -> 1
            maxOf(Color.red(color), Color.green(color), Color.blue(color)) <= 10 -> -1
            else -> 0
        }
        fun borderDepth(lineCount: Int, lineLength: Int, pixel: (Int, Int) -> Int): Int {
            val border = tone(pixel(0, 0))
            if (border == 0) return 0
            for (line in 0 until lineCount) {
                if ((0 until lineLength).any { tone(pixel(line, it)) != border }) return line
            }
            return 0
        }
        val left = borderDepth(width, height) { x, y -> pixels[y * width + x] }
        val right = borderDepth(width, height) { x, y -> pixels[y * width + width - 1 - x] }
        val innerWidth = width - left - right
        if (innerWidth <= 0) return region
        val top = borderDepth(height, innerWidth) { y, x -> pixels[y * width + left + x] }
        val bottom = borderDepth(height, innerWidth) { y, x -> pixels[(height - 1 - y) * width + left + x] }
        if (top + bottom >= height) return region

        // Preserve one sample at uncertain boundaries and leave the original split coordinates intact.
        fun inset(depth: Int) = (depth - if (sample == 1) 0 else 1).coerceAtLeast(0) * sample
        return Rect(
            region.left + inset(left), region.top + inset(top),
            region.right - inset(right), region.bottom - inset(bottom),
        ).takeUnless(Rect::isEmpty) ?: region
    } finally {
        bitmap.recycle()
    }
}

package io.github.xjogger.fakekomga115.reader.viewer

import android.graphics.Bitmap
import android.graphics.Matrix
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sin

internal enum class DownsampleFilter(val label: String, val nativeCode: Int) {
    OFF("关闭（系统原生）", -1),
    MITCHELL("Mitchell", 0),
    AREA("区域平均", 1),
    CATMULL_ROM("Catmull-Rom", 2),
    LANCZOS3("Lanczos3", 3),
}

internal object PageResampler {
    // Leave room for two concurrent decodes, rotation, SSIV tiles and the display bitmap.
    const val MAX_SOURCE_PIXELS = 6L * 1024 * 1024
    private const val MAX_TARGET_PIXELS = 4L * 1024 * 1024
    private const val MAX_TARGET_EDGE = 8192
    private const val MAX_SOURCE_EDGE = 32_768

    private val nativeAvailable by lazy {
        try {
            System.loadLibrary("mangaresample")
            true
        } catch (_: UnsatisfiedLinkError) {
            false
        } catch (_: SecurityException) {
            false
        }
    }

    fun supportsTarget(width: Int, height: Int): Boolean =
        width in 1..MAX_TARGET_EDGE && height in 1..MAX_TARGET_EDGE &&
            width.toLong() * height <= MAX_TARGET_PIXELS

    fun decodeSample(width: Int, height: Int): Int {
        require(width > 0 && height > 0)
        var sample = 1
        while (!supportsSource(
                (width.toLong() + sample - 1) / sample,
                (height.toLong() + sample - 1) / sample,
            )
        ) sample *= 2
        return sample
    }

    private fun supportsSource(width: Long, height: Long): Boolean =
        width <= MAX_SOURCE_EDGE && height <= MAX_SOURCE_EDGE && width * height <= MAX_SOURCE_PIXELS

    /** The output covers [top, bottom] in source pixel edges, including any fractional offsets. */
    fun resize(
        source: Bitmap, width: Int, height: Int, filter: DownsampleFilter,
        top: Double = 0.0, bottom: Double = source.height.toDouble(),
    ): Bitmap {
        require(filter != DownsampleFilter.OFF)
        require(supportsTarget(width, height))
        require(supportsSource(source.width.toLong(), source.height.toLong()))
        require(top >= 0.0 && bottom > top && bottom <= source.height)
        if (width == source.width && height == source.height && top == 0.0 && bottom == source.height.toDouble()) {
            return source
        }
        val result = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        try {
            val resized = nativeAvailable && source.config == Bitmap.Config.ARGB_8888 &&
                (!source.hasAlpha() || source.isPremultiplied) &&
                resizeNative(source, result, filter.nativeCode, top, bottom)
            if (!resized) resizeKotlin(source, result, filter, top, bottom)
            result.setHasAlpha(source.hasAlpha())
            return result
        } catch (error: Throwable) {
            result.recycle()
            throw error
        }
    }

    /** Takes ownership of the decoded bitmap and returns a bitmap owned by the caller. */
    fun resizeDecoded(
        decoded: Bitmap, width: Int, height: Int, filter: DownsampleFilter, rotation: Int = 0,
        top: Double = 0.0, bottom: Double? = null,
    ): Bitmap {
        var source = decoded
        var result: Bitmap? = null
        try {
            if (rotation != 0) {
                val matrix = Matrix().apply { setRotate(rotation.toFloat()) }
                source = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, false)
            }
            return resize(source, width, height, filter, top, bottom ?: source.height.toDouble()).also { result = it }
        } finally {
            if (source !== decoded) decoded.recycle()
            if (source !== result) source.recycle()
        }
    }

    fun resizeStrip(
        decoded: Bitmap, layoutWidth: Int, layoutHeight: Int, filter: DownsampleFilter,
        rotation: Int, top: Double, bottom: Double,
    ): Bitmap {
        val width = layoutWidth.coerceAtMost(MAX_TARGET_EDGE)
        val height = (layoutHeight.toDouble() * width / layoutWidth).roundToInt().coerceAtLeast(1)
        return resizeDecoded(decoded, width, height, filter, rotation, top, bottom)
    }

    private external fun resizeNative(
        source: Bitmap, target: Bitmap, filter: Int, top: Double, bottom: Double,
    ): Boolean

    private fun resizeKotlin(source: Bitmap, target: Bitmap, filter: DownsampleFilter, top: Double, bottom: Double) {
        val horizontal = sampleWeights(source.width, target.width, filter, 0.0, source.width.toDouble())
        val vertical = sampleWeights(source.height, target.height, filter, top, bottom)
        val input = IntArray(source.width)
        val output = IntArray(target.width)
        val row = FloatArray(target.width * 4)
        val sum = FloatArray(row.size)
        var lastRow = -1
        for ((y, taps) in vertical.withIndex()) {
            sum.fill(0f)
            for ((offset, weight) in taps.weights.withIndex()) {
                val sourceY = (taps.start + offset).coerceIn(0, source.height - 1)
                if (sourceY != lastRow) {
                    source.getPixels(input, 0, source.width, 0, sourceY, source.width, 1)
                    filterRow(input, horizontal, row)
                    lastRow = sourceY
                }
                for (index in row.indices) sum[index] += row[index] * weight
            }
            for (x in output.indices) {
                val index = x * 4
                val alpha = sum[index + 3].roundToInt().coerceIn(0, 255)
                fun channel(offset: Int) = (sum[index + offset] * 255f / sum[index + 3]).roundToInt().coerceIn(0, 255)
                output[x] = if (alpha == 0) 0 else
                    (alpha shl 24) or (channel(0) shl 16) or (channel(1) shl 8) or channel(2)
            }
            target.setPixels(output, 0, target.width, 0, y, target.width, 1)
        }
    }

    private fun filterRow(input: IntArray, horizontal: Array<Taps>, row: FloatArray) {
        row.fill(0f)
        for ((x, taps) in horizontal.withIndex()) {
            val index = x * 4
            for ((offset, weight) in taps.weights.withIndex()) {
                val color = input[(taps.start + offset).coerceIn(0, input.lastIndex)]
                val alpha = color ushr 24
                val premultipliedWeight = weight * (alpha / 255f)
                row[index] += ((color ushr 16) and 255) * premultipliedWeight
                row[index + 1] += ((color ushr 8) and 255) * premultipliedWeight
                row[index + 2] += (color and 255) * premultipliedWeight
                row[index + 3] += alpha * weight
            }
        }
    }

    private data class Taps(val start: Int, val weights: FloatArray)

    private fun sampleWeights(input: Int, output: Int, filter: DownsampleFilter, start: Double, end: Double): Array<Taps> {
        val step = (end - start) / output
        val stretch = maxOf(step, 1.0)
        val radius = when (filter) {
            DownsampleFilter.AREA -> (step + 1) / 2
            DownsampleFilter.LANCZOS3 -> 3 * stretch
            else -> 2 * stretch
        }
        return Array(output) { index ->
            val center = start + (index + .5) * step
            if (step == 1.0 && start == floor(start)) {
                Taps((start.toInt() + index).coerceIn(0, input - 1), floatArrayOf(1f))
            } else {
                val first = ceil(center - .5 - radius).toInt()
                val last = floor(center - .5 + radius).toInt()
                val weights = DoubleArray(last - first + 1) { offset ->
                    val distance = abs(first + offset + .5 - center)
                    when (filter) {
                        DownsampleFilter.OFF -> error("System scaling does not use resampling weights")
                        DownsampleFilter.AREA -> minOf(step, 1.0, radius - distance).coerceAtLeast(0.0)
                        DownsampleFilter.MITCHELL -> cubic(distance / stretch, 1.0 / 3, 1.0 / 3)
                        DownsampleFilter.CATMULL_ROM -> cubic(distance / stretch, 0.0, .5)
                        DownsampleFilter.LANCZOS3 -> {
                            val x = distance / stretch
                            if (x < 3.0) sinc(x) * sinc(x / 3) else 0.0
                        }
                    }
                }
                val total = weights.sum()
                Taps(first, FloatArray(weights.size) { (weights[it] / total).toFloat() })
            }
        }
    }

    private fun cubic(x: Double, b: Double, c: Double): Double = when {
        x < 1 -> ((12 - 9 * b - 6 * c) * x * x * x + (-18 + 12 * b + 6 * c) * x * x + 6 - 2 * b) / 6
        x < 2 -> ((-b - 6 * c) * x * x * x + (6 * b + 30 * c) * x * x + (-12 * b - 48 * c) * x + 8 * b + 24 * c) / 6
        else -> 0.0
    }

    private fun sinc(x: Double): Double = if (x == 0.0) 1.0 else sin(PI * x) / (PI * x)
}

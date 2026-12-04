package io.github.xjogger.fakekomga115.reader.viewer

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import kotlin.math.abs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PageResamplerTest {
    private val filters = DownsampleFilter.entries.filter { it != DownsampleFilter.OFF }

    @Test
    fun nativeFilterCodesAreStableAfterAddingSystemScaling() {
        assertEquals(-1, DownsampleFilter.OFF.nativeCode)
        assertEquals(0, DownsampleFilter.MITCHELL.nativeCode)
        assertEquals(1, DownsampleFilter.AREA.nativeCode)
        assertEquals(2, DownsampleFilter.CATMULL_ROM.nativeCode)
        assertEquals(3, DownsampleFilter.LANCZOS3.nativeCode)
    }

    @Test
    fun webtoonSystemScalingKeepsDecodedPixelsAndOwnsTheBitmap() {
        val decoded = bitmap(80, 60) { _, _ -> Color.RED }
        val plan = StripImageView.Plan(40, 120, 1, 30, 0, 1..1)
        val strip = StripRegion(Rect(0, 0, 80, 240), rotation = 0).decode(plan, 1, DownsampleFilter.OFF) { rect, sample ->
            assertEquals(Rect(0, 60, 80, 120), rect)
            assertEquals(1, sample)
            decoded
        }
        try {
            assertTrue(decoded === strip.bitmap)
            assertFalse(decoded.isRecycled)
        } finally {
            decoded.recycle()
        }
    }

    @Test
    fun webtoonSystemScalingCapsDecodedStripHeightAt4096Pixels() {
        val decoded = bitmap(100, 3000) { _, _ -> Color.BLUE }
        val plan = StripImageView.Plan(100, 100, 1, 100, 0, 0..0)
        var capturedSample = 0
        var capturedRect: Rect? = null
        val strip = StripRegion(Rect(0, 0, 400, 12000), rotation = 0).decode(plan, 0, DownsampleFilter.OFF) { rect, sample ->
            capturedRect = rect
            capturedSample = sample
            decoded
        }
        try {
            assertEquals(4, capturedSample)
            assertEquals(Rect(0, 0, 400, 12000), capturedRect)
            assertTrue(checkNotNull(capturedRect).height().toLong() <= 4096L * capturedSample)
            assertTrue(decoded === strip.bitmap)
        } finally {
            decoded.recycle()
        }
    }

    @Test
    fun einkChoosesItsFirstFrameOnceAndDiscardsLateResampling() {
        val fallback = EinkPagePresentation()
        assertTrue(fallback.waiting)
        fallback.showNative()
        assertFalse(fallback.waiting)
        assertFalse(fallback.acceptResampled())

        val highQuality = EinkPagePresentation()
        assertTrue(highQuality.acceptResampled())
        assertFalse(highQuality.waiting)
        assertFalse(highQuality.acceptResampled())
    }

    @Test
    fun fourFiltersProduceDistinctImpulseResponsesAndPreserveOpacity() {
        val source = bitmap(17, 1) { x, _ -> if (x == 7) Color.WHITE else Color.BLACK }
        val responses = filters.map { filter ->
            val resized = PageResampler.resize(source, 7, 1, filter)
            try {
                val response = (0 until resized.width).map { x ->
                    val pixel = resized.getPixel(x, 0)
                    assertEquals(255, Color.alpha(pixel))
                    Color.red(pixel)
                }
                response
            } finally {
                resized.recycle()
            }
        }
        assertEquals(4, responses.toSet().size)
        assertEquals(listOf(0, 0, 30, 75, 0, 0, 0), responses[filters.indexOf(DownsampleFilter.AREA)])
        source.recycle()
    }

    @Test
    fun checkerboardDownsamplingSuppressesMoireWithEveryFilter() {
        val source = bitmap(197, 181) { x, y -> if ((x + y) % 2 == 0) Color.BLACK else Color.WHITE }
        for (filter in filters) {
            val result = PageResampler.resize(source, 34, 31, filter)
            var maxDeviation = 0
            for (y in 2 until result.height - 2) {
                for (x in 2 until result.width - 2) {
                    maxDeviation = maxOf(maxDeviation, abs(Color.red(result.getPixel(x, y)) - 128))
                }
            }
            assertTrue("$filter leaves $maxDeviation levels of checkerboard contrast", maxDeviation <= 4)
            result.recycle()
        }
        source.recycle()
    }

    @Test
    fun areaWeightsFractionalFootprintsAndAlphaCoverage() {
        val source = bitmap(3, 1) { x, _ -> if (x == 0) Color.WHITE else Color.BLACK }
        val fractional = PageResampler.resize(source, 2, 1, DownsampleFilter.AREA)
        assertEquals(Color.rgb(170, 170, 170), fractional.getPixel(0, 0))
        assertEquals(Color.BLACK, fractional.getPixel(1, 0))
        fractional.recycle()
        source.recycle()

        val alpha = bitmap(2, 1) { x, _ -> if (x == 0) Color.RED else Color.TRANSPARENT }
        for (filter in filters) {
            val result = PageResampler.resize(alpha, 1, 1, filter)
            val pixel = result.getPixel(0, 0)
            assertTrue(abs(Color.alpha(pixel) - 128) <= 1)
            assertEquals(255, Color.red(pixel))
            result.recycle()
        }
        alpha.recycle()
    }

    @Test
    fun filteredBandsKeepThePhaseOfTheWholeImage() {
        val source = bitmap(29, 73) { x, y -> Color.rgb((x * 10 + y * 13) % 256, 180, 100) }
        val piece = Bitmap.createBitmap(source, 0, 12, 29, 40)
        for (filter in filters) {
            val full = PageResampler.resize(source, 11, 31, filter)
            val band = PageResampler.resize(piece, 11, 6, filter, 10 * 73.0 / 31 - 12, 16 * 73.0 / 31 - 12)
            for (y in 0 until band.height) {
                for (x in 0 until band.width) {
                    assertTrue(abs(Color.red(full.getPixel(x, y + 10)) - Color.red(band.getPixel(x, y))) <= 1)
                }
            }
            full.recycle()
            band.recycle()
        }
        piece.recycle()
        source.recycle()
    }

    @Test
    fun decodeBudgetKeepsFullResolutionWhenPossible() {
        assertEquals(1, PageResampler.decodeSample(2000, 3000))
        assertEquals(2, PageResampler.decodeSample(4000, 6000))
        assertEquals(4, PageResampler.decodeSample(9000, 9000))
        assertFalse(PageResampler.supportsTarget(6000, 6000))
    }

    @Test
    fun webtoonStripAtThreeTimesTabletWidthFitsTheResampler() {
        val source = bitmap(320, 9) { _, _ -> Color.RED }
        val result = PageResampler.resizeStrip(
            source, 2880 * 3, 88, DownsampleFilter.MITCHELL, rotation = 0, top = 0.0, bottom = 9.0,
        )
        try {
            assertEquals(8192, result.width)
            assertEquals(83, result.height)
            assertEquals(Color.RED, result.getPixel(result.width - 1, result.height - 1))
            assertTrue(source.isRecycled)
        } finally {
            result.recycle()
        }
    }

    private fun bitmap(width: Int, height: Int, pixel: (x: Int, y: Int) -> Int): Bitmap =
        Bitmap.createBitmap(
            IntArray(width * height) { pixel(it % width, it / width) }, width, height, Bitmap.Config.ARGB_8888,
        )
}

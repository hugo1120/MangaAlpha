package io.github.xjogger.fakekomga115.reader.data

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PageImageRegionTest {
    @Test
    fun asymmetricWhiteMarginIsCroppedAfterSplittingTheRawCenter() {
        fun crop(half: PageHalf, expectedSplit: Rect) = cropSplitRegion(half.region(1000, 420)) { region, sample ->
            assertEquals(expectedSplit, region)
            assertEquals(1, sample)
            val pixels = IntArray(region.width() * region.height()) {
                val x = region.left + it % region.width()
                when {
                    x < 200 -> Color.WHITE
                    x < 500 -> Color.RED
                    else -> Color.BLUE
                }
            }
            Bitmap.createBitmap(pixels, region.width(), region.height(), Bitmap.Config.ARGB_8888)
        }

        assertEquals(Rect(200, 0, 500, 420), crop(PageHalf.LEFT, Rect(0, 0, 500, 420)))
        assertEquals(Rect(500, 0, 1000, 420), crop(PageHalf.RIGHT, Rect(500, 0, 1000, 420)))
    }
}

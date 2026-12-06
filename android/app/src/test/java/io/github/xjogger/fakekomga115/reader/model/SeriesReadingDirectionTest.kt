package io.github.xjogger.fakekomga115.reader.model

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SeriesReadingDirectionTest {
    @Test
    fun manualSeriesModeWinsOverServerAndGlobalModes() {
        val config = ReaderConfigSnapshot(seriesMode = ReadingMode.VERTICAL, globalMode = ReadingMode.RIGHT_TO_LEFT)
        for (locked in listOf(false, true)) {
            val direction = direction("LEFT_TO_RIGHT", locked = locked, tagged = true)
            assertEquals(ReadingMode.VERTICAL, direction.resolve(config, inferredWebtoon = true))
            assertFalse(direction.detectWebtoon(config))
            assertEquals(ReadingMode.LEFT_TO_RIGHT, direction.resolve(config, false, includeSeries = false))
        }
    }

    @Test
    fun explicitServerDirectionWinsOverTagsAndGlobalSettingsWithoutALock() {
        val config = ReaderConfigSnapshot(seriesMode = ReadingMode.DEFAULT, globalMode = ReadingMode.CONTINUOUS_VERTICAL)
        for ((value, expected) in mapOf(
            "LEFT_TO_RIGHT" to ReadingMode.LEFT_TO_RIGHT, "RIGHT_TO_LEFT" to ReadingMode.RIGHT_TO_LEFT,
            "WEBTOON" to ReadingMode.WEBTOON, "VERTICAL" to ReadingMode.VERTICAL,
        )) {
            val direction = direction(value, tagged = true)
            assertEquals(expected, direction.resolve(config, inferredWebtoon = true))
            assertFalse(direction.detectWebtoon(config))
        }
    }

    @Test
    fun unlockedLeftToRightRequiresTheExplicitDirectionCapability() {
        val defaults = ReaderConfigSnapshot()
        val modern = direction("LEFT_TO_RIGHT", tagged = true, explicitDirectionSupported = true)
        assertEquals(ReadingMode.LEFT_TO_RIGHT, modern.resolve(defaults, inferredWebtoon = true))
        assertFalse(modern.detectWebtoon(defaults))

        val legacy = direction("LEFT_TO_RIGHT", explicitDirectionSupported = false)
        assertEquals(ReadingMode.RIGHT_TO_LEFT, legacy.resolve(defaults, inferredWebtoon = false))
        assertTrue(legacy.detectWebtoon(defaults))
        assertEquals(ReadingMode.WEBTOON, legacy.resolve(defaults, inferredWebtoon = true))
        assertEquals(
            ReadingMode.WEBTOON,
            direction("LEFT_TO_RIGHT", tagged = true, explicitDirectionSupported = false)
                .resolve(defaults, inferredWebtoon = false),
        )

        val locked = direction("LEFT_TO_RIGHT", locked = true, tagged = true, explicitDirectionSupported = false)
        assertEquals(ReadingMode.LEFT_TO_RIGHT, locked.resolve(defaults, inferredWebtoon = true))
        assertFalse(locked.detectWebtoon(defaults))
    }

    @Test
    fun unsetMetadataUsesGlobalModeThenTagsAndImageDetection() {
        val unknown = direction("")
        val tagged = direction("", tagged = true)
        val global = ReaderConfigSnapshot(globalMode = ReadingMode.LEFT_TO_RIGHT)
        val defaults = ReaderConfigSnapshot()
        assertEquals(ReadingMode.LEFT_TO_RIGHT, tagged.resolve(global, inferredWebtoon = true))
        assertFalse(unknown.detectWebtoon(global))
        assertFalse(tagged.detectWebtoon(defaults))
        assertTrue(unknown.detectWebtoon(defaults))
        assertEquals(ReadingMode.WEBTOON, tagged.resolve(defaults, inferredWebtoon = false))
        assertEquals(ReadingMode.WEBTOON, unknown.resolve(defaults, inferredWebtoon = true))
        assertEquals(ReadingMode.RIGHT_TO_LEFT, unknown.resolve(defaults, inferredWebtoon = false))
    }

    @Test
    fun bookReadingDirectionHintSitsBetweenSeriesDirectionAndGlobalDefault() {
        val unsetSeries = direction("", tagged = true)
        val globalLtr = ReaderConfigSnapshot(globalMode = ReadingMode.LEFT_TO_RIGHT)
        val globalRtl = ReaderConfigSnapshot(globalMode = ReadingMode.RIGHT_TO_LEFT)
        val manualSeriesVertical = ReaderConfigSnapshot(
            seriesMode = ReadingMode.VERTICAL,
            globalMode = ReadingMode.LEFT_TO_RIGHT,
        )

        // Book hint beats global default and webtoon tags/detection.
        assertEquals(
            ReadingMode.RIGHT_TO_LEFT,
            unsetSeries.resolve(globalLtr, inferredWebtoon = true, bookHint = ReadingMode.RIGHT_TO_LEFT),
        )
        assertEquals(
            ReadingMode.LEFT_TO_RIGHT,
            unsetSeries.resolve(globalRtl, inferredWebtoon = true, bookHint = ReadingMode.LEFT_TO_RIGHT),
        )
        assertFalse(direction("").detectWebtoon(ReaderConfigSnapshot(), bookHint = ReadingMode.LEFT_TO_RIGHT))
        assertFalse(direction("").detectWebtoon(ReaderConfigSnapshot(), bookHint = ReadingMode.RIGHT_TO_LEFT))

        // Manual per-series override still wins over book hint, while fallbackMode reflects book hint.
        assertEquals(
            ReadingMode.VERTICAL,
            unsetSeries.resolve(manualSeriesVertical, inferredWebtoon = true, bookHint = ReadingMode.RIGHT_TO_LEFT),
        )
        assertEquals(
            ReadingMode.RIGHT_TO_LEFT,
            unsetSeries.resolve(
                manualSeriesVertical,
                inferredWebtoon = true,
                includeSeries = false,
                bookHint = ReadingMode.RIGHT_TO_LEFT,
            ),
        )

        // Locked series metadata direction wins over book hint.
        val lockedSeriesRtl = direction("RIGHT_TO_LEFT", locked = true)
        assertEquals(
            ReadingMode.RIGHT_TO_LEFT,
            lockedSeriesRtl.resolve(globalLtr, inferredWebtoon = false, bookHint = ReadingMode.LEFT_TO_RIGHT),
        )
        val lockedSeriesLtr = direction("LEFT_TO_RIGHT", locked = true)
        assertEquals(
            ReadingMode.LEFT_TO_RIGHT,
            lockedSeriesLtr.resolve(globalRtl, inferredWebtoon = false, bookHint = ReadingMode.RIGHT_TO_LEFT),
        )

        // Explicit WEBTOON / VERTICAL series directions still win over book hint even when unlocked.
        val unlockedWebtoon = direction("WEBTOON", locked = false)
        assertEquals(
            ReadingMode.WEBTOON,
            unlockedWebtoon.resolve(globalLtr, inferredWebtoon = false, bookHint = ReadingMode.LEFT_TO_RIGHT),
        )
        val unlockedVertical = direction("VERTICAL", locked = false)
        assertEquals(
            ReadingMode.VERTICAL,
            unlockedVertical.resolve(globalRtl, inferredWebtoon = false, bookHint = ReadingMode.RIGHT_TO_LEFT),
        )

        // Unlocked LEFT_TO_RIGHT / RIGHT_TO_LEFT series directions yield to per-volume bookHint
        // (matching Web KomgaHostBridge when Vol.1 OPF backfill sets an unlocked series direction).
        val unlockedSeriesRtl = direction("RIGHT_TO_LEFT", locked = false, explicitDirectionSupported = true)
        assertEquals(
            ReadingMode.LEFT_TO_RIGHT,
            unlockedSeriesRtl.resolve(globalRtl, inferredWebtoon = false, bookHint = ReadingMode.LEFT_TO_RIGHT),
        )
        assertEquals(
            ReadingMode.RIGHT_TO_LEFT,
            unlockedSeriesRtl.resolve(globalLtr, inferredWebtoon = false, bookHint = null),
        )
        val unlockedSeriesLtr = direction("LEFT_TO_RIGHT", locked = false, explicitDirectionSupported = true)
        assertEquals(
            ReadingMode.RIGHT_TO_LEFT,
            unlockedSeriesLtr.resolve(globalLtr, inferredWebtoon = false, bookHint = ReadingMode.RIGHT_TO_LEFT),
        )
        assertEquals(
            ReadingMode.LEFT_TO_RIGHT,
            unlockedSeriesLtr.resolve(globalRtl, inferredWebtoon = false, bookHint = null),
        )
        // Manual per-series override beats everything, while includeSeries=false falls back to locked > bookHint > unlocked.
        assertEquals(
            ReadingMode.VERTICAL,
            lockedSeriesRtl.resolve(manualSeriesVertical, inferredWebtoon = false, bookHint = ReadingMode.LEFT_TO_RIGHT),
        )
        assertEquals(
            ReadingMode.RIGHT_TO_LEFT,
            lockedSeriesRtl.resolve(
                manualSeriesVertical,
                inferredWebtoon = false,
                includeSeries = false,
                bookHint = ReadingMode.LEFT_TO_RIGHT,
            ),
        )
        assertEquals(
            ReadingMode.LEFT_TO_RIGHT,
            unlockedSeriesRtl.resolve(
                manualSeriesVertical,
                inferredWebtoon = false,
                includeSeries = false,
                bookHint = ReadingMode.LEFT_TO_RIGHT,
            ),
        )

        // Clearing book hint on next non-EPUB volume cleanly falls back to global default without side effects.
        assertEquals(
            ReadingMode.LEFT_TO_RIGHT,
            unsetSeries.resolve(globalLtr, inferredWebtoon = false, bookHint = null),
        )
    }

    private fun direction(
        value: String, locked: Boolean = false, tagged: Boolean = false, explicitDirectionSupported: Boolean = true,
    ): SeriesReadingDirection {
        val metadata = JSONObject().put("readingDirection", value).put("readingDirectionLock", locked)
        if (tagged) metadata.put("tags", JSONArray().put("条漫"))
        return SeriesReadingDirection.fromMetadata(metadata, explicitDirectionSupported)
    }
}

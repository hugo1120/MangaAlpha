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

    private fun direction(
        value: String, locked: Boolean = false, tagged: Boolean = false, explicitDirectionSupported: Boolean = true,
    ): SeriesReadingDirection {
        val metadata = JSONObject().put("readingDirection", value).put("readingDirectionLock", locked)
        if (tagged) metadata.put("tags", JSONArray().put("条漫"))
        return SeriesReadingDirection.fromMetadata(metadata, explicitDirectionSupported)
    }
}

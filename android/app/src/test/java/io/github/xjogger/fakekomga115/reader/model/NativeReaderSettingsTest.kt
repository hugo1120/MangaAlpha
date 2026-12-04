package io.github.xjogger.fakekomga115.reader.model

import android.os.Looper
import android.webkit.CookieManager
import io.github.xjogger.fakekomga115.reader.data.ReaderApi
import io.github.xjogger.fakekomga115.reader.ui.WaterRippleMode
import io.github.xjogger.fakekomga115.reader.viewer.DownsampleFilter
import io.github.xjogger.fakekomga115.shell.ReaderPreferences
import io.github.xjogger.fakekomga115.shell.ServerOrigin
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NativeReaderSettingsTest {
    private lateinit var api: ReaderApi
    private val settings = JSONObject()
    private val patches = mutableListOf<JSONObject>()
    @Volatile private var rejectEink = false

    @Before
    fun createApi() {
        seed("android.reader.global", """{"background":"GRAY","cropBorders":false,"mode":"LTR","flashEveryPages":2}""")
        seed("android.reader.series.series", """{"cropBordersPager":true}""")
        val client = OkHttpClient.Builder().addInterceptor { serve(it.request()) }.build()
        val origin = ServerOrigin.parse("https://manga.example.com")
        CookieManager.getInstance().setCookie(origin.url, "fk115_session=fixture-${UUID.randomUUID()}")
        api = ReaderApi(ReaderPreferences.Session(origin, false), foregroundClient = client)
        runBlocking { api.identify() }
    }

    @Test
    fun systemScalingDefaultsByModeAndExplicitFilterChoicesRoundTrip() {
        val regular = load(false)
        val eink = load(true)
        assertEquals(DownsampleFilter.MITCHELL, regular.snapshot().downsampleFilter)
        assertEquals(DownsampleFilter.OFF, eink.snapshot().downsampleFilter)

        regular.update("downsampleFilter", DownsampleFilter.OFF.name)
        eink.update("downsampleFilter", DownsampleFilter.MITCHELL.name)
        eink.update("downsampleFilter", DownsampleFilter.LANCZOS3.name, perSeries = true)
        awaitPatches(3)
        assertEquals(DownsampleFilter.OFF, load(false).snapshot().downsampleFilter)
        val savedEink = load(true)
        assertEquals(DownsampleFilter.MITCHELL, savedEink.snapshot(false).downsampleFilter)
        assertEquals(DownsampleFilter.LANCZOS3, savedEink.snapshot().downsampleFilter)
    }

    @Test
    fun waterRippleDefaultsToStandardOnlyOnSupportedDevicesInBothModes() {
        for (einkMode in listOf(false, true)) {
            assertEquals(WaterRippleMode.OFF, load(einkMode, waterRippleSupported = false).snapshot().waterRippleMode)
            assertEquals(WaterRippleMode.STANDARD, load(einkMode, waterRippleSupported = true).snapshot().waterRippleMode)
        }
    }

    @Test
    fun waterRippleWritesGoToEachModesGlobalSettingsEvenFromSeriesScope() {
        val regular = load(false, waterRippleSupported = true)
        val eink = load(true, waterRippleSupported = true)

        regular.update("waterRippleMode", WaterRippleMode.OFF, perSeries = true)
        awaitPatches(1)
        assertEquals(setOf(ReaderApi.globalKey(false)), patchKeys())

        eink.updateMany(
            mapOf("waterRippleMode" to WaterRippleMode.FAST, "downsampleFilter" to DownsampleFilter.LANCZOS3),
            perSeries = true,
        )
        awaitPatches(3)
        val seriesKey = ReaderApi.seriesKey("series", true)
        assertEquals(setOf(ReaderApi.globalKey(false), ReaderApi.globalKey(true), seriesKey), patchKeys())
        val savedSeries = JSONObject(settings.getJSONObject(seriesKey).getString("value"))
        assertFalse(savedSeries.has("waterRippleMode"))
        assertEquals(DownsampleFilter.LANCZOS3.name, savedSeries.getString("downsampleFilter"))
        assertEquals(WaterRippleMode.OFF, load(false, waterRippleSupported = true).snapshot(false).waterRippleMode)
        assertEquals(WaterRippleMode.FAST, load(true, waterRippleSupported = true).snapshot(false).waterRippleMode)
    }

    @Test
    fun legacySeriesWaterRippleIsIgnoredInBothScopes() {
        for (einkMode in listOf(false, true)) {
            seed(ReaderApi.seriesKey("series", einkMode), """{"waterRippleMode":"OFF"}""")
            seed(ReaderApi.globalKey(einkMode), """{"waterRippleMode":"unknown"}""")
            val preferences = load(einkMode, waterRippleSupported = true)

            assertEquals(WaterRippleMode.STANDARD, preferences.snapshot(true).waterRippleMode)
            assertEquals(WaterRippleMode.STANDARD, preferences.snapshot(false).waterRippleMode)
            assertFalse(preferences.hasOverride("waterRippleMode"))
            assertFalse(preferences.hasAnySeriesOverride())

            seed(ReaderApi.globalKey(einkMode), """{"waterRippleMode":"SLOW"}""")
            val saved = load(einkMode, waterRippleSupported = true)
            assertEquals(WaterRippleMode.SLOW, saved.snapshot(true).waterRippleMode)
            assertEquals(WaterRippleMode.SLOW, saved.snapshot(false).waterRippleMode)
        }
    }

    @Test
    fun defaultsAndOverridesAreIndependentAndWritesCoalesce() {
        val standard = load(false)
        assertEquals(ReaderBackground.GRAY, standard.snapshot().background)
        assertEquals(ReadingMode.LEFT_TO_RIGHT, standard.snapshot().globalMode)
        assertFalse(standard.snapshot(false).cropBordersPager)
        assertTrue(standard.snapshot().cropBordersPager)

        val eink = load(true)
        assertEquals(ReaderBackground.WHITE, eink.snapshot().background)
        assertEquals(ReadingMode.DEFAULT, eink.snapshot().globalMode)
        assertFalse(eink.snapshot().pageTransitions)
        assertEquals(5, eink.snapshot().flashEveryPages)
        assertFalse(eink.hasAnySeriesOverride())
        assertTrue(eink.snapshot().cropBordersPager)

        for (value in 1..10) eink.update("flashEveryPages", value)
        eink.update("cropBordersPager", false)
        eink.updateMany(mapOf("flashEveryPages" to 3, "cropBordersPager" to true), perSeries = true)
        assertEquals(3, eink.snapshot().flashEveryPages)
        assertEquals(10, eink.snapshot(false).flashEveryPages)
        awaitPatches(2)
        assertEquals(setOf("android.reader.eink.global", "android.reader.eink.series.series"), patchKeys())
        assertEquals(10, load(true).snapshot(false).flashEveryPages)
        assertEquals(3, load(true).snapshot().flashEveryPages)

        eink.clearSeriesOverride("cropBordersPager")
        assertFalse(eink.snapshot().cropBordersPager)
        assertFalse(eink.hasOverride("cropBordersPager"))
        awaitPatches(3)
        assertFalse(load(true).hasOverride("cropBordersPager"))

        eink.clearAllSeriesOverrides()
        awaitPatches(4)
        assertFalse(load(true).hasAnySeriesOverride())
        assertEquals(10, load(true).snapshot().flashEveryPages)
        assertEquals(2, load(false).snapshot().flashEveryPages)
        assertTrue(load(false).snapshot().cropBordersPager)

        standard.update("flashEveryPages", 8)
        awaitPatches(5)
        assertEquals(8, load(false).snapshot().flashEveryPages)
        assertEquals(10, load(true).snapshot().flashEveryPages)
    }

    @Test
    fun rejectedEinkPatchesKeepSessionEditsWithoutTouchingStandardSettings() {
        rejectEink = true
        val eink = load(true)
        val warnings = mutableListOf<Boolean>()
        eink.update("flashEveryPages", 7, onError = warnings::add)
        eink.update("cropBordersPager", false, perSeries = true, onError = warnings::add)
        awaitPatches(2)

        assertEquals(listOf(true), warnings)
        assertEquals(setOf("android.reader.eink.global", "android.reader.eink.series.series"), patchKeys())
        assertEquals(7, load(true).snapshot().flashEveryPages)
        assertFalse(load(true).snapshot().cropBordersPager)
        assertEquals(2, load(false).snapshot().flashEveryPages)
        assertTrue(load(false).snapshot().cropBordersPager)
    }

    @Test
    fun seriesDirectionOverrideTakesEffectImmediatelyOverServerMetadata() {
        val preferences = load(false)
        val direction = SeriesReadingDirection.fromMetadata(JSONObject().put("readingDirection", "RIGHT_TO_LEFT"), true)
        assertEquals(ReadingMode.DEFAULT, preferences.snapshot(perSeriesView = true).mode)
        assertEquals(ReadingMode.RIGHT_TO_LEFT, direction.resolve(preferences.snapshot(), inferredWebtoon = false))

        preferences.update("mode", ReadingMode.LEFT_TO_RIGHT.name, perSeries = true)
        assertEquals(ReadingMode.LEFT_TO_RIGHT, direction.resolve(preferences.snapshot(), inferredWebtoon = false))
        assertEquals(ReadingMode.RIGHT_TO_LEFT, direction.resolve(preferences.snapshot(), false, includeSeries = false))
        awaitPatches(1)
        assertEquals(setOf("android.reader.series.series"), patchKeys())
        assertEquals(ReadingMode.LEFT_TO_RIGHT, load(false).snapshot().seriesMode)
    }

    @Test
    fun tapLayoutsCombineHorizontalInversionWithRtlOnlyForNonDefaultPresets() {
        val menu = TapAction.MENU
        val next = TapAction.NEXT
        val previous = TapAction.PREVIOUS
        val sideLeft = TapAction.LEFT
        val sideRight = TapAction.RIGHT
        val layouts = mapOf(
            TapLayout.KINDLISH to listOf(listOf(menu, menu, menu), listOf(previous, next, next), listOf(previous, next, next)),
            TapLayout.L_SHAPED to listOf(listOf(previous, previous, previous), listOf(previous, menu, next), listOf(next, next, next)),
            TapLayout.DEFAULT to List(3) { listOf(sideLeft, menu, sideRight) },
            TapLayout.EDGE to listOf(listOf(next, menu, next), listOf(next, menu, next), listOf(next, previous, next)),
        )
        val coordinates = listOf(.16f, .5f, .84f)
        for ((layout, rows) in layouts) {
            for (rtl in listOf(false, true)) {
                for (invert in listOf(TapInvert.NONE, TapInvert.HORIZONTAL)) {
                    val mirrored = (invert == TapInvert.HORIZONTAL) xor (rtl && layout != TapLayout.DEFAULT)
                    val expected = rows.flatMap { if (mirrored) it.asReversed() else it }
                    val actual = coordinates.flatMap { y -> coordinates.map { x -> layout.action(x, y, invert, rtl) } }
                    assertEquals("$layout, rtl=$rtl, invert=$invert", expected, actual)
                }
            }
        }
        for (rtl in listOf(false, true)) {
            assertEquals(TapAction.MENU, TapLayout.EDGE.action(.665f, .2f, TapInvert.NONE, rtl))
            assertEquals(TapAction.PREVIOUS, TapLayout.EDGE.action(.665f, .8f, TapInvert.NONE, rtl))
        }
        assertEquals(TapAction.PREVIOUS, TapLayout.KINDLISH.action(.2f, .15f, TapInvert.BOTH, rtl = true))
    }

    private fun load(einkMode: Boolean, waterRippleSupported: Boolean = false) =
        NativeReaderSettings(api, "series", einkMode, waterRippleSupported).also { runBlocking { it.load() } }

    private fun seed(key: String, value: String) {
        settings.put(key, JSONObject().put("value", value))
    }

    private fun serve(request: Request): Response = synchronized(this) {
        val response = when {
            request.url.encodedPath == "/api/v1/users/me" -> 200 to """{"id":"reader"}"""
            request.url.encodedPath.endsWith("/list") -> 200 to settings.toString()
            request.method == "PATCH" -> {
                val patch = JSONObject(Buffer().apply { requireNotNull(request.body).writeTo(this) }.readUtf8())
                val key = patch.keys().next()
                patches.add(patch)
                if (rejectEink && key.startsWith("android.reader.eink.")) {
                    400 to """{"error":"unsupported"}"""
                } else {
                    val value = JSONObject(settings.optJSONObject(key)?.getString("value") ?: "{}")
                    val changes = patch.getJSONObject(key).getJSONObject("changes")
                    for (field in changes.keys()) {
                        if (changes.isNull(field)) value.remove(field) else value.put(field, changes.get(field))
                    }
                    seed(key, value.toString())
                    204 to ""
                }
            }
            else -> 404 to ""
        }
        Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
            .code(response.first).message("Fixture").body(response.second.toResponseBody()).build()
    }

    private fun patchKeys(): Set<String> = synchronized(this) {
        patches.flatMap { it.keys().asSequence().toList() }.toSet()
    }

    private fun awaitPatches(expected: Int) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        val looper = shadowOf(Looper.getMainLooper())
        while (System.nanoTime() < deadline) {
            looper.idleFor(25, TimeUnit.MILLISECONDS)
            if (synchronized(this) { patches.size >= expected } && !ReaderWrites.settings.isLocked) break
            Thread.sleep(10)
        }
        assertEquals(expected, synchronized(this) { patches.size })
        assertFalse(ReaderWrites.settings.isLocked)
    }
}

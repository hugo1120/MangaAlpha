package io.github.xjogger.fakekomga115.reader.ui

import android.view.View
import androidx.compose.ui.graphics.Color
import io.github.xjogger.fakekomga115.reader.ui.EinkRefreshHelper.Probe
import io.github.xjogger.fakekomga115.reader.ui.EinkRefreshHelper.Strategy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class EinkRefreshHelperTest {
    class FakeEpdView : View(RuntimeEnvironment.getApplication()) {
        var refreshes = 0
        fun fullRefresh(): Boolean {
            refreshes++
            return true
        }
    }

    @Test
    fun cachesSuccessfulReflectionAndInvokesWithEachCurrentView() {
        var resolutions = 0
        val helper = EinkRefreshHelper(listOf(
            Probe(Strategy.HARDWARE_ONYX) { throw NoClassDefFoundError("simulated missing firmware") },
            Probe(Strategy.HARDWARE_VIEW_METHOD) {
                resolutions++
                val method = FakeEpdView::class.java.getMethod("fullRefresh")
                val refresh: (View) -> Boolean = { view -> method.invoke(view) == true }
                refresh
            },
            Probe(Strategy.HARDWARE_EINK_MANAGER) { error("unused") },
        ))
        val first = FakeEpdView()
        val second = FakeEpdView()
        assertEquals(Strategy.HARDWARE_VIEW_METHOD, helper.refresh(first))
        assertEquals(Strategy.HARDWARE_VIEW_METHOD, helper.refresh(second))
        assertEquals(1, resolutions)
        assertEquals(1, first.refreshes)
        assertEquals(1, second.refreshes)
    }

    @Test
    fun cachesSoftwareFallbackAfterMissingOrFailingMethods() {
        var resolutions = 0
        val helper = EinkRefreshHelper(listOf(
            Probe(Strategy.HARDWARE_ONYX) {
                resolutions++
                throw NoSuchMethodException("simulated missing method")
            },
            Probe(Strategy.HARDWARE_VIEW_METHOD) { { _ -> false } },
            Probe(Strategy.HARDWARE_EINK_MANAGER) { { _ -> throw LinkageError("simulated invocation failure") } },
        ))
        val view = FakeEpdView()
        repeat(2) { assertEquals(Strategy.SOFTWARE_DOUBLE_FLASH, helper.refresh(view)) }
        assertEquals(1, resolutions)
        assertEquals(Strategy.SOFTWARE_DOUBLE_FLASH, EinkRefreshHelper().refresh(view))
    }

    @Test
    fun fallsBackIfACachedVendorMethodStopsWorking() {
        var calls = 0
        val helper = EinkRefreshHelper(listOf(Probe(Strategy.HARDWARE_ONYX) {
            { _ -> if (++calls == 1) true else throw SecurityException() }
        }))
        val view = FakeEpdView()
        assertEquals(Strategy.HARDWARE_ONYX, helper.refresh(view))
        assertEquals(Strategy.SOFTWARE_DOUBLE_FLASH, helper.refresh(view))
        assertEquals(Strategy.SOFTWARE_DOUBLE_FLASH, helper.refresh(view))
        assertEquals(2, calls)
    }

    @Test
    fun softwareFlashShowsWhiteThenBlackAndClearsAt250Millis() = runBlocking {
        var time = 0L
        val frames = mutableListOf<Pair<Long, Color?>>()
        val helper = EinkRefreshHelper(emptyList()) { time += it }
        helper.doubleFlash { frames += time to it }
        assertEquals(listOf(0L to Color.White, 125L to Color.Black, 250L to null), frames)
    }

    @Test
    fun cancellationClearsFlashImmediately() = runBlocking {
        val frames = mutableListOf<Color?>()
        val helper = EinkRefreshHelper(emptyList()) { throw CancellationException() }
        try {
            helper.doubleFlash { frames += it }
            fail("expected cancellation")
        } catch (_: CancellationException) {
            assertEquals(listOf(Color.White, null), frames)
        }
    }
}

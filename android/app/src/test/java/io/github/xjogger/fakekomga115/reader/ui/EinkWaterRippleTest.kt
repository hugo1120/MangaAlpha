package io.github.xjogger.fakekomga115.reader.ui

import android.view.Surface
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EinkWaterRippleTest {
    @Test
    fun probeChainSkipsFailingAndMissingDriversAndCachesFirstWorkingDriver() {
        var firstAttempts = 0
        var secondAttempts = 0
        var thirdAttempts = 0
        val dispatched = mutableListOf<String>()

        val ripple = EinkWaterRipple(
            listOf(
                EinkWaterRipple.Probe(EinkWaterRipple.Strategy.SMARTOS_EPDC) {
                    firstAttempts++
                    throw NoClassDefFoundError("simulated missing vendor class")
                },
                SmartOsWaterRipple.probe(
                    manufacturer = "iReader",
                    brand = "iReader",
                    readVersion = {
                        secondAttempts++
                        "4.3.0"
                    },
                    findCommand = { { dispatched += it } },
                ),
                EinkWaterRipple.Probe(EinkWaterRipple.Strategy.SMARTOS_EPDC) {
                    thirdAttempts++
                    error("should never be probed after a driver is resolved")
                },
            ),
        )

        assertTrue(ripple.isSupported)
        assertEquals(EinkWaterRipple.Strategy.SMARTOS_EPDC, ripple.strategy)
        assertTrue(ripple.prepare(forward = true, rightToLeft = false, rotation = Surface.ROTATION_0, mode = WaterRippleMode.SLOW))
        assertTrue(ripple.prepare(forward = false, rightToLeft = false, rotation = Surface.ROTATION_0, mode = WaterRippleMode.FAST))

        assertEquals(1, firstAttempts)
        assertEquals(1, secondAttempts)
        assertEquals(0, thirdAttempts)
        assertEquals(
            listOf(
                "next-effect-type 129",
                "epdc-force-next-post-mode 1000063",
                "next-effect-type 2",
                "epdc-force-next-post-mode 1000063",
            ),
            dispatched,
        )
    }

    @Test
    fun emptyOrUnmatchedProbeChainReportsUnsupported() {
        val ripple = EinkWaterRipple(
            listOf(
                SmartOsWaterRipple.probe(
                    manufacturer = "Hanvon",
                    brand = "Hanvon",
                    readVersion = { "1.0" },
                    findCommand = { {} },
                ),
            ),
        )

        assertFalse(ripple.isSupported)
        assertEquals(EinkWaterRipple.Strategy.NONE, ripple.strategy)
        assertFalse(ripple.prepare(forward = true, rightToLeft = false, rotation = Surface.ROTATION_0, mode = WaterRippleMode.STANDARD))
    }
}

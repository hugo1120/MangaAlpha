package io.github.xjogger.fakekomga115.reader.ui

import android.view.Surface
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class SmartOsWaterRippleTest {
    @Test
    fun deviceDetectionRequiresIReaderSmartOsFourAndTheEpdcCommand() {
        val sender: (String) -> Unit = {}
        fun detect(manufacturer: String, brand: String, version: String?, available: Boolean = true) =
            SmartOsWaterRipple.detect(manufacturer, brand, { version }, { sender.takeIf { available } })

        assertSame(sender, detect("IREADER", "other", "4.2.1"))
        assertSame(sender, detect("other", "iReAdEr", "5"))
        assertNull(detect("iReader", "other", "3.9"))
        assertNull(detect("iReader", "other", "SmartOS 4"))
        assertNull(detect("iReader", "other", null))
        assertNull(detect("iReader", "other", "4", available = false))
        assertNull(SmartOsWaterRipple.detect("Onyx", "Boox", { error("Unexpected property read") }, { sender }))
    }

    @Test
    fun commandCoversEveryRotationDirectionAndSpeed() {
        val directions = mapOf(
            Surface.ROTATION_0 to listOf(1, 2, 2, 1),
            Surface.ROTATION_90 to listOf(4, 3, 3, 4),
            Surface.ROTATION_180 to listOf(2, 1, 1, 2),
            Surface.ROTATION_270 to listOf(3, 4, 4, 3),
        )
        val speeds = mapOf(WaterRippleMode.SLOW to 128, WaterRippleMode.STANDARD to 64, WaterRippleMode.FAST to 0)
        for ((rotation, expected) in directions) {
            for (rtl in listOf(false, true)) {
                for (forward in listOf(true, false)) {
                    val direction = expected[(if (rtl) 2 else 0) + if (forward) 0 else 1]
                    for ((mode, flag) in speeds) {
                        assertEquals("next-effect-type ${direction + flag}", SmartOsWaterRipple.command(forward, rtl, rotation, mode))
                    }
                    assertNull(SmartOsWaterRipple.command(forward, rtl, rotation, WaterRippleMode.OFF))
                }
            }
        }
    }

    @Test
    fun readPropertyProcessReturnsFirstLineAndEnforcesTimeout() {
        assertEquals("4.2.1", SmartOsWaterRipple.readPropertyProcess("/bin/sh", "-c", "printf '4.2.1\\n'"))
        assertNull(SmartOsWaterRipple.readPropertyProcess("/bin/sh", "-c", "sleep 2", timeoutMs = 50L))
    }
}

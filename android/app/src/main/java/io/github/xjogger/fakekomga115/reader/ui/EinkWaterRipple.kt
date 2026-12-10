package io.github.xjogger.fakekomga115.reader.ui

internal enum class WaterRippleMode(val label: String, val commandFlag: Int) {
    OFF("关闭", -1), SLOW("慢", 128), STANDARD("标准", 64), FAST("快", 0),
}

internal interface WaterRippleDriver {
    val strategy: EinkWaterRipple.Strategy
    fun prepare(forward: Boolean, rightToLeft: Boolean, rotation: Int, mode: WaterRippleMode): Boolean
}

/**
 * Multi-vendor e-ink hardware water-ripple dispatcher mirroring [EinkRefreshHelper]'s probe chain.
 * New vendor drivers (e.g., Hanvon) can be registered by appending a [Probe] to [vendorProbes].
 */
internal open class EinkWaterRipple(
    private val probes: List<Probe> = vendorProbes(),
) {
    enum class Strategy { NONE, SMARTOS_EPDC }

    class Probe(val strategy: Strategy, val resolve: () -> WaterRippleDriver?)

    private val resolvedDriver: WaterRippleDriver? by lazy {
        probes.firstNotNullOfOrNull { probe -> attempt(probe.resolve) }
    }

    open val isSupported: Boolean
        get() = resolvedDriver != null

    open val strategy: Strategy
        get() = resolvedDriver?.strategy ?: Strategy.NONE

    open fun prepare(forward: Boolean, rightToLeft: Boolean, rotation: Int, mode: WaterRippleMode): Boolean {
        if (mode == WaterRippleMode.OFF) return false
        val driver = resolvedDriver ?: return false
        return attempt { driver.prepare(forward, rightToLeft, rotation, mode) } == true
    }

    companion object {
        val process: EinkWaterRipple by lazy { EinkWaterRipple() }

        private fun vendorProbes(): List<Probe> = listOf(
            SmartOsWaterRipple.probe(),
        )

        private inline fun <T> attempt(block: () -> T): T? = try {
            block()
        } catch (_: Throwable) {
            null
        }
    }
}

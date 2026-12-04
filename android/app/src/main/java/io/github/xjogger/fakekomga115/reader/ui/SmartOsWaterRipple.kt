// SPDX-License-Identifier: Apache-2.0
// SmartOS detection and command mapping adapted from Shihon (conezcc and contributors).
package io.github.xjogger.fakekomga115.reader.ui

import android.os.Build
import android.view.Surface
import java.lang.reflect.Modifier
import java.util.concurrent.TimeUnit

internal enum class WaterRippleMode(val label: String, val commandFlag: Int) {
    OFF("关闭", -1), SLOW("慢", 128), STANDARD("标准", 64), FAST("快", 0),
}

internal class SmartOsWaterRipple(private val postCommand: ((String) -> Unit)?) {
    val isSupported: Boolean get() = postCommand != null

    fun prepare(forward: Boolean, rightToLeft: Boolean, rotation: Int, mode: WaterRippleMode) {
        val command = command(forward, rightToLeft, rotation, mode) ?: return
        runCatching { postCommand?.invoke(command) }
    }

    companion object {
        val process: SmartOsWaterRipple by lazy {
            SmartOsWaterRipple(detect(Build.MANUFACTURER, Build.BRAND, ::smartOsVersion, ::findCommand))
        }

        internal fun detect(
            manufacturer: String,
            brand: String,
            readVersion: () -> String?,
            findCommand: () -> ((String) -> Unit)?,
        ): ((String) -> Unit)? {
            if (!manufacturer.equals("iReader", ignoreCase = true) && !brand.equals("iReader", ignoreCase = true)) {
                return null
            }
            val major = readVersion()?.trim()?.substringBefore('.')?.toIntOrNull() ?: return null
            return if (major >= 4) findCommand() else null
        }

        internal fun command(forward: Boolean, rightToLeft: Boolean, rotation: Int, mode: WaterRippleMode): String? {
            if (mode == WaterRippleMode.OFF) return null
            val systemForward = if (rightToLeft) !forward else forward
            val direction = when (rotation) {
                Surface.ROTATION_90 -> if (systemForward) 4 else 3
                Surface.ROTATION_180 -> if (systemForward) 2 else 1
                Surface.ROTATION_270 -> if (systemForward) 3 else 4
                else -> if (systemForward) 1 else 2
            }
            return "next-effect-type ${direction or mode.commandFlag}"
        }

        private fun findCommand(): ((String) -> Unit)? = runCatching {
            val method = Class.forName("android.eink.EPDCDevice").getMethod("nativePostCommand", String::class.java)
            if (!Modifier.isStatic(method.modifiers)) return null
            { command: String ->
                method.invoke(null, command)
                Unit
            }
        }.getOrNull()

        private fun smartOsVersion(): String? {
            val property = "ro.build.versionCode"
            val reflected = runCatching {
                Class.forName("android.os.SystemProperties")
                    .getMethod("get", String::class.java)
                    .invoke(null, property) as? String
            }.getOrNull()
            if (!reflected.isNullOrBlank()) return reflected
            return readPropertyProcess("/system/bin/getprop", property)
        }

        internal fun readPropertyProcess(vararg command: String, timeoutMs: Long = 200L): String? = runCatching {
            val process = ProcessBuilder(*command).redirectErrorStream(true).start()
            try {
                if (!process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) {
                    process.destroyForcibly()
                    return null
                }
                if (process.exitValue() != 0) return null
                process.inputStream.bufferedReader().use { it.readLine() }
            } finally {
                runCatching { process.inputStream.close() }
                runCatching { process.outputStream.close() }
                process.destroy()
            }
        }.getOrNull()
    }
}

package io.github.xjogger.fakekomga115

import android.content.res.Configuration
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.view.View
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

internal enum class ReadingMode(val label: String) {
    AUTO("自动"), RTL("从右向左"), LTR("从左向右"), VERTICAL("纵向分页"), WEBTOON("条漫");
}

internal enum class SpreadMode(val label: String) {
    AUTO("横屏或平板"), SINGLE("单页"), DOUBLE("双页");
}

internal enum class ReaderBackground(val label: String) {
    BLACK("黑色"), GRAY("灰色"), WHITE("白色"), THEME("跟随系统");

    fun color(config: Configuration): Int = when (this) {
        BLACK -> Color.BLACK
        GRAY -> 0xFF343434.toInt()
        WHITE -> Color.WHITE
        THEME -> if (config.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES) {
            Color.BLACK
        } else {
            Color.WHITE
        }
    }
}

internal enum class ReaderFilter(val label: String) {
    NONE("关闭"), WARM("暖色护眼"), GRAY("灰度"), INVERT("反色");

    fun apply(view: View) {
        if (this == NONE) {
            view.setLayerType(View.LAYER_TYPE_NONE, null)
            return
        }
        val matrix = ColorMatrix()
        when (this) {
            WARM -> matrix.setScale(1f, .89f, .72f, 1f)
            GRAY -> matrix.setSaturation(0f)
            INVERT -> matrix.set(floatArrayOf(
                -1f, 0f, 0f, 0f, 255f,
                0f, -1f, 0f, 0f, 255f,
                0f, 0f, -1f, 0f, 255f,
                0f, 0f, 0f, 1f, 0f,
            ))
            NONE -> Unit
        }
        view.setLayerType(View.LAYER_TYPE_HARDWARE, Paint().apply {
            colorFilter = ColorMatrixColorFilter(matrix)
        })
    }
}

/** Shared writes outlive a reader window and execute in order across activity transitions. */
internal object ReaderWrites {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val progress = Mutex()
    val settings = Mutex()
}

internal class NativeReaderSettings(private val api: ReaderApi, seriesId: String) {
    private val seriesKey = ReaderApi.seriesKey(seriesId)
    private val account = api.session.key + "|" + requireNotNull(api.userId)
    private var global = JSONObject()
    private var series = JSONObject()

    suspend fun load() {
        val all = try {
            api.settings()
        } catch (error: ReaderHttpError) {
            if (error.status == 400) JSONObject() else throw error
        }
        global = unpack(all, ReaderApi.GLOBAL)
        series = unpack(all, seriesKey)
        applyRemembered(ReaderApi.GLOBAL, global)
        applyRemembered(seriesKey, series)
    }

    private fun unpack(all: JSONObject, key: String): JSONObject {
        val value = all.optJSONObject(key)?.opt("value")
        return when (value) {
            is JSONObject -> value
            is String -> runCatching { JSONObject(value) }.getOrDefault(JSONObject())
            else -> JSONObject()
        }
    }

    private fun applyRemembered(key: String, target: JSONObject) {
        memory[account to key]?.let { changes ->
            changes.keys().forEach { apply(target, it, changes.get(it)) }
        }
    }

    private fun apply(target: JSONObject, field: String, value: Any) {
        if (value == JSONObject.NULL) target.remove(field) else target.put(field, value)
    }

    fun update(field: String, value: Any, perSeries: Boolean, onError: () -> Unit = {}) {
        val key = if (perSeries) seriesKey else ReaderApi.GLOBAL
        apply(if (perSeries) series else global, field, value)
        val cacheKey = account to key
        val pending = memory.getOrPut(cacheKey) { JSONObject() }
        pending.put(field, value)
        while (memory.size > 64) memory.remove(memory.keys.first())

        ReaderWrites.scope.launch {
            ReaderWrites.settings.withLock {
                try {
                    api.changeSettings(key, JSONObject().put(field, value))
                    if (pending.opt(field) == value) pending.remove(field)
                    if (field == "useWebReader") ReaderPreferences.noteWebReader(api.session, value == true, false)
                } catch (error: ReaderHttpError) {
                    if (error.status == 400) {
                        if (field == "useWebReader") ReaderPreferences.noteWebReader(api.session, value == true, true)
                    } else {
                        onError()
                    }
                } catch (_: java.io.IOException) {
                    onError()
                }
            }
        }
    }

    private fun value(key: String, globalOnly: Boolean = false): Any? =
        (if (globalOnly || series.isNull(key)) null else series.opt(key)) ?: global.opt(key)

    fun boolean(key: String, default: Boolean, globalOnly: Boolean = false) =
        value(key, globalOnly) as? Boolean ?: default

    fun number(key: String, default: Int, globalOnly: Boolean = false) =
        (value(key, globalOnly) as? Number)?.toInt() ?: default

    inline fun <reified T : Enum<T>> choice(key: String, default: T, globalOnly: Boolean = false): T =
        enumValues<T>().find { it.name == string(key, globalOnly) } ?: default

    fun string(key: String, globalOnly: Boolean) = value(key, globalOnly) as? String

    fun hasOverride(key: String) = !series.isNull(key)

    fun webDefault(): Boolean = boolean("useWebReader", ReaderPreferences.useWebReader(api.session), true)

    companion object {
        private val memory = LinkedHashMap<Pair<String, String>, JSONObject>(16, .75f, true)
    }
}

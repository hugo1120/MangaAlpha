// SPDX-License-Identifier: Apache-2.0
// Tap regions adapted from Mihon v0.21.3 (Mihon contributors).
package io.github.xjogger.fakekomga115.reader.model

import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.RectF

internal enum class ReadingMode(val label: String) {
    DEFAULT("默认"), LEFT_TO_RIGHT("从左向右"), RIGHT_TO_LEFT("从右向左"),
    VERTICAL("纵向分页"), WEBTOON("无缝条漫"), CONTINUOUS_VERTICAL("连续纵向");

    val isHorizontalPaged: Boolean get() = this == LEFT_TO_RIGHT || this == RIGHT_TO_LEFT

    val isWebtoonType: Boolean get() = this == WEBTOON || this == CONTINUOUS_VERTICAL

    companion object {
        fun fromStored(raw: String?): ReadingMode = when (raw) {
            "AUTO" -> DEFAULT
            "LTR" -> LEFT_TO_RIGHT
            "RTL" -> RIGHT_TO_LEFT
            else -> entries.find { it.name == raw } ?: DEFAULT
        }
    }
}

internal enum class ReaderOrientation(val label: String, val activityFlag: Int) {
    DEFAULT("默认", ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED),
    FREE("自由旋转", ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED),
    PORTRAIT("竖屏", ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT),
    LANDSCAPE("横屏", ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE),
    LOCKED_PORTRAIT("锁定竖屏", ActivityInfo.SCREEN_ORIENTATION_PORTRAIT),
    LOCKED_LANDSCAPE("锁定横屏", ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE),
    REVERSE_PORTRAIT("反向竖屏", ActivityInfo.SCREEN_ORIENTATION_REVERSE_PORTRAIT),
}

internal enum class ScaleType(val label: String) {
    FIT_SCREEN("适应屏幕"), STRETCH("拉伸填满"), FIT_WIDTH("适应宽度"),
    FIT_HEIGHT("适应高度"), ORIGINAL_SIZE("原始大小"), SMART_FIT("智能适应"),
}

internal enum class ZoomStart(val label: String) {
    AUTOMATIC("自动"), LEFT("靠左"), RIGHT("靠右"), CENTER("居中"),
}

internal enum class SpreadCombineMode(val label: String) {
    NONE("关闭"), AUTO("横屏/平板自动"), ALWAYS("始终合并");

    companion object {
        fun fromStored(raw: String?): SpreadCombineMode = when (raw) {
            "SINGLE" -> NONE
            "DOUBLE" -> ALWAYS
            else -> entries.find { it.name == raw } ?: AUTO
        }
    }
}

internal enum class ReaderBackground(val label: String) {
    BLACK("纯黑"), GRAY("深灰"), WHITE("纯白"), AUTO("自动边缘色");

    fun fallbackColor(config: Configuration): Int = when (this) {
        BLACK -> Color.BLACK
        GRAY -> 0xFF343434.toInt()
        WHITE -> Color.WHITE
        AUTO -> if (config.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES) {
            Color.BLACK
        } else {
            Color.WHITE
        }
    }

    companion object {
        fun fromStored(raw: String?): ReaderBackground = when (raw) {
            "THEME" -> AUTO
            else -> entries.find { it.name == raw } ?: BLACK
        }
    }
}

internal enum class TapAction { MENU, PREVIOUS, NEXT, LEFT, RIGHT }

internal enum class TapInvert(val label: String) {
    NONE("无"), HORIZONTAL("水平翻转"), VERTICAL("垂直翻转"), BOTH("双向翻转"),
}

private const val EDGE_RIGHT = .67f
private const val EDGE_LEFT = 1f - EDGE_RIGHT

internal enum class TapLayout(val label: String, private val regions: List<Pair<RectF, TapAction>>) {
    DEFAULT("默认左右", listOf(
        RectF(0f, 0f, .33f, 1f) to TapAction.LEFT,
        RectF(.66f, 0f, 1f, 1f) to TapAction.RIGHT,
    )),
    KINDLISH("Kindle 式", listOf(
        RectF(.33f, .33f, 1f, 1f) to TapAction.NEXT,
        RectF(0f, .33f, .33f, 1f) to TapAction.PREVIOUS,
    )),
    L_SHAPED("L 形", listOf(
        RectF(0f, .33f, .33f, .66f) to TapAction.PREVIOUS,
        RectF(0f, 0f, 1f, .33f) to TapAction.PREVIOUS,
        RectF(.66f, .33f, 1f, .66f) to TapAction.NEXT,
        RectF(0f, .66f, 1f, 1f) to TapAction.NEXT,
    )),
    EDGE("边缘", listOf(
        RectF(0f, 0f, EDGE_LEFT, 1f) to TapAction.NEXT,
        RectF(EDGE_LEFT, .66f, EDGE_RIGHT, 1f) to TapAction.PREVIOUS,
        RectF(EDGE_RIGHT, 0f, 1f, 1f) to TapAction.NEXT,
    )),
    DISABLED("关闭点击翻页", emptyList());

    fun action(x: Float, y: Float, invert: TapInvert, rtl: Boolean = false): TapAction =
        normalizedRegions(invert, rtl).firstOrNull { (rect, _) ->
            rect.contains(x.coerceIn(0f, .99999994f), y.coerceIn(0f, .99999994f))
        }?.second ?: TapAction.MENU

    fun normalizedRegions(invert: TapInvert, rtl: Boolean = false): List<Pair<RectF, TapAction>> {
        val horizontal = (invert == TapInvert.HORIZONTAL || invert == TapInvert.BOTH) xor (this != DEFAULT && rtl)
        val vertical = invert == TapInvert.VERTICAL || invert == TapInvert.BOTH
        return regions.map { (rect, action) ->
            RectF(
                if (horizontal) 1f - rect.right else rect.left,
                if (vertical) 1f - rect.bottom else rect.top,
                if (horizontal) 1f - rect.left else rect.right,
                if (vertical) 1f - rect.top else rect.bottom,
            ) to action
        }
    }

    companion object {
        fun fromStored(raw: String?, fallback: TapLayout = DEFAULT): TapLayout = when (raw) {
            "RIGHT_AND_LEFT" -> DEFAULT
            "L" -> L_SHAPED
            else -> entries.find { it.name == raw } ?: fallback
        }
    }
}

internal enum class NavBarMode(val label: String) {
    BOTTOM("底部水平"), VERTICAL_LEFT("左侧竖向"), VERTICAL_RIGHT("右侧竖向"),
    PORTRAIT_VERTICAL("仅竖屏侧面"), LANDSCAPE_VERTICAL("仅横屏侧面"),
}

internal enum class FlashColor(val label: String) {
    BLACK("纯黑"), WHITE("纯白"), WHITE_BLACK("白黑双闪"),
}

internal enum class ColorFilterBlendMode(val label: String) {
    DEFAULT("默认覆盖"), MULTIPLY("正片叠底"), SCREEN("滤色"), OVERLAY("叠加"), LIGHTEN("变亮"), DARKEN("变暗"),
}

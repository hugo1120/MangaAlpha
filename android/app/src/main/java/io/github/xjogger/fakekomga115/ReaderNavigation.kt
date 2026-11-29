// SPDX-License-Identifier: Apache-2.0
// Tap regions adapted from Mihon v0.21.3 (Mihon contributors).
package io.github.xjogger.fakekomga115

import android.graphics.RectF

internal enum class TapAction { MENU, PREVIOUS, NEXT, LEFT, RIGHT }

internal enum class TapLayout(val label: String, private val regions: List<Pair<RectF, TapAction>>) {
    RIGHT_AND_LEFT("左右", listOf(
        RectF(0f, 0f, .33f, 1f) to TapAction.LEFT,
        RectF(.66f, 0f, 1f, 1f) to TapAction.RIGHT,
    )),
    KINDLISH("Kindlish", listOf(
        RectF(.33f, .33f, 1f, 1f) to TapAction.NEXT,
        RectF(0f, .33f, .33f, 1f) to TapAction.PREVIOUS,
    )),
    L("L 形", listOf(
        RectF(0f, .33f, .33f, .66f) to TapAction.PREVIOUS,
        RectF(0f, 0f, 1f, .33f) to TapAction.PREVIOUS,
        RectF(.66f, .33f, 1f, .66f) to TapAction.NEXT,
        RectF(0f, .66f, 1f, 1f) to TapAction.NEXT,
    )),
    EDGE("边缘", listOf(
        RectF(0f, 0f, .33f, 1f) to TapAction.NEXT,
        RectF(.33f, .66f, .66f, 1f) to TapAction.PREVIOUS,
        RectF(.66f, 0f, 1f, 1f) to TapAction.NEXT,
    )),
    DISABLED("关闭翻页点击区", emptyList());

    fun action(x: Float, y: Float, invert: TapInvert): TapAction {
        val column = if (invert == TapInvert.HORIZONTAL || invert == TapInvert.BOTH) 1f - x else x
        val row = if (invert == TapInvert.VERTICAL || invert == TapInvert.BOTH) 1f - y else y
        return regions.firstOrNull {
            it.first.contains(column.coerceIn(0f, .99999f), row.coerceIn(0f, .99999f))
        }?.second ?: TapAction.MENU
    }
}

internal enum class TapInvert(val label: String) {
    NONE("关闭"), HORIZONTAL("左右翻转"), VERTICAL("上下翻转"), BOTH("双向翻转");
}

// SPDX-License-Identifier: Apache-2.0
// Chapter transition layout adapted from Mihon v0.21.3 (Mihon contributors).
package io.github.xjogger.fakekomga115.reader.viewer

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.KeyEvent
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.graphics.ColorUtils
import androidx.core.view.children
import androidx.recyclerview.widget.RecyclerView
import io.github.xjogger.fakekomga115.reader.data.PageHalf
import io.github.xjogger.fakekomga115.reader.data.ReaderBook
import io.github.xjogger.fakekomga115.reader.data.ReaderPage
import io.github.xjogger.fakekomga115.reader.data.ReaderPageStore
import io.github.xjogger.fakekomga115.reader.model.ReadingMode
import io.github.xjogger.fakekomga115.reader.model.ScaleType
import io.github.xjogger.fakekomga115.reader.model.ZoomStart
import io.github.xjogger.fakekomga115.reader.ui.EinkWaterRipple
import io.github.xjogger.fakekomga115.reader.ui.WaterRippleMode
import kotlinx.coroutines.CoroutineScope

internal data class LongPressPageTarget(
    val primaryPage: Int,
    val secondaryPage: Int? = null,
    val half: PageHalf = PageHalf.FULL,
)

internal data class ReaderPosition(val page: Int, val half: PageHalf = PageHalf.FULL)

internal data class ChapterTransitionInfo(val currentTitle: String, val adjacentTitle: String?, val forward: Boolean)

internal data class ChapterTransitionAppearance(val background: Int, val invertedColors: Boolean)

internal data class ViewerSpec(
    val effectiveMode: ReadingMode,
    val scaleType: ScaleType,
    val zoomStart: ZoomStart,
    val landscapeZoom: Boolean,
    val navigateToPan: Boolean,
    val cropBorders: Boolean,
    val dualPageSplit: Boolean,
    val dualPageInvert: Boolean,
    val dualPageRotateToFit: Boolean,
    val dualPageRotateToFitInvert: Boolean,
    val doublePages: Boolean,
    val shiftDoublePages: Boolean,
    val webtoonSidePadding: Int,
    val webtoonDoubleTapZoom: Boolean,
    val webtoonDisableZoomOut: Boolean,
    val pageTransitions: Boolean,
    val alwaysShowChapterTransition: Boolean,
    val autoBackground: Boolean,
    val downsampleFilter: DownsampleFilter = DownsampleFilter.MITCHELL,
    val einkMode: Boolean = false,
    val waterRippleMode: WaterRippleMode = WaterRippleMode.OFF,
) {
    fun usesWaterRipple(supported: Boolean): Boolean =
        supported && effectiveMode.isHorizontalPaged && waterRippleMode != WaterRippleMode.OFF

    fun instantPageTurns(waterRippleSupported: Boolean): Boolean =
        einkMode || !pageTransitions || usesWaterRipple(waterRippleSupported)

    fun pageHalves(): List<PageHalf> =
        if ((effectiveMode == ReadingMode.RIGHT_TO_LEFT) != dualPageInvert) {
            listOf(PageHalf.RIGHT, PageHalf.LEFT)
        } else {
            listOf(PageHalf.LEFT, PageHalf.RIGHT)
        }

    fun finishesPage(half: PageHalf): Boolean = half == PageHalf.FULL || half != pageHalves().first()
}

internal fun readerKeyDirection(
    keyCode: Int,
    mode: ReadingMode,
    einkMode: Boolean,
    volumeKeys: Boolean,
    invertVolumeKeys: Boolean,
): Boolean? = when (keyCode) {
    KeyEvent.KEYCODE_PAGE_DOWN, KeyEvent.KEYCODE_DPAD_DOWN -> true
    KeyEvent.KEYCODE_PAGE_UP, KeyEvent.KEYCODE_DPAD_UP -> false
    KeyEvent.KEYCODE_DPAD_RIGHT -> mode != ReadingMode.RIGHT_TO_LEFT
    KeyEvent.KEYCODE_DPAD_LEFT -> mode == ReadingMode.RIGHT_TO_LEFT
    KeyEvent.KEYCODE_VOLUME_DOWN -> if (einkMode || volumeKeys) !invertVolumeKeys else null
    KeyEvent.KEYCODE_VOLUME_UP -> if (einkMode || volumeKeys) invertVolumeKeys else null
    else -> null
}

internal interface ReaderViewer {
    val view: View
    val position: ReaderPosition? get() = null
    val adjacentPreloadedPages: Set<Int> get() = emptySet()
    fun move(forward: Boolean)
    fun moveSide(right: Boolean)
    fun seek(page: Int)
    fun refreshTransitions()
    fun updateDownsampleFilter(filter: DownsampleFilter)
    fun updateTransitionAppearance()
    fun recycle()
}

internal interface ViewerEvents {
    val transitionAppearance: ChapterTransitionAppearance
    fun selected(page: Int?) = Unit
    fun shouldRefreshOnPageTurn(): Boolean = false
    fun refreshAfterPageTurn() = Unit
    fun turned() {
        if (shouldRefreshOnPageTurn()) refreshAfterPageTurn()
    }
    fun viewed(page: Int, pageFinished: Boolean = true, half: PageHalf = PageHalf.FULL)
    fun tap(x: Float, y: Float)
    fun longPress(target: LongPressPageTarget)
    fun toggleControls()
    fun pageError(error: Throwable)
    fun transition(forward: Boolean)
    fun transitionInfo(forward: Boolean): ChapterTransitionInfo
    fun offerLowBandwidth(bytesHint: Long, elapsedMs: Long): Boolean = false
    fun enableLowBandwidth(bookId: String, pageNumber: Int?) = Unit
    fun dismissLowBandwidth(bookId: String) = Unit
    fun pageBackgroundDetected(color: Int)
}

internal fun createReaderViewer(
    context: Context,
    scope: CoroutineScope,
    store: ReaderPageStore,
    book: ReaderBook,
    pages: List<ReaderPage>,
    spec: ViewerSpec,
    events: ViewerEvents,
    startPage: Int,
    startHalf: PageHalf = PageHalf.FULL,
    waterRipple: EinkWaterRipple = EinkWaterRipple.process,
): ReaderViewer =
    if (spec.effectiveMode.isWebtoonType) WebtoonViewer(context, scope, store, book, pages, spec, events, startPage, startHalf)
    else PagerViewer(context, scope, store, book, pages, spec, events, startPage, startHalf, waterRipple)

internal fun Context.dp(value: Int): Int = (resources.displayMetrics.density * value + .5f).toInt()

internal fun View.containsTouch(parent: View, x: Float, y: Float): Boolean {
    if (!isShown || width == 0 || height == 0) return false
    val parentLocation = IntArray(2)
    val location = IntArray(2)
    parent.getLocationInWindow(parentLocation)
    getLocationInWindow(location)
    val localX = parentLocation[0] + x - location[0]
    val localY = parentLocation[1] + y - location[1]
    return localX >= 0 && localX < width && localY >= 0 && localY < height
}

internal fun RecyclerView.updateTransitionAppearance() {
    children.filterIsInstance<ReaderTransitionView>().forEach { it.updateAppearance() }
}

internal class ReaderTransitionView(context: Context, private val events: ViewerEvents) : LinearLayout(context) {
    private val currentHeading = label(15, bold = true)
    private val currentTitle = label(20)
    private val adjacentHeading = label(15, bold = true)
    private val adjacentTitle = label(20)
    private val labels = listOf(currentHeading, currentTitle, adjacentHeading, adjacentTitle)
    private var forward = true
    private val action = Button(context).apply {
        isAllCaps = false
        minimumHeight = context.dp(48)
        setPadding(context.dp(16), 0, context.dp(16), 0)
        setOnClickListener { events.transition(forward) }
    }
    private var appearance: ChapterTransitionAppearance? = null

    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER
        setPadding(context.dp(24), context.dp(16), context.dp(24), context.dp(16))
        addView(currentHeading)
        addView(currentTitle)
        addView(adjacentHeading, LayoutParams(-1, -2).apply { topMargin = context.dp(16) })
        addView(adjacentTitle)
        addView(action, LayoutParams(-2, -2).apply { topMargin = context.dp(20) })
        updateAppearance()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        updateAppearance()
    }

    fun bind(forward: Boolean, alwaysShow: Boolean = true) {
        this.forward = forward
        val info = events.transitionInfo(forward)
        val show = alwaysShow || info.adjacentTitle == null
        currentHeading.text = "已完成："
        currentTitle.text = info.currentTitle
        adjacentHeading.text = when {
            info.adjacentTitle == null -> if (info.forward) "ℹ 已是最后一卷" else "ℹ 已是第一卷"
            info.forward -> "下一卷："
            else -> "上一卷："
        }
        adjacentTitle.text = info.adjacentTitle
        currentHeading.visibility = if (show) VISIBLE else INVISIBLE
        currentTitle.visibility = if (show) VISIBLE else INVISIBLE
        adjacentHeading.visibility = if (show) VISIBLE else INVISIBLE
        adjacentTitle.visibility = if (info.adjacentTitle == null) GONE else currentTitle.visibility
        action.text = if (forward) "阅读下一卷" else "阅读上一卷"
        action.visibility = if (show && info.adjacentTitle != null) VISIBLE else GONE
    }

    fun hitsAction(parent: View, x: Float, y: Float) = action.containsTouch(parent, x, y)

    fun updateAppearance() {
        val current = events.transitionAppearance
        if (current == appearance) return
        appearance = current

        val luminance = ColorUtils.calculateLuminance(current.background)
        // Auto-detected midtones can fail white text contrast before they reach the light-background threshold.
        val darkText = luminance > 0.45 || 1.05 / (luminance + 0.05) < 4.5
        // Only the viewport is filtered. Neutral colors also survive its grayscale matrix unchanged.
        val foreground = if (darkText != current.invertedColors) Color.BLACK else Color.WHITE
        val shadow = if (current.invertedColors) Color.WHITE else Color.BLACK
        val inverse = if (foreground == Color.WHITE) Color.BLACK else Color.WHITE
        action.setTextColor(inverse)
        action.background = RippleDrawable(ColorStateList.valueOf(ColorUtils.setAlphaComponent(inverse, 64)),
            GradientDrawable().apply {
                cornerRadius = context.dp(8).toFloat()
                setColor(foreground)
            }, null)
        labels.forEach {
            it.setTextColor(foreground)
            it.setShadowLayer(if (darkText) 0f else context.dp(2).toFloat(), 0f, 1f, shadow)
        }
    }

    private fun label(size: Int, bold: Boolean = false) = TextView(context).apply {
        gravity = Gravity.CENTER
        textSize = size.toFloat()
        if (bold) setTypeface(typeface, Typeface.BOLD)
    }
}

// SPDX-License-Identifier: Apache-2.0
// Tiled image setup and pager navigation adapted from Mihon v0.21.3.
package io.github.xjogger.fakekomga115

import android.content.Context
import android.graphics.Color
import android.graphics.PointF
import android.graphics.RectF
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.recyclerview.widget.RecyclerView
import androidx.viewpager2.widget.ViewPager2
import com.davemorrissey.labs.subscaleview.ImageSource
import com.davemorrissey.labs.subscaleview.SubsamplingScaleImageView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import java.io.InputStream
import kotlin.math.abs
import kotlin.math.roundToInt

internal data class ReaderSpread(val start: Int, val end: Int)

internal fun readerSpreads(pages: List<ReaderPage>, double: Boolean, shift: Boolean): List<ReaderSpread> =
    buildList {
        var index = 0
        while (index < pages.size) {
            val first = pages[index]
            val second = pages.getOrNull(index + 1)
            val pair = double && !(shift && index == 0) && second != null &&
                first.size?.wide != true && second.size?.wide != true
            add(ReaderSpread(first.number, if (pair) checkNotNull(second).number else first.number))
            index += if (pair) 2 else 1
        }
    }

internal class PagerViewer(
    context: Context,
    private val scope: CoroutineScope,
    private val store: ReaderPageStore,
    private val book: ReaderBook,
    private val pages: List<ReaderPage>,
    private val mode: ReadingMode,
    private val double: Boolean,
    private val shift: Boolean,
    private val crop: Boolean,
    private val events: ViewerEvents,
    start: Int,
) : ReaderViewer {
    private val pager = ViewPager2(context)
    private val recycler = pager.getChildAt(0) as RecyclerView
    private var spreads = readerSpreads(pages, double, shift)
    private var focus = start
    private var regroup = false
    private var repageScheduled = false
    private var repaging = false
    private var closed = false
    private var suppressTap = false
    private val adapter = Pages()
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop

    private val tapDetector = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent) = true

        override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
            if (pager.currentItem in 1..spreads.size && pager.width > 0 && pager.height > 0 &&
                !suppressTap && !isErrorOverlayAt(e.x, e.y)
            ) {
                events.tap(e.x / pager.width, e.y / pager.height)
            }
            return true
        }
    })

    override val view = object : FrameLayout(context) {
        private var transition = -1
        private var down = 0f

        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
            val coordinate = if (mode == ReadingMode.VERTICAL) event.y else event.x
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    suppressTap = isErrorOverlayAt(event.x, event.y)
                    transition = pager.currentItem
                    down = coordinate
                }
                MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> transition = -1
                MotionEvent.ACTION_UP -> {
                    if (isErrorOverlayAt(event.x, event.y)) suppressTap = true
                    val delta = (coordinate - down) * if (mode == ReadingMode.RTL) 1 else -1
                    if (transition == pager.currentItem && abs(delta) > touchSlop * 4 &&
                        ((transition == 0 && delta < 0) || (transition == spreads.size + 1 && delta > 0))
                    ) {
                        events.transition(delta > 0)
                    }
                }
            }
            tapDetector.onTouchEvent(event)
            return super.dispatchTouchEvent(event)
        }
    }

    private val callback = object : ViewPager2.OnPageChangeCallback() {
        override fun onPageSelected(position: Int) {
            if (!repaging) spreads.getOrNull(position - 1)?.let { spread ->
                if (focus !in spread.start..spread.end) focus = spread.start
            }
            pager.post(::publishPosition)
        }

        override fun onPageScrollStateChanged(state: Int) {
            if (state == ViewPager2.SCROLL_STATE_IDLE) {
                if (regroup) requestRepage() else publishPosition()
            }
        }
    }

    init {
        pager.orientation = if (mode == ReadingMode.VERTICAL) ViewPager2.ORIENTATION_VERTICAL else ViewPager2.ORIENTATION_HORIZONTAL
        pager.layoutDirection = if (mode == ReadingMode.RTL) View.LAYOUT_DIRECTION_RTL else View.LAYOUT_DIRECTION_LTR
        recycler.setItemViewCacheSize(0)
        recycler.itemAnimator = null
        pager.adapter = adapter
        pager.registerOnPageChangeCallback(callback)
        view.addView(pager, FrameLayout.LayoutParams(-1, -1))
        seek(start)
    }

    private fun publishPosition() {
        if (closed || repaging || regroup || pager.scrollState != ViewPager2.SCROLL_STATE_IDLE) return
        val holder = recycler.findViewHolderForAdapterPosition(pager.currentItem) as? PageHolder ?: return
        val spread = spreads.getOrNull(pager.currentItem - 1) ?: return
        if (holder.spread != spread) return
        val error = holder.failure
        if (error != null) events.pageError(error)
        if (holder.ready) events.viewed(spread.end)
    }

    private fun isErrorOverlayAt(x: Float, y: Float): Boolean {
        val holder = recycler.findViewHolderForAdapterPosition(pager.currentItem) as? PageHolder ?: return false
        return holder.hitsError(view, x, y)
    }

    private fun requestRepage() {
        regroup = true
        if (repageScheduled) return
        repageScheduled = true
        pager.post {
            repageScheduled = false
            if (closed || !regroup || pager.scrollState != ViewPager2.SCROLL_STATE_IDLE) return@post
            if (recycler.isComputingLayout) {
                requestRepage()
                return@post
            }
            repage()
        }
    }

    private fun repage() {
        regroup = false
        val next = readerSpreads(pages, double, shift)
        if (next == spreads) {
            recycler.post(::publishPosition)
            return
        }
        val before = pager.currentItem == 0
        val after = pager.currentItem == spreads.size + 1
        repaging = true
        spreads = next
        adapter.notifyDataSetChanged()
        when {
            before -> pager.setCurrentItem(0, false)
            after -> pager.setCurrentItem(spreads.size + 1, false)
            else -> seek(focus)
        }
        repaging = false
        recycler.post(::publishPosition)
    }

    override fun move(forward: Boolean) {
        val target = pager.currentItem + if (forward) 1 else -1
        if (target !in 0 until adapter.itemCount) events.transition(forward)
        else pager.setCurrentItem(target, true)
    }

    fun moveSide(right: Boolean) {
        val holder = recycler.findViewHolderForAdapterPosition(pager.currentItem) as? PageHolder
        if (holder?.panSide(right) == true) return
        move(right != (mode == ReadingMode.RTL))
    }

    override fun seek(page: Int) {
        focus = page.coerceIn(1, pages.size)
        val position = spreads.indexOfFirst { focus in it.start..it.end }
        if (position >= 0) pager.setCurrentItem(position + 1, false)
    }

    override fun recycle() {
        closed = true
        pager.unregisterOnPageChangeCallback(callback)
        pager.adapter = null
    }

    override fun refreshTransitions() {
        adapter.notifyItemChanged(0)
        adapter.notifyItemChanged(adapter.itemCount - 1)
    }

    private inner class Pages : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        override fun getItemCount() = spreads.size + 2

        override fun getItemViewType(position: Int) = if (position == 0 || position == itemCount - 1) 1 else 0

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            if (viewType == 0) return PageHolder(parent.context)
            return object : RecyclerView.ViewHolder(ReaderTransition(parent.context, events).apply {
                layoutParams = RecyclerView.LayoutParams(-1, -1)
            }) {}
        }

        override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
            if (holder is PageHolder) holder.bind(spreads[position - 1])
            else (holder.itemView as ReaderTransition).bind(position != 0)
        }

        override fun onViewAttachedToWindow(holder: RecyclerView.ViewHolder) {
            (holder as? PageHolder)?.load()
        }

        override fun onViewDetachedFromWindow(holder: RecyclerView.ViewHolder) {
            (holder as? PageHolder)?.release()
        }

        override fun onViewRecycled(holder: RecyclerView.ViewHolder) {
            (holder as? PageHolder)?.release()
        }
    }

    private inner class PageHolder(context: Context) : RecyclerView.ViewHolder(FrameLayout(context)) {
        private val container = itemView as FrameLayout
        private val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutDirection = View.LAYOUT_DIRECTION_LTR
            gravity = Gravity.CENTER
        }
        private val loading = ProgressBar(context)
        private val error = TextView(context).apply {
            gravity = Gravity.CENTER
            setPadding(context.dp(16), context.dp(16), context.dp(16), context.dp(16))
            text = "无法加载此页，点击重试"
            setTextColor(Color.WHITE)
            setBackgroundColor(0xDD202020.toInt())
            setOnClickListener { release(); load() }
        }
        private val images = mutableListOf<TiledPage>()
        private val aspectRatios = mutableListOf<Float>()
        private var loadJob: Job? = null
        private var readyCount = 0
        var spread: ReaderSpread? = null
            private set
        var ready = false
            private set
        var failure: Throwable? = null
            private set

        init {
            container.layoutParams = RecyclerView.LayoutParams(-1, -1)
            container.addView(row, FrameLayout.LayoutParams(-1, -1))
            container.addView(loading, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
            // The error remains tappable even with all page pixels unloaded.
            container.addView(error, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
            row.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> sizeSpread() }
            release()
        }

        fun bind(value: ReaderSpread) {
            release()
            spread = value
            if (container.isAttachedToWindow) load()
        }

        fun load() {
            val value = spread ?: return
            if (loadJob != null || closed) return
            val physicalPages = (value.start..value.end).map { pages[it - 1] }
                .let { if (mode == ReadingMode.RTL) it.asReversed() else it }
            error.visibility = View.GONE
            loading.visibility = View.VISIBLE
            loadJob = scope.launch {
                try {
                    if (double) {
                        val sizes = coroutineScope {
                            physicalPages.map { page -> async { store.size(book, page) } }.map { it.await() }
                        }
                        if (physicalPages.size == 2 && sizes.any { it.wide }) {
                            requestRepage()
                            return@launch
                        }
                        aspectRatios.addAll(sizes.map { 1f / it.ratio })
                    }
                    physicalPages.forEachIndexed { index, page ->
                        val image = TiledPage(container.context)
                        images.add(image)
                        row.addView(image, LinearLayout.LayoutParams(0, -1, 1f))
                        sizeSpread()
                        image.show(store.open(book, page), crop, onSize = { size ->
                            if (aspectRatios.size == 2) {
                                aspectRatios[index] = 1f / size.ratio
                                sizeSpread()
                            }
                        }, onLoaded = {
                            readyCount++
                            if (readyCount == physicalPages.size && failure == null) {
                                loading.visibility = View.GONE
                                ready = true
                                publishPosition()
                            }
                        }, onError = ::fail)
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (problem: Exception) {
                    fail(problem)
                } catch (problem: LinkageError) {
                    fail(problem)
                }
            }
        }

        private fun fail(problem: Throwable) {
            ready = false
            failure = problem
            loading.visibility = View.GONE
            error.visibility = View.VISIBLE
            publishPosition()
        }

        private fun sizeSpread() {
            if (aspectRatios.size != 2 || row.width == 0 || row.height == 0) return
            val height = minOf(row.height.toFloat(), row.width / aspectRatios.sum())
            images.forEachIndexed { index, image ->
                val width = (height * aspectRatios[index]).roundToInt().coerceAtLeast(1)
                val params = image.layoutParams as LinearLayout.LayoutParams
                if (params.width != width || params.weight != 0f) {
                    params.width = width
                    params.weight = 0f
                    image.layoutParams = params
                }
            }
        }

        fun release() {
            loadJob?.cancel()
            loadJob = null
            row.removeAllViews()
            images.forEach { it.release() }
            images.clear()
            aspectRatios.clear()
            readyCount = 0
            ready = false
            failure = null
            loading.visibility = View.GONE
            error.visibility = View.GONE
        }

        fun hitsError(parent: View, x: Float, y: Float): Boolean {
            if (error.visibility != View.VISIBLE || !error.isShown || error.width <= 0 || error.height <= 0) {
                return false
            }
            val parentLoc = IntArray(2)
            val errorLoc = IntArray(2)
            parent.getLocationInWindow(parentLoc)
            error.getLocationInWindow(errorLoc)
            val winX = parentLoc[0] + x
            val winY = parentLoc[1] + y
            return winX >= errorLoc[0] && winX <= errorLoc[0] + error.width &&
                winY >= errorLoc[1] && winY <= errorLoc[1] + error.height
        }

        fun panSide(right: Boolean): Boolean = images.any { it.panSide(right) }
    }

    private inner class TiledPage(context: Context) : FrameLayout(context) {
        private val image = SubsamplingScaleImageView(context)
        private val remaining = RectF()
        private var stream: InputStream? = null
        private var downX = 0f
        private var downY = 0f
        private var multitouch = false

        init {
            addView(image, LayoutParams(-1, -1))
        }

        fun show(
            input: InputStream, crop: Boolean, onSize: (PageSize) -> Unit,
            onLoaded: () -> Unit, onError: (Throwable) -> Unit,
        ) {
            stream = input
            image.setMinimumDpi(1)
            image.setMinimumTileDpi(180)
            image.setMaxTileSize(2048)
            image.setHardwareConfig(false)
            image.setCropBorders(crop)
            image.setPanLimit(SubsamplingScaleImageView.PAN_LIMIT_INSIDE)
            image.setMinimumScaleType(SubsamplingScaleImageView.SCALE_TYPE_CENTER_INSIDE)
            image.setDoubleTapZoomStyle(SubsamplingScaleImageView.ZOOM_FOCUS_CENTER)
            image.setOnImageEventListener(object : SubsamplingScaleImageView.DefaultOnImageEventListener() {
                override fun onReady() {
                    image.maxScale = image.minScale * 5f
                    image.setDoubleTapZoomScale(image.minScale * 2f)
                    if (image.sWidth > 0 && image.sHeight > 0) onSize(PageSize(image.sWidth, image.sHeight))
                }

                override fun onImageLoaded() = onLoaded()
                override fun onImageLoadError(e: Exception) = onError(e)
                override fun onTileLoadError(e: Exception) = onError(e)
            })
            image.setImage(ImageSource.inputStream(input))
        }

        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.x
                    downY = event.y
                    multitouch = false
                    parent?.requestDisallowInterceptTouchEvent(true)
                }
                MotionEvent.ACTION_POINTER_DOWN -> {
                    multitouch = true
                    parent?.requestDisallowInterceptTouchEvent(true)
                }
            }
            val handled = super.dispatchTouchEvent(event)
            if (event.actionMasked == MotionEvent.ACTION_MOVE && !multitouch) {
                val vertical = mode == ReadingMode.VERTICAL
                val delta = if (vertical) event.y - downY else event.x - downX
                val other = if (vertical) event.x - downX else event.y - downY
                if (abs(delta) > touchSlop && abs(delta) > abs(other)) {
                    parent?.requestDisallowInterceptTouchEvent(canPan(vertical, delta < 0))
                }
            }
            return handled
        }

        fun panSide(right: Boolean): Boolean {
            if (!canPan(false, right)) return false
            val center = image.center ?: return false
            val distance = width / image.scale * if (right) 1 else -1
            image.animateCenter(PointF(center.x + distance, center.y))?.withDuration(180)?.start()
            return true
        }

        private fun canPan(vertical: Boolean, forward: Boolean): Boolean {
            if (!image.isReady) return false
            image.getPanRemaining(remaining)
            return (if (vertical) {
                if (forward) remaining.bottom else remaining.top
            } else if (forward) remaining.right else remaining.left) > 2f
        }

        fun release() {
            image.setOnImageEventListener(null)
            image.recycle()
            runCatching { stream?.close() }
            stream = null
        }
    }
}

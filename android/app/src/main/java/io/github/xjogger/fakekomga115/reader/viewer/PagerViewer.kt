// SPDX-License-Identifier: Apache-2.0
// Tiled image setup and pager navigation adapted from Mihon v0.21.3.
package io.github.xjogger.fakekomga115.reader.viewer

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PointF
import android.graphics.Rect
import android.graphics.RectF
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.Surface
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.viewpager2.widget.ViewPager2
import com.davemorrissey.labs.subscaleview.ImageRotation
import com.davemorrissey.labs.subscaleview.ImageSource
import com.davemorrissey.labs.subscaleview.SubsamplingScaleImageView
import io.github.xjogger.fakekomga115.reader.data.PageHalf
import io.github.xjogger.fakekomga115.reader.data.PageSize
import io.github.xjogger.fakekomga115.reader.data.ReaderBook
import io.github.xjogger.fakekomga115.reader.data.ReaderPage
import io.github.xjogger.fakekomga115.reader.data.ReaderPageStore
import io.github.xjogger.fakekomga115.reader.model.ReadingMode
import io.github.xjogger.fakekomga115.reader.model.ScaleType
import io.github.xjogger.fakekomga115.reader.model.ZoomStart
import io.github.xjogger.fakekomga115.reader.ui.SmartOsWaterRipple
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import tachiyomi.decoder.ImageDecoder
import java.io.IOException
import java.io.InputStream
import kotlin.math.abs
import kotlin.math.roundToInt

/** Once pixels are shown on e-ink, late resampling can no longer replace the first frame. */
internal class EinkPagePresentation {
    var waiting = true
        private set

    fun showNative() {
        waiting = false
    }

    fun acceptResampled(): Boolean {
        if (!waiting) return false
        waiting = false
        return true
    }
}

private data class ReaderSpread(val start: Int, val end: Int = start, val half: PageHalf = PageHalf.FULL)

private fun readerSpreads(pages: List<ReaderPage>, spec: ViewerSpec): List<ReaderSpread> = buildList {
    val halves = spec.pageHalves()
    var index = 0
    while (index < pages.size) {
        val first = pages[index]
        val second = pages.getOrNull(index + 1)
        when {
            spec.dualPageSplit && first.size?.wide == true -> {
                halves.forEach { add(ReaderSpread(first.number, half = it)) }
            }
            !spec.dualPageSplit && spec.doublePages && !(spec.shiftDoublePages && index == 0) &&
                first.size?.wide != true && second != null && second.size?.wide != true -> {
                add(ReaderSpread(first.number, second.number))
                index++
            }
            else -> add(ReaderSpread(first.number))
        }
        index++
    }
}

internal class PagerViewer(
    context: Context,
    private val scope: CoroutineScope,
    private val store: ReaderPageStore,
    private val book: ReaderBook,
    private val pages: List<ReaderPage>,
    private val spec: ViewerSpec,
    private val events: ViewerEvents,
    start: Int,
    startHalf: PageHalf = PageHalf.FULL,
    private val waterRipple: SmartOsWaterRipple = SmartOsWaterRipple.process,
    private val renderBase: (InputStream, Rect?, Boolean, Int, Int, DownsampleFilter, Int) -> Bitmap? = ::decodeResampledBase,
) : ReaderViewer {
    private val mode = spec.effectiveMode
    private val instantTurns = spec.instantPageTurns(waterRipple.isSupported)
    private val rippleEnabled = spec.usesWaterRipple(waterRipple.isSupported)
    private val firstHalf = spec.pageHalves().first()
    private var downsampleFilter = spec.downsampleFilter
    private val pager = ViewPager2(context)
    private val recycler = pager.getChildAt(0) as RecyclerView
    private var spreads = readerSpreads(pages, spec)
    private var focus = start.coerceIn(1, pages.size.coerceAtLeast(1))
    private var focusHalf = startHalf.takeIf { spec.dualPageSplit } ?: PageHalf.FULL
    override val position: ReaderPosition
        get() = ReaderPosition(focus, focusHalf)
    override val adjacentPreloadedPages: Set<Int>
        get() {
            val nextSpread = spreads.getOrNull(pager.currentItem) ?: return emptySet()
            return (nextSpread.start..nextSpread.end).toSet()
        }
    private var neighborProbe: Job? = null
    private var probedPage: Int? = null
    private var skippedTransition: Int? = null
    private var lastColor: Int? = null
    private var regroup = false
    private var repageScheduled = false
    private var repaging = false
    private var closed = false
    private var suppressTap = false
    private val adapter = Pages()
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop

    private val tapDetector = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent) = true

        override fun onLongPress(e: MotionEvent) {
            if (closed || suppressTap || hitsActionAt(e.x, e.y)) return
            val holder = currentPageHolder() ?: return
            suppressTap = true
            holder.longPressTarget(e.x, e.y)?.let(events::longPress)
        }

        override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
            if (!closed && pager.width > 0 && pager.height > 0 &&
                !suppressTap && !hitsActionAt(e.x, e.y)
            ) {
                events.tap(e.x / pager.width, e.y / pager.height)
            }
            return true
        }
    })

    override val view = object : FrameLayout(context) {
        private var transition = -1
        private var down = 0f
        private var downAcross = 0f

        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
            val coordinate = if (mode == ReadingMode.VERTICAL) event.y else event.x
            val across = if (mode == ReadingMode.VERTICAL) event.x else event.y
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    suppressTap = hitsActionAt(event.x, event.y)
                    transition = pager.currentItem
                    down = coordinate
                    downAcross = across
                }
                MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> {
                    transition = -1
                    suppressTap = true
                }
                MotionEvent.ACTION_UP -> {
                    if (hitsActionAt(event.x, event.y)) suppressTap = true
                    val delta = (coordinate - down) * if (mode == ReadingMode.RIGHT_TO_LEFT) 1 else -1
                    if (!suppressTap && transition == pager.currentItem && abs(delta) > touchSlop * 4 &&
                        abs(delta) > abs(across - downAcross) &&
                        (instantTurns || (transition == 0 && delta < 0) || (transition == spreads.size + 1 && delta > 0))
                    ) {
                        if (instantTurns) {
                            val holder = currentPageHolder()
                            if (holder?.canPan(mode == ReadingMode.VERTICAL, coordinate < down) != true) {
                                suppressTap = true
                                turnPage(delta > 0)
                            }
                        } else {
                            events.transition(delta > 0)
                        }
                    }
                }
            }
            val detected = tapDetector.onTouchEvent(event)
            return super.dispatchTouchEvent(event) || detected
        }
    }

    private val callback = object : ViewPager2.OnPageChangeCallback() {
        override fun onPageSelected(position: Int) {
            if (!closed && !repaging) updateSelection(position)
            refreshLoading()
            refreshActivePages()
            pager.post {
                refreshLoading()
                refreshActivePages()
                publishPosition()
            }
        }

        override fun onPageScrollStateChanged(state: Int) {
            if (state == ViewPager2.SCROLL_STATE_IDLE) {
                refreshActivePages()
                if (regroup) requestRepage() else publishPosition()
            }
        }
    }

    init {
        pager.orientation = if (mode == ReadingMode.VERTICAL) ViewPager2.ORIENTATION_VERTICAL else ViewPager2.ORIENTATION_HORIZONTAL
        pager.layoutDirection = if (mode == ReadingMode.RIGHT_TO_LEFT) View.LAYOUT_DIRECTION_RTL else View.LAYOUT_DIRECTION_LTR
        pager.isUserInputEnabled = !instantTurns
        pager.offscreenPageLimit = 1
        (recycler.layoutManager as? LinearLayoutManager)?.isItemPrefetchEnabled = false
        recycler.itemAnimator = null
        pager.adapter = adapter
        pager.registerOnPageChangeCallback(callback)
        view.addView(pager, FrameLayout.LayoutParams(-1, -1))
        showFocus()
    }

    private fun updateSelection(position: Int) {
        val spread = spreads.getOrNull(position - 1)
        if (spread != null) {
            val pendingHalf = focus == spread.start && spread.half == PageHalf.FULL &&
                spec.dualPageSplit && pages[spread.start - 1].size == null
            if (focus !in spread.start..spread.end) focus = spread.start
            if (!pendingHalf) focusHalf = spread.half
            skippedTransition = null
        }
        events.selected(spread?.end)
    }

    private fun publishPosition() {
        if (closed || repaging || regroup || pager.scrollState != ViewPager2.SCROLL_STATE_IDLE) return
        val position = pager.currentItem
        val spread = spreads.getOrNull(position - 1)
        if (spread == null) {
            val forward = position != 0
            if (skippedTransition != position && skipsTransition(forward)) {
                skippedTransition = position
                events.transition(forward)
            }
            return
        }
        val holder = currentPageHolder() ?: return
        if (holder.spread != spread) return
        val error = holder.failure
        if (error != null) events.pageError(error)
        if (holder.ready) {
            holder.edgeColor?.takeIf { it != lastColor }?.let {
                lastColor = it
                events.pageBackgroundDetected(it)
            }
            events.viewed(spread.end, pageFinished = spec.finishesPage(spread.half), half = spread.half)
            probeNeighbors(spread.end)
        }
    }

    private fun probeNeighbors(page: Int) {
        if (!spec.dualPageSplit || probedPage == page) return
        probedPage = page
        neighborProbe?.cancel()
        neighborProbe = scope.launch {
            for (neighbor in listOfNotNull(pages.getOrNull(page), pages.getOrNull(page - 2))) {
                if (neighbor.size != null) continue
                val size = try {
                    store.size(book, neighbor, background = true)
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (_: Exception) {
                    continue
                } catch (_: LinkageError) {
                    continue
                } catch (_: OutOfMemoryError) {
                    continue
                }
                if (size.wide) requestRepage()
            }
        }
    }

    private fun refreshLoading() {
        for (index in 0 until recycler.childCount) {
            (recycler.getChildViewHolder(recycler.getChildAt(index)) as? PageHolder)?.updateLoading()
        }
    }

    private fun refreshActivePages() {
        val idle = pager.scrollState == ViewPager2.SCROLL_STATE_IDLE
        for (index in 0 until recycler.childCount) {
            val holder = recycler.getChildViewHolder(recycler.getChildAt(index)) as? PageHolder ?: continue
            val active = !closed && holder.bindingAdapterPosition == pager.currentItem
            if (active || idle) {
                holder.setActiveForBase(active)
            }
        }
    }

    override fun updateDownsampleFilter(filter: DownsampleFilter) {
        downsampleFilter = filter
        for (index in 0 until recycler.childCount) {
            (recycler.getChildViewHolder(recycler.getChildAt(index)) as? PageHolder)?.refreshResampling()
        }
    }

    private fun currentPageHolder(): PageHolder? =
        recycler.findViewHolderForAdapterPosition(pager.currentItem) as? PageHolder

    private fun hitsActionAt(x: Float, y: Float): Boolean {
        val holder = recycler.findViewHolderForAdapterPosition(pager.currentItem)
        return when (holder) {
            is PageHolder -> holder.hitsAction(view, x, y)
            else -> (holder?.itemView as? ReaderTransitionView)?.hitsAction(view, x, y) == true
        }
    }

    private fun skipsTransition(forward: Boolean): Boolean =
        !spec.alwaysShowChapterTransition && events.transitionInfo(forward).adjacentTitle != null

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
        val next = readerSpreads(pages, spec)
        if (next == spreads) {
            for (index in 0 until recycler.childCount) {
                (recycler.getChildViewHolder(recycler.getChildAt(index)) as? PageHolder)?.load()
            }
            refreshActivePages()
            recycler.post(::publishPosition)
            return
        }
        val before = pager.currentItem == 0
        val after = pager.currentItem == spreads.size + 1
        val previous = spreads
        val diff = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
            override fun getOldListSize() = previous.size + 2
            override fun getNewListSize() = next.size + 2
            override fun areItemsTheSame(oldItemPosition: Int, newItemPosition: Int): Boolean =
                itemId(previous, oldItemPosition) == itemId(next, newItemPosition)
            override fun areContentsTheSame(oldItemPosition: Int, newItemPosition: Int): Boolean =
                previous.getOrNull(oldItemPosition - 1) == next.getOrNull(newItemPosition - 1)
        }, false)
        repaging = true
        spreads = next
        diff.dispatchUpdatesTo(adapter)
        when {
            before -> pager.setCurrentItem(0, false)
            after -> pager.setCurrentItem(spreads.size + 1, false)
            else -> showFocus()
        }
        repaging = false
        updateSelection(pager.currentItem)
        refreshActivePages()
        recycler.post(::publishPosition)
    }

    override fun move(forward: Boolean) {
        if (mode.isHorizontalPaged) moveSide(forward != (mode == ReadingMode.RIGHT_TO_LEFT))
        else turnPage(forward)
    }

    private fun turnPage(forward: Boolean) {
        val current = pager.currentItem
        val target = current + if (forward) 1 else -1
        val enteringTransition = target == 0 || target == spreads.size + 1
        if (target !in 0 until adapter.itemCount || (enteringTransition && skipsTransition(forward))) {
            events.transition(forward)
            return
        }
        val pageTurn = current in 1..spreads.size && target in 1..spreads.size
        val refresh = instantTurns && pageTurn && events.shouldRefreshOnPageTurn()
        if (rippleEnabled && pageTurn && !refresh) {
            waterRipple.prepare(
                forward, mode == ReadingMode.RIGHT_TO_LEFT, pager.display?.rotation ?: Surface.ROTATION_0,
                spec.waterRippleMode,
            )
        }
        pager.setCurrentItem(target, !instantTurns)
        if (refresh) events.refreshAfterPageTurn()
    }

    override fun moveSide(right: Boolean) {
        if (spec.navigateToPan && currentPageHolder()?.panSide(right) == true) return
        turnPage(right != (mode == ReadingMode.RIGHT_TO_LEFT))
    }

    override fun seek(page: Int) {
        if (pages.isEmpty()) return
        focus = page.coerceIn(1, pages.size)
        focusHalf = PageHalf.FULL
        showFocus()
    }

    private fun showFocus() {
        val position = spreads.indexOfFirst { focus in it.start..it.end && it.half == focusHalf }
            .takeIf { it >= 0 } ?: spreads.indexOfFirst { focus in it.start..it.end }
        if (position < 0) return
        val target = position + 1
        if (pager.currentItem != target) pager.setCurrentItem(target, false)
        else if (!repaging) updateSelection(target)
    }

    override fun recycle() {
        closed = true
        neighborProbe?.cancel()
        pager.unregisterOnPageChangeCallback(callback)
        pager.adapter = null
    }

    override fun refreshTransitions() {
        adapter.notifyItemChanged(0)
        adapter.notifyItemChanged(adapter.itemCount - 1)
        pager.post(::publishPosition)
    }

    override fun updateTransitionAppearance() = recycler.updateTransitionAppearance()

    private fun itemId(items: List<ReaderSpread>, position: Int): Long = when (position) {
        0 -> Long.MIN_VALUE
        items.size + 1 -> Long.MAX_VALUE
        else -> {
            val spread = items[position - 1]
            // The first half keeps the original item ID when a placeholder splits.
            spread.start.toLong() * 2 + if (spread.half == PageHalf.FULL || spread.half == firstHalf) 0 else 1
        }
    }

    private inner class Pages : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        init {
            setHasStableIds(true)
        }

        override fun getItemId(position: Int) = itemId(spreads, position)
        override fun getItemCount() = spreads.size + 2

        override fun getItemViewType(position: Int) = if (position == 0 || position == itemCount - 1) 1 else 0

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            if (viewType == 0) return PageHolder(parent.context)
            return object : RecyclerView.ViewHolder(ReaderTransitionView(parent.context, events).apply {
                layoutParams = RecyclerView.LayoutParams(-1, -1)
            }) {}
        }

        override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
            if (holder is PageHolder) holder.bind(spreads[position - 1])
            else (holder.itemView as ReaderTransitionView).bind(position != 0, spec.alwaysShowChapterTransition)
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
        private val loading = PageLoadingView(context, scope, store, book, pages.size, events)
        private val error = TextView(context).apply {
            gravity = Gravity.CENTER
            setPadding(context.dp(16), context.dp(16), context.dp(16), context.dp(16))
            text = "无法加载此页，点击重试"
            setTextColor(Color.WHITE)
            setBackgroundColor(0xDD202020.toInt())
            setOnClickListener {
                val failed = failedPage
                release()
                load(retry = true, failed = failed)
            }
        }
        private val images = mutableListOf<TiledPage>()
        private val pendingPages = linkedSetOf<ReaderPage>()
        private val aspectRatios = mutableListOf<Float>()
        private var loadJob: Job? = null
        private var readyCount = 0
        private var failedPage: ReaderPage? = null
        var edgeColor: Int? = null
            private set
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
            if (spread == value) return
            release()
            spread = value
            if (container.isAttachedToWindow) load()
        }

        fun load(retry: Boolean = false, failed: ReaderPage? = null) {
            val value = spread ?: return
            if (loadJob != null || images.isNotEmpty() || failure != null || closed) return
            val physicalPages = (value.start..value.end).map { pages[it - 1] }
                .let { if (mode == ReadingMode.RIGHT_TO_LEFT) it.asReversed() else it }
            error.visibility = View.GONE
            loading.visibility = View.VISIBLE
            pendingPages.addAll(physicalPages)
            updateLoading()
            loadJob = scope.launch(start = CoroutineStart.LAZY) {
                try {
                    if (retry) {
                        for (page in failed?.let(::listOf) ?: physicalPages) store.evict(book, page)
                    }
                    val sizes = if (spec.dualPageSplit || spec.dualPageRotateToFit || physicalPages.size == 2) {
                        coroutineScope {
                            physicalPages.map { page -> async { store.size(book, page) } }.map { it.await() }
                        }
                    } else {
                        physicalPages.map { it.size }
                    }
                    val shouldSplit = spec.dualPageSplit && sizes.first()?.wide == true
                    val needsRepage = (spec.dualPageSplit && shouldSplit != (value.half != PageHalf.FULL)) ||
                        (physicalPages.size == 2 && sizes.any { it?.wide == true })
                    if (needsRepage && readerSpreads(pages, spec) != spreads) {
                        requestRepage()
                        return@launch
                    }
                    if (physicalPages.size == 2) aspectRatios.addAll(sizes.map { 1f / checkNotNull(it).ratio })

                    physicalPages.forEachIndexed { index, page ->
                        val image = TiledPage(container.context, page)
                        image.setActiveForBase(!closed && bindingAdapterPosition == pager.currentItem)
                        images.add(image)
                        row.addView(image, LinearLayout.LayoutParams(0, -1, 1f))
                        sizeSpread()
                        val region = if (value.half == PageHalf.FULL) null else {
                            store.splitRegion(book, page, value.half, spec.cropBorders)
                        }
                        val rotate = spec.dualPageRotateToFit && !spec.dualPageSplit && sizes[index]?.wide == true
                        image.show(store.open(book, page), region, rotate, onSize = { size ->
                            if (aspectRatios.size == 2) {
                                aspectRatios[index] = 1f / size.ratio
                                sizeSpread()
                            }
                        }, onLoaded = {
                            pendingPages.remove(page)
                            updateLoading()
                            readyCount++
                            if (readyCount == physicalPages.size && failure == null) {
                                loading.visibility = View.GONE
                                ready = true
                                publishPosition()
                            }
                        }, onError = { fail(it, page) })
                    }
                    if (spec.autoBackground) {
                        edgeColor = try {
                            store.edgeColor(book, pages[value.start - 1], value.half, spec.cropBorders)
                        } catch (cancel: CancellationException) {
                            throw cancel
                        } catch (_: Exception) {
                            null
                        } catch (_: LinkageError) {
                            null
                        } catch (_: OutOfMemoryError) {
                            null
                        }
                        publishPosition()
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (problem: Exception) {
                    fail(problem)
                } catch (problem: LinkageError) {
                    fail(problem)
                } catch (problem: OutOfMemoryError) {
                    fail(problem)
                } finally {
                    if (loadJob === coroutineContext[Job]) loadJob = null
                }
            }
            loadJob?.start()
        }

        fun updateLoading() {
            val active = !closed && failure == null && bindingAdapterPosition == pager.currentItem
            loading.observe(if (active) pendingPages.firstOrNull() else null)
        }

        fun setActiveForBase(active: Boolean) = images.forEach { it.setActiveForBase(active) }

        fun refreshResampling() = images.forEach { it.scheduleBase(resetFallback = true) }

        private fun fail(problem: Throwable, page: ReaderPage? = null) {
            if (failure != null) return
            ready = false
            failure = problem
            failedPage = page
            loading.observe(null)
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
            pendingPages.clear()
            loading.observe(null)
            aspectRatios.clear()
            readyCount = 0
            edgeColor = null
            ready = false
            failure = null
            failedPage = null
            loading.visibility = View.VISIBLE
            error.visibility = View.GONE
        }

        fun hitsAction(parent: View, x: Float, y: Float) =
            error.containsTouch(parent, x, y) || loading.hitsAction(parent, x, y)

        fun longPressTarget(x: Float, y: Float): LongPressPageTarget? {
            val current = spread ?: return null
            if (images.isEmpty()) return null
            val viewLocation = IntArray(2)
            val imageLocation = IntArray(2)
            view.getLocationInWindow(viewLocation)
            val touchX = viewLocation[0] + x
            val touchY = viewLocation[1] + y
            val index = images.indexOfFirst { image ->
                image.getLocationInWindow(imageLocation)
                touchX >= imageLocation[0] && touchX < imageLocation[0] + image.width &&
                    touchY >= imageLocation[1] && touchY < imageLocation[1] + image.height
            }
            if (index < 0) return null
            if (current.start == current.end) return LongPressPageTarget(current.start, half = current.half)
            return if ((index == 0) == (mode != ReadingMode.RIGHT_TO_LEFT)) {
                LongPressPageTarget(current.start, current.end)
            } else {
                LongPressPageTarget(current.end, current.start)
            }
        }

        fun panSide(right: Boolean): Boolean = images.any { it.panSide(right) }

        fun canPan(vertical: Boolean, towardRightOrBottom: Boolean): Boolean =
            images.any { it.canPan(vertical, towardRightOrBottom) }
    }

    private data class BaseRequest(val width: Int, val height: Int, val filter: DownsampleFilter)

    private inner class TiledPage(context: Context, private val page: ReaderPage) : FrameLayout(context) {
        private var baseJob: Job? = null
        private var baseRequest: BaseRequest? = null
        private var abandonedRequest: BaseRequest? = null
        private var base: Bitmap? = null
        private var activeForBase = true
        private val presentation = if (spec.einkMode) EinkPagePresentation() else null
        private val baseTimeout = Runnable { showNative() }
        private val showNativeAction = Runnable { showNative() }
        private var pendingNativeFallback = false
        private var deferredLoaded: (() -> Unit)? = null
        private var sourceSize: PageSize? = null
        private var sourceRegion: Rect? = null
        private var rotation = 0
        private val baseRect = RectF()
        private val origin = PointF()
        private val basePaint = Paint()

        private val image = object : SubsamplingScaleImageView(context) {
            override fun onDraw(canvas: Canvas) {
                if (presentation?.waiting == true) {
                    if (downsampleFilter == DownsampleFilter.OFF || (isReady && scale > minScale * 1.03f)) {
                        if (isReady) fallbackNativeFromDraw()
                    } else {
                        // SSIV initializes tiles and dispatches onReady from onDraw.
                        // Let it advance without presenting the native pixels while the base is pending.
                        val state = canvas.save()
                        try {
                            canvas.clipRect(0, 0, 0, 0)
                            super.onDraw(canvas)
                        } finally {
                            canvas.restoreToCount(state)
                        }
                        if (isReady && scale > minScale * 1.03f) fallbackNativeFromDraw()
                        return
                    }
                }
                val bitmap = base
                if (bitmap == null || !isReady || scale > minScale * 1.03f) {
                    super.onDraw(canvas)
                    if (bitmap != null && isReady && scale <= minScale * 1.03f) invalidate()
                    return
                }
                // SSIV advances its gestures/animations in onDraw. Replace its tiles in
                // this layer so transparent pixels are composited against the reader once.
                val layer = canvas.saveLayer(0f, 0f, width.toFloat(), height.toFloat(), null)
                try {
                    super.onDraw(canvas)
                    if (base !== bitmap || scale > minScale * 1.03f) return
                    sourceToViewCoord(0f, 0f, origin) ?: return
                    val x = left + translationX + (1f - scaleX) * pivotX
                    val y = top + translationY + (1f - scaleY) * pivotY
                    val left = ((x + origin.x * scaleX).roundToInt() - x) / scaleX
                    val top = ((y + origin.y * scaleY).roundToInt() - y) / scaleY
                    val size = sourceSize ?: return
                    val displayWidth = if (stretchSize == null) (size.width * minScale).roundToInt() else width
                    val displayHeight = if (stretchSize == null) (size.height * minScale).roundToInt() else height
                    baseRect.set(left, top, left + displayWidth, top + displayHeight)
                    canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                    canvas.drawBitmap(bitmap, null, baseRect, basePaint)
                } finally {
                    canvas.restoreToCount(layer)
                }
            }
        }
        private val remaining = RectF()
        private var stream: InputStream? = null
        private var downX = 0f
        private var downY = 0f
        private var multitouch = false
        private var stretchSize: PageSize? = null

        init {
            addView(image, LayoutParams(-1, -1))
        }

        fun show(
            input: InputStream, region: Rect?, rotate: Boolean, onSize: (PageSize) -> Unit,
            onLoaded: () -> Unit, onError: (Throwable) -> Unit,
        ) {
            stream = input
            sourceRegion = region
            rotation = when {
                !rotate -> 0
                spec.dualPageRotateToFitInvert -> 270
                else -> 90
            }
            // The tile task handles OOM itself, but decoder initialization in SSIV can escape AsyncTask.
            image.setExecutor { task ->
                tileExecutor.execute {
                    try {
                        task.run()
                    } catch (oom: OutOfMemoryError) {
                        post { if (stream === input) onError(oom) }
                    } catch (_: LinkageError) {
                        // Allow host-side viewer tests without the native decoder.
                    } catch (error: RuntimeException) {
                        when (val cause = error.cause) {
                            is OutOfMemoryError -> post { if (stream === input) onError(cause) }
                            is LinkageError -> Unit
                            else -> throw error
                        }
                    }
                }
            }
            image.setMinimumDpi(1)
            image.setMinimumTileDpi(180)
            image.setMaxTileSize(2048)
            image.setHardwareConfig(false)
            image.setCropBorders(spec.cropBorders && region == null)
            image.setPanLimit(SubsamplingScaleImageView.PAN_LIMIT_INSIDE)
            image.setMinimumScaleType(when (spec.scaleType) {
                ScaleType.FIT_SCREEN, ScaleType.STRETCH -> SubsamplingScaleImageView.SCALE_TYPE_CENTER_INSIDE
                ScaleType.FIT_WIDTH -> SubsamplingScaleImageView.SCALE_TYPE_FIT_WIDTH
                ScaleType.FIT_HEIGHT -> SubsamplingScaleImageView.SCALE_TYPE_FIT_HEIGHT
                ScaleType.ORIGINAL_SIZE -> SubsamplingScaleImageView.SCALE_TYPE_ORIGINAL_SIZE
                ScaleType.SMART_FIT -> SubsamplingScaleImageView.SCALE_TYPE_SMART_FIT
            })
            image.imageRotation = when (rotation) {
                90 -> ImageRotation.ROTATION_90
                270 -> ImageRotation.ROTATION_270
                else -> ImageRotation.ROTATION_0
            }
            image.setDoubleTapZoomStyle(SubsamplingScaleImageView.ZOOM_FOCUS_CENTER)
            image.setOnImageEventListener(object : SubsamplingScaleImageView.DefaultOnImageEventListener() {
                override fun onReady() {
                    val size = if (rotate) PageSize(image.sHeight, image.sWidth) else PageSize(image.sWidth, image.sHeight)
                    if (size.width <= 0 || size.height <= 0 || image.width <= 0 || image.height <= 0) return
                    sourceSize = size
                    onSize(size)
                    if (spec.scaleType == ScaleType.STRETCH) {
                        stretchSize = size
                        requestLayout()
                    }
                    val scale = if (spec.landscapeZoom && size.wide && spec.scaleType != ScaleType.STRETCH) {
                        maxOf(image.minScale, image.width.toFloat() / size.width, image.height.toFloat() / size.height)
                    } else {
                        image.minScale
                    }
                    image.maxScale = scale * 5f
                    image.setDoubleTapZoomScale(scale * 2f)
                    image.setScaleAndCenter(scale, zoomCenter(size))
                    post(::scheduleBase)
                }

                override fun onImageLoaded() {
                    if (presentation?.waiting == true && downsampleFilter != DownsampleFilter.OFF) {
                        deferredLoaded = onLoaded
                    } else {
                        if (downsampleFilter == DownsampleFilter.OFF) presentation?.showNative()
                        onLoaded()
                    }
                }
                override fun onImageLoadError(e: Exception) = onError(e)
                override fun onTileLoadError(e: Exception) = onError(e)
            })
            val source = ImageSource.inputStream(input)
            if (region?.isEmpty == true) throw IOException("Invalid split page dimensions")
            if (region != null) source.region(region)
            image.setImage(source)
        }

        private fun zoomCenter(size: PageSize): PointF = when (spec.zoomStart) {
            ZoomStart.LEFT -> PointF(0f, 0f)
            ZoomStart.RIGHT -> PointF(size.width.toFloat(), 0f)
            ZoomStart.CENTER -> PointF(size.width / 2f, size.height / 2f)
            ZoomStart.AUTOMATIC -> when (mode) {
                ReadingMode.RIGHT_TO_LEFT -> PointF(size.width.toFloat(), 0f)
                ReadingMode.VERTICAL -> PointF(size.width / 2f, 0f)
                else -> PointF(0f, 0f)
            }
        }

        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
            val size = stretchSize ?: return
            if (measuredWidth <= 0 || measuredHeight <= 0 || size.width <= 0 || size.height <= 0) return
            val fit = minOf(measuredWidth.toFloat() / size.width, measuredHeight.toFloat() / size.height)
            image.measure(
                MeasureSpec.makeMeasureSpec((size.width * fit).roundToInt().coerceAtLeast(1), MeasureSpec.EXACTLY),
                MeasureSpec.makeMeasureSpec((size.height * fit).roundToInt().coerceAtLeast(1), MeasureSpec.EXACTLY),
            )
        }

        override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
            val fittedWidth = image.measuredWidth
            val fittedHeight = image.measuredHeight
            if (stretchSize == null || width <= 0 || height <= 0 || fittedWidth <= 0 || fittedHeight <= 0) {
                super.onLayout(changed, left, top, right, bottom)
                scheduleBase()
                return
            }
            val x = (width - fittedWidth) / 2
            val y = (height - fittedHeight) / 2
            image.pivotX = fittedWidth / 2f
            image.pivotY = fittedHeight / 2f
            image.scaleX = width.toFloat() / fittedWidth
            image.scaleY = height.toFloat() / fittedHeight
            image.translationX = (width - fittedWidth) / 2f - x
            image.translationY = (height - fittedHeight) / 2f - y
            image.layout(x, y, x + fittedWidth, y + fittedHeight)
            scheduleBase()
        }

        private fun fallbackNativeFromDraw() {
            presentation?.showNative()
            pendingNativeFallback = true
            post(showNativeAction)
        }

        private fun finishPresentation() {
            removeCallbacks(baseTimeout)
            removeCallbacks(showNativeAction)
            image.invalidate()
            val loaded = deferredLoaded
            deferredLoaded = null
            loaded?.invoke()
        }

        private fun showNative() {
            pendingNativeFallback = false
            if (downsampleFilter != DownsampleFilter.OFF) {
                (baseRequest ?: currentTarget())?.let { abandonedRequest = it }
            } else {
                abandonedRequest = null
            }
            presentation?.showNative()
            clearBase()
            finishPresentation()
        }

        private fun currentTarget(): BaseRequest? {
            if (downsampleFilter == DownsampleFilter.OFF) return null
            val dimensions = sourceSize ?: return null
            if (!image.isReady || image.width == 0 || image.height == 0 || stream == null) return null
            val scale = image.minScale
            return if (spec.scaleType == ScaleType.STRETCH) {
                BaseRequest(width, height, downsampleFilter)
            } else {
                BaseRequest((dimensions.width * scale).roundToInt(), (dimensions.height * scale).roundToInt(), downsampleFilter)
            }
        }

        private fun clearBase() {
            baseJob?.cancel()
            baseJob = null
            baseRequest = null
            base?.recycle()
            base = null
        }

        fun setActiveForBase(active: Boolean) {
            if (activeForBase == active) return
            activeForBase = active
            if (active) {
                scheduleBase()
            } else if (presentation == null || !presentation.waiting) {
                clearBase()
                image.invalidate()
            }
        }

        fun scheduleBase(resetFallback: Boolean = false) {
            if (resetFallback) {
                abandonedRequest = null
                pendingNativeFallback = false
            }
            if (downsampleFilter == DownsampleFilter.OFF) {
                abandonedRequest = null
                pendingNativeFallback = false
                if (base != null || baseRequest != null || presentation?.waiting == true || deferredLoaded != null) showNative()
                return
            }
            if (pendingNativeFallback) {
                showNative()
                return
            }
            if (!activeForBase && presentation == null) {
                if (base != null || baseJob != null || baseRequest != null) {
                    clearBase()
                    image.invalidate()
                }
                return
            }
            val target = currentTarget() ?: return
            if (target == abandonedRequest || baseRequest == target) return
            abandonedRequest = null
            removeCallbacks(showNativeAction)
            val initialFrame = presentation?.waiting == true
            if (!initialFrame && deferredLoaded != null) finishPresentation()
            baseJob?.cancel()
            if (initialFrame && baseRequest == null) postDelayed(baseTimeout, 1_200L)
            baseRequest = target
            if (base?.let { it.width != target.width || it.height != target.height } == true) {
                base?.recycle()
                base = null
                image.invalidate()
            }
            if (!PageResampler.supportsTarget(target.width, target.height)) {
                if (presentation != null) showNative()
                return
            }
            val region = sourceRegion
            val angle = rotation
            baseJob = scope.launch {
                var result: Bitmap? = null
                try {
                    store.open(book, page).use { input ->
                        withContext(tileDecodes) {
                            result = renderBase(
                                input, region, spec.cropBorders && region == null,
                                target.width, target.height, target.filter, angle,
                            )
                        }
                    }
                    if (baseRequest === target && result != null && (!initialFrame || presentation?.acceptResampled() != false)) {
                        base?.recycle()
                        base = result
                        result = null
                        finishPresentation()
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (_: Exception) {
                    // SSIV remains available if a display bitmap cannot be produced.
                } catch (_: LinkageError) {
                    // Also allow host-side viewer tests without the native decoder.
                } catch (_: OutOfMemoryError) {
                    // Keep the existing tiled rendering on memory pressure.
                } finally {
                    result?.recycle()
                    if (baseRequest === target && presentation?.waiting == true) showNative()
                }
            }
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
                    // A left/up drag exposes the physical right/bottom edge in either reading direction.
                    parent?.requestDisallowInterceptTouchEvent(canPan(vertical, delta < 0))
                }
            }
            return handled
        }

        fun panSide(right: Boolean): Boolean {
            if (!canPan(false, right)) return false
            val center = image.center ?: return false
            val distance = image.width / image.scale * if (right) 1 else -1
            val target = PointF(center.x + distance, center.y)
            if (instantTurns) image.setScaleAndCenter(image.scale, target)
            else image.animateCenter(target)?.withDuration(180)?.start()
            return true
        }

        fun canPan(vertical: Boolean, towardRightOrBottom: Boolean): Boolean {
            if (!image.isReady) return false
            image.getPanRemaining(remaining)
            return (if (vertical) {
                if (towardRightOrBottom) remaining.bottom else remaining.top
            } else if (towardRightOrBottom) remaining.right else remaining.left) > 2f
        }

        fun release() {
            removeCallbacks(baseTimeout)
            removeCallbacks(showNativeAction)
            pendingNativeFallback = false
            abandonedRequest = null
            deferredLoaded = null
            clearBase()
            sourceSize = null
            sourceRegion = null
            image.setOnImageEventListener(null)
            image.recycle()
            runCatching { stream?.close() }
            stream = null
        }
    }

    private companion object {
        val tileDecodes = Dispatchers.IO.limitedParallelism(2)
        val tileExecutor = tileDecodes.asExecutor()

        fun decodeResampledBase(
            input: InputStream,
            region: Rect?,
            cropBorders: Boolean,
            width: Int,
            height: Int,
            filter: DownsampleFilter,
            angle: Int,
        ): Bitmap? {
            val decoder = ImageDecoder.newInstance(input, cropBorders) ?: return null
            return try {
                val bounds = region ?: Rect(0, 0, decoder.width, decoder.height)
                val sample = PageResampler.decodeSample(bounds.width(), bounds.height())
                val decoded = decoder.decode(bounds, sample) ?: return null
                PageResampler.resizeDecoded(decoded, width, height, filter, angle)
            } finally {
                decoder.recycle()
            }
        }
    }
}

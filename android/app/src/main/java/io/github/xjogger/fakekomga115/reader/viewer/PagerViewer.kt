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
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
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
) : ReaderViewer {
    private val mode = spec.effectiveMode
    private var downsampleFilter = spec.downsampleFilter
    private val pager = ViewPager2(context)
    private val recycler = pager.getChildAt(0) as RecyclerView
    private var spreads = readerSpreads(pages, spec)
    private var focus = start
    private var focusHalf = PageHalf.FULL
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
                MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> transition = -1
                MotionEvent.ACTION_UP -> {
                    if (hitsActionAt(event.x, event.y)) suppressTap = true
                    val delta = (coordinate - down) * if (mode == ReadingMode.RIGHT_TO_LEFT) 1 else -1
                    if (!suppressTap && transition == pager.currentItem && abs(delta) > touchSlop * 4 &&
                        abs(delta) > abs(across - downAcross) &&
                        (spec.einkMode || (transition == 0 && delta < 0) || (transition == spreads.size + 1 && delta > 0))
                    ) {
                        if (spec.einkMode) {
                            val holder = currentPageHolder()
                            if (holder?.canPan(mode == ReadingMode.VERTICAL, coordinate < down) != true) {
                                suppressTap = true
                                move(delta > 0)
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
            if (!repaging) spreads.getOrNull(position - 1)?.let { spread ->
                if (focus !in spread.start..spread.end) focus = spread.start
                focusHalf = spread.half
                skippedTransition = null
            }
            if (!closed && !repaging) events.selected(spreads.getOrNull(position - 1)?.end)
            refreshLoading()
            pager.post {
                refreshLoading()
                publishPosition()
            }
        }

        override fun onPageScrollStateChanged(state: Int) {
            if (state == ViewPager2.SCROLL_STATE_IDLE) {
                if (regroup) requestRepage() else publishPosition()
            }
        }
    }

    init {
        pager.orientation = if (mode == ReadingMode.VERTICAL) ViewPager2.ORIENTATION_VERTICAL else ViewPager2.ORIENTATION_HORIZONTAL
        pager.layoutDirection = if (mode == ReadingMode.RIGHT_TO_LEFT) View.LAYOUT_DIRECTION_RTL else View.LAYOUT_DIRECTION_LTR
        pager.isUserInputEnabled = !spec.einkMode
        pager.offscreenPageLimit = 1
        (recycler.layoutManager as? LinearLayoutManager)?.isItemPrefetchEnabled = false
        recycler.itemAnimator = null
        pager.adapter = adapter
        pager.registerOnPageChangeCallback(callback)
        view.addView(pager, FrameLayout.LayoutParams(-1, -1))
        seek(start)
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
            events.viewed(spread.end, pageFinished = spec.finishesPage(spread.half))
        }
    }

    private fun refreshLoading() {
        for (index in 0 until recycler.childCount) {
            (recycler.getChildViewHolder(recycler.getChildAt(index)) as? PageHolder)?.updateLoading()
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
            else -> showFocus()
        }
        repaging = false
        events.selected(spreads.getOrNull(pager.currentItem - 1)?.end)
        recycler.post(::publishPosition)
    }

    override fun move(forward: Boolean) {
        val target = pager.currentItem + if (forward) 1 else -1
        val enteringTransition = target == 0 || target == spreads.size + 1
        if (target !in 0 until adapter.itemCount || (enteringTransition && skipsTransition(forward))) {
            events.transition(forward)
        } else {
            pager.setCurrentItem(target, spec.pageTransitions && !spec.einkMode)
            if (spec.einkMode) events.turned()
        }
    }

    override fun moveSide(right: Boolean) {
        if (!spec.einkMode && spec.navigateToPan && currentPageHolder()?.panSide(right) == true) return
        move(right != (mode == ReadingMode.RIGHT_TO_LEFT))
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
        pager.post(::publishPosition)
    }

    override fun updateTransitionAppearance() = recycler.updateTransitionAppearance()

    private inner class Pages : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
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
                        images.add(image)
                        row.addView(image, LinearLayout.LayoutParams(0, -1, 1f))
                        sizeSpread()
                        val region = if (value.half == PageHalf.FULL) null else {
                            val bounds = if (spec.cropBorders) store.croppedSize(book, page) else checkNotNull(sizes[index])
                            value.half.region(bounds.width, bounds.height)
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

        fun refreshResampling() = images.forEach { it.scheduleBase() }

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
        private var base: Bitmap? = null
        private var sourceSize: PageSize? = null
        private var sourceRegion: Rect? = null
        private var rotation = 0
        private val baseRect = RectF()
        private val origin = PointF()
        private val basePaint = Paint()

        private val image = object : SubsamplingScaleImageView(context) {
            override fun onDraw(canvas: Canvas) {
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
                    baseRect.set(left, top, left + bitmap.width / scaleX, top + bitmap.height / scaleY)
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
                    } catch (error: RuntimeException) {
                        val oom = error.cause as? OutOfMemoryError ?: throw error
                        post { if (stream === input) onError(oom) }
                    }
                }
            }
            image.setMinimumDpi(1)
            image.setMinimumTileDpi(180)
            image.setMaxTileSize(2048)
            image.setHardwareConfig(false)
            image.setCropBorders(spec.cropBorders)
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

                override fun onImageLoaded() = onLoaded()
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

        fun scheduleBase() {
            val dimensions = sourceSize ?: return
            if (!image.isReady || image.width == 0 || image.height == 0 || stream == null) return
            val scale = image.minScale
            val target = if (spec.scaleType == ScaleType.STRETCH) {
                BaseRequest(width, height, downsampleFilter)
            } else {
                BaseRequest((dimensions.width * scale).roundToInt(), (dimensions.height * scale).roundToInt(), downsampleFilter)
            }
            if (baseRequest == target) return
            baseJob?.cancel()
            baseRequest = target
            if (base?.let { it.width != target.width || it.height != target.height } == true) {
                base?.recycle()
                base = null
                image.invalidate()
            }
            if (!PageResampler.supportsTarget(target.width, target.height)) return
            val region = sourceRegion
            val angle = rotation
            baseJob = scope.launch {
                var result: Bitmap? = null
                try {
                    store.open(book, page).use { input ->
                        withContext(tileDecodes) {
                            val decoder = ImageDecoder.newInstance(input, spec.cropBorders) ?: return@withContext
                            try {
                                val bounds = region ?: Rect(0, 0, decoder.width, decoder.height)
                                val sample = PageResampler.decodeSample(bounds.width(), bounds.height())
                                val decoded = decoder.decode(bounds, sample) ?: return@withContext
                                result = PageResampler.resizeDecoded(decoded, target.width, target.height, target.filter, angle)
                            } finally {
                                decoder.recycle()
                            }
                        }
                    }
                    if (baseRequest == target && result != null) {
                        base?.recycle()
                        base = result
                        result = null
                        image.invalidate()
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
            image.animateCenter(PointF(center.x + distance, center.y))?.withDuration(180)?.start()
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
            baseJob?.cancel()
            baseJob = null
            baseRequest = null
            sourceSize = null
            sourceRegion = null
            base?.recycle()
            base = null
            image.setOnImageEventListener(null)
            image.recycle()
            runCatching { stream?.close() }
            stream = null
        }
    }

    private companion object {
        val tileDecodes = Dispatchers.IO.limitedParallelism(2)
        val tileExecutor = tileDecodes.asExecutor()
    }
}

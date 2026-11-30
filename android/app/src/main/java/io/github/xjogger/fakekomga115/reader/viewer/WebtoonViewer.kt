// SPDX-License-Identifier: Apache-2.0
// Recycler layout, zoom and strip rendering adapted from Mihon v0.21.3.
package io.github.xjogger.fakekomga115.reader.viewer

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.xjogger.fakekomga115.reader.data.PageHalf
import io.github.xjogger.fakekomga115.reader.data.PageSize
import io.github.xjogger.fakekomga115.reader.data.ReaderBook
import io.github.xjogger.fakekomga115.reader.data.ReaderPage
import io.github.xjogger.fakekomga115.reader.data.ReaderPageStore
import io.github.xjogger.fakekomga115.reader.model.ReadingMode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import tachiyomi.decoder.ImageDecoder
import java.io.IOException
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt

private data class StripPage(val page: ReaderPage, val half: PageHalf = PageHalf.FULL)

private data class StripRegion(val bounds: Rect, val rotation: Int) {
    val size = if (rotation == 0) PageSize(bounds.width(), bounds.height())
    else PageSize(bounds.height(), bounds.width())

    fun decode(source: ImageDecoder, start: Int, end: Int, sample: Int): Bitmap {
        val region = when (rotation) {
            90 -> Rect(bounds.left + start, bounds.top, bounds.left + end, bounds.bottom)
            270 -> Rect(bounds.right - end, bounds.top, bounds.right - start, bounds.bottom)
            else -> Rect(bounds.left, bounds.top + start, bounds.right, bounds.top + end)
        }
        val bitmap = source.decode(region, sample) ?: throw IOException("Unable to decode strip")
        if (rotation == 0) return bitmap
        var rotated: Bitmap? = null
        try {
            return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, Matrix().apply {
                setRotate(rotation.toFloat())
            }, false).also { rotated = it }
        } finally {
            if (rotated !== bitmap) bitmap.recycle()
        }
    }
}

internal class WebtoonViewer(
    context: Context,
    private val scope: CoroutineScope,
    private val store: ReaderPageStore,
    private val book: ReaderBook,
    private val pages: List<ReaderPage>,
    private val spec: ViewerSpec,
    private val events: ViewerEvents,
    start: Int,
) : ReaderViewer {
    private val layout = WebtoonLayoutManager(context)
    private var strips = buildStrips()
    private val sizes = mutableMapOf<StripPage, PageSize>()
    private val adapter = Pages()
    private var closed = false
    private var repageScheduled = false
    private var skipScheduled = false
    private var skippedTransition: Boolean? = null
    private var lastColor: Int? = null
    private val recycler = WebtoonRecyclerView(
        context, layout, spec, events, ::updateViewport, ::isErrorOverlayAt, ::longPressTarget, ::swipePastEdge,
    )
    override val view: View get() = recycler

    init {
        recycler.list.adapter = adapter
        if (spec.effectiveMode == ReadingMode.CONTINUOUS_VERTICAL) {
            recycler.list.addItemDecoration(object : RecyclerView.ItemDecoration() {
                override fun getItemOffsets(outRect: Rect, view: View, parent: RecyclerView, state: RecyclerView.State) {
                    val position = parent.getChildAdapterPosition(view)
                    if (position in 1 until strips.size) outRect.bottom = context.dp(16)
                }
            })
        }
        seek(start)
    }

    private fun buildStrips(): List<StripPage> = buildList {
        val halves = spec.pageHalves()
        for (page in pages) {
            if (spec.dualPageSplit && page.size?.wide == true) {
                halves.forEach { add(StripPage(page, it)) }
            } else {
                add(StripPage(page))
            }
        }
    }

    private fun requestRepage() {
        if (repageScheduled) return
        repageScheduled = true
        recycler.post {
            repageScheduled = false
            if (closed) return@post
            val next = buildStrips()
            if (next == strips) return@post
            val first = layout.findFirstVisibleItemPosition()
            val anchor = strips.getOrNull(first - 1)
            // A newly split page must begin on its first half when it is the viewport anchor.
            val top = layout.findViewByPosition(first)?.top ?: 0
            val exact = next.indexOf(anchor)
            val position = when {
                first == strips.size + 1 -> next.size + 1
                exact >= 0 -> exact + 1
                anchor != null -> next.indexOfFirst { it.page == anchor.page } + 1
                else -> 0
            }
            strips = next
            adapter.notifyDataSetChanged()
            layout.scrollToPositionWithOffset(position, if (anchor != null && exact < 0) maxOf(0, top) else top)
        }
    }

    override fun move(forward: Boolean) {
        val direction = if (forward) 1 else -1
        val list = recycler.list
        if (!list.canScrollVertically(direction) || (skipsTransition(forward) && seesTransition(forward))) {
            events.transition(forward)
            return
        }
        val distance = direction * (recycler.height * .85f).roundToInt()
        if (spec.pageTransitions) list.smoothScrollBy(0, distance) else list.scrollBy(0, distance)
    }

    override fun moveSide(right: Boolean) = move(right)

    override fun seek(page: Int) {
        if (pages.isEmpty()) return
        val number = page.coerceIn(1, pages.size)
        val position = strips.indexOfFirst { it.page.number == number }
        if (position >= 0) layout.scrollToPositionWithOffset(position + 1, 0)
    }

    override fun recycle() {
        closed = true
        recycler.list.adapter = null
    }

    override fun refreshTransitions() {
        adapter.notifyItemChanged(0)
        adapter.notifyItemChanged(adapter.itemCount - 1)
        scheduleChapterJump()
    }

    override fun updateTransitionAppearance() = recycler.list.updateTransitionAppearance()

    private fun skipsTransition(forward: Boolean): Boolean =
        !spec.alwaysShowChapterTransition && events.transitionInfo(forward).adjacentTitle != null

    private fun transitionView(forward: Boolean): View? =
        layout.findViewByPosition(if (forward) strips.size + 1 else 0)

    private fun seesTransition(forward: Boolean): Boolean {
        val row = transitionView(forward) ?: return false
        return row.bottom > 0 && row.top < recycler.height
    }

    private fun swipePastEdge(forward: Boolean) {
        val skip = skipsTransition(forward)
        if (skip && !seesTransition(forward)) return
        if (!skip && recycler.list.canScrollVertically(if (forward) 1 else -1)) return
        skippedTransition = forward
        events.transition(forward)
    }

    private fun scheduleChapterJump() {
        if (spec.alwaysShowChapterTransition || skipScheduled) return
        skipScheduled = true
        recycler.post {
            skipScheduled = false
            if (closed || recycler.list.scrollState != RecyclerView.SCROLL_STATE_IDLE) return@post
            val forward = when {
                !recycler.list.canScrollVertically(1) && seesTransition(true) -> true
                !recycler.list.canScrollVertically(-1) && seesTransition(false) -> false
                else -> {
                    skippedTransition = null
                    return@post
                }
            }
            if (skippedTransition != forward && skipsTransition(forward)) {
                skippedTransition = forward
                events.transition(forward)
            }
        }
    }

    private fun updateViewport() {
        if (closed) return
        val visible = Rect()
        var primary: StripHolder? = null
        var primaryHeight = 0
        val list = recycler.list
        for (i in 0 until list.childCount) {
            val child = list.getChildAt(i)
            if (child is ReaderTransitionView && recycler.height > 0 && child.minimumHeight != recycler.height) {
                child.minimumHeight = recycler.height
            }
            val holder = list.getChildViewHolder(child) as? StripHolder ?: continue
            val onScreen = holder.image.getLocalVisibleRect(visible)
            holder.image.showRegion(if (onScreen) visible else null)
            if (onScreen && visible.height() >= primaryHeight) {
                primaryHeight = visible.height()
                primary = holder
            }
        }
        primary?.let {
            it.failure?.let(events::pageError)
            if (it.ready) {
                it.edgeColor?.takeIf { color -> color != lastColor }?.let { color ->
                    lastColor = color
                    events.pageBackgroundDetected(color)
                }
                it.strip?.let { strip ->
                    events.viewed(strip.page.number, pageFinished = spec.finishesPage(strip.half))
                }
            }
        }
        scheduleChapterJump()
    }

    private fun longPressTarget(x: Float, y: Float): LongPressPageTarget? {
        val holder = holderAt(x, y) ?: return null
        return holder.strip?.let { LongPressPageTarget(it.page.number, half = it.half) }
    }

    private fun holderAt(x: Float, y: Float): StripHolder? {
        val list = recycler.list
        val child = list.findChildViewUnder(x - list.translationX, y) ?: return null
        return list.getChildViewHolder(child) as? StripHolder
    }

    private fun isErrorOverlayAt(x: Float, y: Float): Boolean = holderAt(x, y)?.hitsError(recycler, x, y) == true

    private inner class Pages : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        override fun getItemCount() = strips.size + 2

        override fun getItemViewType(position: Int) = if (position == 0 || position == itemCount - 1) 1 else 0

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            if (viewType == 0) return StripHolder(parent.context)
            return object : RecyclerView.ViewHolder(ReaderTransitionView(parent.context, events).apply {
                minimumHeight = recycler.height.coerceAtLeast(context.dp(200))
                layoutParams = RecyclerView.LayoutParams(-1, -2)
            }) {}
        }

        override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
            if (holder is StripHolder) holder.bind(strips[position - 1])
            else (holder.itemView as ReaderTransitionView).apply {
                minimumHeight = recycler.height.coerceAtLeast(context.dp(200))
                bind(position != 0, spec.alwaysShowChapterTransition)
            }
        }

        override fun onViewAttachedToWindow(holder: RecyclerView.ViewHolder) {
            (holder as? StripHolder)?.load()
            recycler.post { updateViewport() }
        }

        override fun onViewDetachedFromWindow(holder: RecyclerView.ViewHolder) {
            (holder as? StripHolder)?.release()
        }

        override fun onViewRecycled(holder: RecyclerView.ViewHolder) {
            (holder as? StripHolder)?.release()
        }
    }

    private inner class StripHolder(context: Context) : RecyclerView.ViewHolder(FrameLayout(context)) {
        private val frame = itemView as FrameLayout
        val image = StripImageView(context)
        private val loading = ProgressBar(context)
        private val error = TextView(context).apply {
            gravity = Gravity.CENTER
            text = "无法加载此页，点击重试"
            setTextColor(Color.WHITE)
            setBackgroundColor(0xDD202020.toInt())
            setPadding(context.dp(16), context.dp(16), context.dp(16), context.dp(16))
            setOnClickListener {
                release()
                load()
                recycler.post { updateViewport() }
            }
        }
        var strip: StripPage? = null
            private set
        var edgeColor: Int? = null
            private set
        var ready = false
            private set
        var failure: Throwable? = null
            private set
        private var job: Job? = null
        private var requests: Channel<Unit>? = null

        init {
            frame.layoutParams = RecyclerView.LayoutParams(-1, -2)
            frame.addView(image, FrameLayout.LayoutParams(-1, -2))
            frame.addView(loading, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
            frame.addView(error, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL))
        }

        fun bind(value: StripPage) {
            release()
            strip = value
            val original = value.page.size
            val estimated = original?.let {
                val bounds = value.half.region(it.width, it.height)
                val rotate = spec.dualPageRotateToFit && !spec.dualPageSplit && it.wide
                if (rotate) PageSize(bounds.height(), bounds.width()) else PageSize(bounds.width(), bounds.height())
            }
            image.setSize(sizes[value] ?: estimated)
            if (frame.isAttachedToWindow) load()
        }

        fun load() {
            val current = strip ?: return
            val page = current.page
            if (job != null || closed) return
            error.visibility = View.GONE
            loading.visibility = View.VISIBLE
            val demand = Channel<Unit>(Channel.CONFLATED)
            requests = demand
            image.onRegionChanged = { demand.trySend(Unit) }
            job = scope.launch {
                var decoder: ImageDecoder? = null
                try {
                    val original = if (spec.dualPageSplit || spec.dualPageRotateToFit) store.size(book, page) else page.size
                    if (spec.dualPageSplit && current.half == PageHalf.FULL && original?.wide == true) {
                        requestRepage()
                        return@launch
                    }
                    store.read(book, page) { stream ->
                        decoder = ImageDecoder.newInstance(stream, spec.cropBorders)
                    }
                    val source = decoder ?: throw IOException("Unsupported image format")
                    val rotation = when {
                        !spec.dualPageRotateToFit || spec.dualPageSplit || original?.wide != true -> 0
                        spec.dualPageRotateToFitInvert -> 270
                        else -> 90
                    }
                    val region = StripRegion(current.half.region(source.width, source.height), rotation)
                    val size = region.size
                    if (size.width <= 0 || size.height <= 0) throw IOException("Invalid image dimensions")
                    sizes[current] = size
                    image.setSize(size)
                    if (frame.isAttachedToWindow) {
                        updateViewport()
                        if (image.plan() == null) recycler.post { updateViewport() }
                    }
                    demand.trySend(Unit)
                    for (change in demand) {
                        val plan = image.plan() ?: continue
                        image.retain(plan)
                        for (index in plan.indices) {
                            if (image.has(index, plan)) continue
                            var bitmap: Bitmap? = null
                            try {
                                withContext(decodes) {
                                    val start = index * plan.stride
                                    val end = plan.endOf(index, size.height)
                                    bitmap = region.decode(source, start, end, plan.sample)
                                }
                                if (!image.accepts(index, plan)) break
                                image.put(index, plan, checkNotNull(bitmap))
                                bitmap = null
                                if (!ready) {
                                    ready = true
                                    loading.visibility = View.GONE
                                    updateViewport()
                                    if (spec.autoBackground) launch {
                                        edgeColor = try {
                                            store.edgeColor(book, page, current.half, spec.cropBorders)
                                        } catch (cancel: CancellationException) {
                                            throw cancel
                                        } catch (_: Exception) {
                                            null
                                        } catch (_: LinkageError) {
                                            null
                                        }
                                        updateViewport()
                                    }
                                }
                            } finally {
                                bitmap?.recycle()
                            }
                        }
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (problem: Exception) {
                    fail(problem)
                } catch (problem: LinkageError) {
                    fail(problem)
                } finally {
                    decoder?.recycle()
                }
            }
            if (frame.isAttachedToWindow) recycler.post { updateViewport() }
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

        private fun fail(problem: Throwable) {
            ready = false
            failure = problem
            loading.visibility = View.GONE
            error.visibility = View.VISIBLE
            updateViewport()
        }

        fun release() {
            job?.cancel()
            job = null
            requests?.close()
            requests = null
            image.onRegionChanged = null
            image.clear()
            ready = false
            edgeColor = null
            failure = null
        }
    }

    companion object {
        private val decodes = Dispatchers.IO.limitedParallelism(2)
    }
}

private class WebtoonLayoutManager(context: Context) : LinearLayoutManager(context) {
    init {
        isItemPrefetchEnabled = false
    }

    override fun calculateExtraLayoutSpace(state: RecyclerView.State, extraLayoutSpace: IntArray) {
        extraLayoutSpace[0] = 0
        extraLayoutSpace[1] = 0
    }

    override fun supportsPredictiveItemAnimations() = false
}

private class WebtoonRecyclerView(
    context: Context,
    private val layout: WebtoonLayoutManager,
    private val spec: ViewerSpec,
    private val events: ViewerEvents,
    private val changed: () -> Unit,
    private val isErrorOverlayAt: (Float, Float) -> Boolean,
    private val longPressTarget: (Float, Float) -> LongPressPageTarget?,
    private val swipePastEdge: (Boolean) -> Unit,
) : FrameLayout(context) {
    val list = RecyclerView(context).apply {
        layoutManager = layout
        setItemViewCacheSize(0)
        itemAnimator = null
        overScrollMode = OVER_SCROLL_NEVER
        addOnScrollListener(object : RecyclerView.OnScrollListener() {
            override fun onScrolled(recyclerView: RecyclerView, dx: Int, dy: Int) = changed()
            override fun onScrollStateChanged(recyclerView: RecyclerView, newState: Int) = changed()
        })
    }
    private var scale = 1f
    private var offset = 0f
    private var downX = 0f
    private var downY = 0f
    private var lastX = 0f
    private var panning = false
    private var scaling = false
    private var atStart = false
    private var atEnd = false
    private var suppressTap = false
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val fingers = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
            scaling = true
            list.stopScroll()
            return true
        }

        override fun onScale(detector: ScaleGestureDetector): Boolean {
            zoom(scale * detector.scaleFactor, detector.focusX, detector.focusY)
            return true
        }
    }).apply { isQuickScaleEnabled = false }

    private val taps = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent) = true

        override fun onLongPress(e: MotionEvent) {
            if (!isAttachedToWindow || suppressTap || isErrorOverlayAt(e.x, e.y)) return
            val target = longPressTarget(e.x, e.y) ?: return
            suppressTap = true
            events.longPress(target)
        }

        override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
            val child = list.findChildViewUnder(e.x - offset, e.y)
            if (isAttachedToWindow && child !is ReaderTransitionView && !suppressTap &&
                !isErrorOverlayAt(e.x, e.y) && width > 0 && height > 0
            ) {
                events.tap(e.x / width, e.y / height)
            }
            return true
        }

        override fun onDoubleTap(e: MotionEvent): Boolean {
            if (!spec.webtoonDoubleTapZoom || suppressTap) return false
            zoom(if (scale == 1f) 2f else 1f, e.x, e.y)
            return true
        }
    })

    init {
        addView(list, LayoutParams(-1, -1))
    }

    override fun onLayout(changedBounds: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changedBounds, left, top, right, bottom)
        changed()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (oldw != w) resizeList()
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        val wasGesturing = scaling || panning
        fingers.onTouchEvent(event)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                scaling = false
                panning = false
                suppressTap = isErrorOverlayAt(event.x, event.y)
                downX = event.x
                downY = event.y
                lastX = downX
                atStart = atChapterEdge(forward = false)
                atEnd = atChapterEdge(forward = true)
            }
            MotionEvent.ACTION_POINTER_DOWN -> scaling = true
            MotionEvent.ACTION_MOVE -> if (!scaling && scale > 1f) {
                val dx = event.x - downX
                val dy = event.y - downY
                if (panning || (abs(dx) > slop && abs(dx) > abs(dy))) {
                    panning = true
                    panTo(offset + event.x - lastX)
                    lastX = event.x
                }
            }
            MotionEvent.ACTION_UP -> {
                if (isErrorOverlayAt(event.x, event.y)) suppressTap = true
                if (!wasGesturing && !suppressTap) {
                    val dy = event.y - downY
                    if (abs(dy) > abs(event.x - downX) && abs(dy) > slop * 4 &&
                        ((atStart && dy > 0) || (atEnd && dy < 0))
                    ) {
                        suppressTap = true
                        swipePastEdge(dy < 0)
                    }
                }
            }
        }
        if (scaling || panning) {
            if (!wasGesturing) {
                val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
                super.dispatchTouchEvent(cancel)
                taps.onTouchEvent(cancel)
                cancel.recycle()
            }
            return true
        }
        taps.onTouchEvent(event)
        super.dispatchTouchEvent(event)
        return true
    }

    private fun atChapterEdge(forward: Boolean): Boolean {
        val position = if (forward) (list.adapter?.itemCount ?: 0) - 1 else 0
        val row = layout.findViewByPosition(position) ?: return false
        if (row.bottom <= 0 || row.top >= height) return false
        return !list.canScrollVertically(if (forward) 1 else -1) ||
            (!spec.alwaysShowChapterTransition && events.transitionInfo(forward).adjacentTitle != null)
    }

    private fun zoom(target: Float, x: Float, y: Float) {
        val minimum = if (spec.webtoonDisableZoomOut) 1f else .5f
        val next = target.coerceIn(minimum, 3f)
        if (next == scale || width == 0) return
        val factor = next / scale
        val row = list.findChildViewUnder((x - offset).coerceIn(0f, list.width.toFloat()), y)
        val position = row?.let(list::getChildAdapterPosition) ?: RecyclerView.NO_POSITION
        val top = row?.let { (y - (y - it.top) * factor).roundToInt() } ?: 0
        scale = next
        resizeList()
        panTo(x - (x - offset) * factor)
        if (position != RecyclerView.NO_POSITION) layout.scrollToPositionWithOffset(position, top)
    }

    private fun resizeList() {
        val listWidth = (width * scale).roundToInt()
        list.layoutParams = LayoutParams(if (scale == 1f) -1 else listWidth, -1)
        val padding = (listWidth * (spec.webtoonSidePadding.coerceIn(0, 25) / 100f)).roundToInt()
        list.setPadding(padding, 0, padding, 0)
        panTo(offset)
    }

    private fun panTo(value: Float) {
        offset = if (scale < 1f) width * (1f - scale) / 2f else value.coerceIn(width * (1f - scale), 0f)
        list.translationX = offset
        changed()
    }
}

/** Decodes only the strips that intersect the viewport and keeps their GPU textures small. */
private class StripImageView(context: Context) : View(context) {
    data class Plan(val sample: Int, val stride: Int, val lastStrip: Int, val indices: IntRange) {
        fun endOf(index: Int, imageHeight: Int) = if (index == lastStrip) imageHeight else (index + 1) * stride
    }

    var onRegionChanged: (() -> Unit)? = null
    private var imageSize: PageSize? = null
    private var top = 0
    private var bottom = 0
    private var lastPlan: Plan? = null
    private val bitmaps = linkedMapOf<Int, Bitmap>()
    private val destination = Rect()
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG)

    fun setSize(size: PageSize?) {
        if (imageSize != size) {
            imageSize = size
            requestLayout()
        }
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        val height = (width * (imageSize?.ratio ?: 1.4f)).roundToInt().coerceIn(1, 1_000_000)
        setMeasuredDimension(width, height)
    }

    fun showRegion(rect: Rect?) {
        top = rect?.top ?: 0
        bottom = rect?.bottom ?: 0
        val latest = plan()
        if (latest == null) {
            clearTiles()
        } else if (latest != lastPlan) {
            retain(latest)
            onRegionChanged?.invoke()
        }
    }

    fun plan(): Plan? {
        val size = imageSize ?: return null
        if (bottom <= top || width == 0 || height == 0) return null
        val goalWidth = width.coerceAtMost(2048)
        var sample = 1
        while (size.width / sample / 2 >= goalWidth && size.height / sample >= 2) sample *= 2
        val outWidth = ceil(size.width.toDouble() / sample).toInt()
        // Make tall strips thin enough to fit the memory budget even when zoomed in.
        val rows = (768_000 / outWidth).coerceIn(32, 512)
        val stride = rows * sample
        val imageTop = top.toLong() * size.height / height
        val imageBottom = (bottom.toLong() * size.height + height - 1) / height
        val tail = size.height % stride
        val lastStrip = (size.height - if (tail in 1 until sample) tail + 1 else 1) / stride
        val first = (imageTop / stride).toInt().coerceIn(0, lastStrip)
        val last = ((imageBottom - 1).coerceAtLeast(0) / stride).toInt().coerceIn(first, lastStrip)
        return Plan(sample, stride, lastStrip, first..last)
    }

    fun retain(plan: Plan) {
        if (lastPlan?.sample != plan.sample || lastPlan?.stride != plan.stride) clearTiles()
        val iterator = bitmaps.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if (entry.key !in plan.indices) {
                entry.value.recycle()
                iterator.remove()
            }
        }
        lastPlan = plan
        invalidate()
    }

    fun accepts(index: Int, plan: Plan): Boolean {
        val now = lastPlan ?: return false
        return now.sample == plan.sample && now.stride == plan.stride && index in now.indices
    }

    fun has(index: Int, plan: Plan) = accepts(index, plan) && bitmaps.containsKey(index)

    fun put(index: Int, plan: Plan, bitmap: Bitmap) {
        if (accepts(index, plan)) {
            bitmaps.put(index, bitmap)?.recycle()
            invalidate()
        } else {
            bitmap.recycle()
        }
    }

    override fun onDraw(canvas: Canvas) {
        val size = imageSize ?: return
        val plan = lastPlan ?: return
        bitmaps.forEach { (index, bitmap) ->
            val start = index.toLong() * plan.stride
            val end = plan.endOf(index, size.height).toLong()
            destination.set(0, (start * height / size.height).toInt(), width, (end * height / size.height).toInt())
            canvas.drawBitmap(bitmap, null, destination, paint)
        }
    }

    fun clear() {
        top = 0
        bottom = 0
        clearTiles()
    }

    private fun clearTiles() {
        bitmaps.values.forEach(Bitmap::recycle)
        bitmaps.clear()
        lastPlan = null
        invalidate()
    }
}

package io.github.xjogger.fakekomga115.reader.viewer

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import io.github.xjogger.fakekomga115.reader.data.BookLoadStatus
import io.github.xjogger.fakekomga115.reader.data.PageTransfer
import io.github.xjogger.fakekomga115.reader.data.ReaderBook
import io.github.xjogger.fakekomga115.reader.data.ReaderPage
import io.github.xjogger.fakekomga115.reader.data.ReaderPageStore
import io.github.xjogger.fakekomga115.reader.data.loadProgressDisplay
import io.github.xjogger.fakekomga115.reader.data.pollLoadStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

/** The holder supplies the visible demand. Hiding or detaching the view also stops its polling. */
internal class PageLoadingView(
    context: Context,
    private val scope: CoroutineScope,
    private val store: ReaderPageStore,
    private val book: ReaderBook,
) : LinearLayout(context) {
    private val details = LinearLayout(context).apply {
        orientation = VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        setPadding(context.dp(10), context.dp(6), context.dp(10), context.dp(6))
        background = GradientDrawable().apply {
            setColor(0xF01C1C1C.toInt())
            cornerRadius = context.dp(8).toFloat()
        }
        visibility = GONE
    }
    private val caption = TextView(context).apply {
        gravity = Gravity.CENTER
        setTextColor(Color.WHITE)
        textSize = 12f
        maxWidth = context.dp(216)
    }
    private val track = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
        max = 1000
        progressTintList = ColorStateList.valueOf(Color.WHITE)
        progressBackgroundTintList = ColorStateList.valueOf(0xFF707070.toInt())
        indeterminateTintList = ColorStateList.valueOf(Color.WHITE)
    }
    private var page: ReaderPage? = null
    private var polling: Job? = null
    private var visible = false

    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        addView(ProgressBar(context), LayoutParams(context.dp(40), context.dp(40)))
        details.addView(caption, LayoutParams(-2, -2))
        details.addView(track, LayoutParams(context.dp(132), context.dp(4)).apply { topMargin = context.dp(5) })
        addView(details, LayoutParams(-2, -2).apply { topMargin = context.dp(6) })
    }

    fun observe(next: ReaderPage?) {
        if (page === next) return
        stop()
        page = next
        start()
    }

    override fun onVisibilityAggregated(isVisible: Boolean) {
        super.onVisibilityAggregated(isVisible)
        visible = isVisible
        if (visible) start() else stop()
    }

    override fun onDetachedFromWindow() {
        visible = false
        stop()
        super.onDetachedFromWindow()
    }

    private fun start() {
        val current = page ?: return
        if (!visible || polling != null) return
        val started = SystemClock.elapsedRealtime()
        polling = scope.launch {
            coroutineScope {
                var server: BookLoadStatus? = null
                var transferJob: Job? = null
                var transfer: PageTransfer? = null
                fun display() {
                    current.transfer.value?.let { transfer = it }
                    val progress = loadProgressDisplay(
                        "正在加载漫画页面…", server, SystemClock.elapsedRealtime() - started, transfer,
                    )
                    caption.text = listOfNotNull(
                        progress.provider, progress.message,
                        listOfNotNull(progress.bytes, progress.context).joinToString(" · "),
                    ).joinToString("\n")
                    val fraction = progress.fraction
                    track.isIndeterminate = fraction == null
                    if (fraction != null) track.progress = (fraction * track.max).toInt()
                    details.visibility = View.VISIBLE
                }
                pollLoadStatus({ store.loadStatus(book, current) }) {
                    // Keep the last active stage during the transition to HTTP response bytes.
                    if (it?.active == true) server = it
                    display()
                    if (transferJob == null) transferJob = launch { current.transfer.collect { display() } }
                }
            }
        }
    }

    private fun stop() {
        polling?.cancel()
        polling = null
        if (details.visibility != GONE) details.visibility = GONE
    }
}

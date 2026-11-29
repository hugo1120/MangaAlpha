package io.github.xjogger.fakekomga115

import android.content.Context
import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

internal interface ReaderViewer {
    val view: View
    fun move(forward: Boolean)
    fun seek(page: Int)
    fun refreshTransitions()
    fun recycle()
}

internal interface ViewerEvents {
    fun viewed(page: Int)
    fun tap(x: Float, y: Float)
    fun toggleControls()
    fun pageError(error: Throwable)
    fun transition(forward: Boolean)
    fun transitionText(forward: Boolean): String?
}

internal fun Context.dp(value: Int): Int = (resources.displayMetrics.density * value + .5f).toInt()

internal class ReaderTransition(context: Context, private val events: ViewerEvents) : LinearLayout(context) {
    private val label = TextView(context).apply { gravity = Gravity.CENTER }
    private val action = Button(context)

    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER
        setPadding(context.dp(24), context.dp(16), context.dp(24), context.dp(16))
        addView(label)
        addView(action)
        setOnClickListener { events.toggleControls() }
    }

    fun bind(forward: Boolean) {
        val title = events.transitionText(forward)
        label.text = title ?: if (forward) "已到最后一卷" else "已到第一卷"
        label.setTextColor(Color.WHITE)
        label.setBackgroundColor(0xDD202020.toInt())
        label.setPadding(context.dp(12), context.dp(6), context.dp(12), context.dp(6))
        action.text = if (forward) "阅读下一卷" else "阅读上一卷"
        action.visibility = if (title == null) GONE else VISIBLE
        action.setOnClickListener { events.transition(forward) }
    }
}

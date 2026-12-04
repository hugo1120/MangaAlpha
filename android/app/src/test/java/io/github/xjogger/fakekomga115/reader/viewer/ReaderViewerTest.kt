package io.github.xjogger.fakekomga115.reader.viewer

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.PointF
import android.graphics.Rect
import android.os.Looper
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.viewpager2.widget.ViewPager2
import com.davemorrissey.labs.subscaleview.ImageSource
import com.davemorrissey.labs.subscaleview.SubsamplingScaleImageView
import io.github.xjogger.fakekomga115.reader.data.PageSize
import io.github.xjogger.fakekomga115.reader.data.ReaderBook
import io.github.xjogger.fakekomga115.reader.data.ReaderPage
import io.github.xjogger.fakekomga115.reader.data.ReaderPageStore
import io.github.xjogger.fakekomga115.reader.model.ReaderConfigSnapshot
import io.github.xjogger.fakekomga115.reader.model.ReadingMode
import io.github.xjogger.fakekomga115.reader.model.ScaleType
import io.github.xjogger.fakekomga115.reader.model.TapAction
import io.github.xjogger.fakekomga115.reader.model.TapInvert
import io.github.xjogger.fakekomga115.reader.model.TapLayout
import io.github.xjogger.fakekomga115.reader.model.ZoomStart
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.roundToInt
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w393dp-h820dp-mdpi")
class ReaderViewerTest {
    @get:Rule val temporary = TemporaryFolder()

    @Test
    fun webtoonMovesBy85PercentAndClampsAtBothChapterEdges() {
        assertEquals(850, webtoonStepDelta(1000, forward = true))
        assertEquals(-850, webtoonStepDelta(1000, forward = false))
        assertEquals(851, webtoonStepDelta(1001, forward = true))
        assertEquals(37, webtoonStepDelta(1000, forward = true, remainingPixels = 37))
        assertEquals(-42, webtoonStepDelta(1000, forward = false, remainingPixels = 42))
        assertEquals(0, webtoonStepDelta(1000, forward = true, remainingPixels = 0))
        assertEquals(0, webtoonStepDelta(1000, forward = false, remainingPixels = -2))
        assertEquals(0, webtoonStepDelta(0, forward = true))
    }

    @Test
    fun einkWebtoonStepsImmediatelyAndTurnsChapterAfterTheClampedStep() {
        withViewer(ReadingMode.WEBTOON, page = ReaderPage(1, PageSize(100, 3500)), einkMode = true) { viewer, events, _ ->
            val list = (viewer.view as ViewGroup).getChildAt(0) as RecyclerView
            val strip = checkNotNull(row(viewer, 1))
            val start = strip.top
            val step = (list.height * .85f).roundToInt()
            viewer.move(true)
            assertEquals(start - step, strip.top)
            assertEquals(RecyclerView.SCROLL_STATE_IDLE, list.scrollState)
            assertEquals(1, events.turns)
            viewer.move(false)
            assertEquals(start, strip.top)

            showTransition(viewer, forward = true)
            val transition = checkNotNull(row(viewer, 2))
            list.scrollBy(0, transition.bottom - list.height - 40)
            assertEquals(40, transition.bottom - list.height)
            viewer.move(true)
            assertEquals(list.height, transition.bottom)
            assertTrue(events.advances.isEmpty())
            viewer.move(true)
            assertEquals(listOf(true), events.advances)
        }
    }

    @Test
    fun hardwareKeyMappingRespectsReadingDirectionAndVolumePreference() {
        val ltr = ReadingMode.LEFT_TO_RIGHT
        val rtl = ReadingMode.RIGHT_TO_LEFT
        val webtoon = ReadingMode.WEBTOON
        fun direction(key: Int, mode: ReadingMode, eink: Boolean = true, volume: Boolean = false, invert: Boolean = false) =
            readerKeyDirection(key, mode, eink, volume, invert)

        for (mode in listOf(ltr, rtl, webtoon)) {
            for (key in listOf(KeyEvent.KEYCODE_PAGE_DOWN, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_VOLUME_DOWN)) {
                assertEquals(true, direction(key, mode))
            }
            for (key in listOf(KeyEvent.KEYCODE_PAGE_UP, KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_VOLUME_UP)) {
                assertEquals(false, direction(key, mode))
            }
            assertEquals(mode != rtl, direction(KeyEvent.KEYCODE_DPAD_RIGHT, mode, eink = false))
            assertEquals(mode == rtl, direction(KeyEvent.KEYCODE_DPAD_LEFT, mode, eink = false))
        }
        assertNull(direction(KeyEvent.KEYCODE_VOLUME_DOWN, ltr, eink = false))
        assertEquals(false, direction(KeyEvent.KEYCODE_VOLUME_UP, ltr, eink = false, volume = true))
        assertEquals(true, direction(KeyEvent.KEYCODE_VOLUME_UP, rtl, invert = true))
        assertEquals(true, direction(KeyEvent.KEYCODE_PAGE_DOWN, rtl, eink = false))
        assertEquals(false, direction(KeyEvent.KEYCODE_PAGE_UP, rtl, eink = false))
    }

    @Test
    fun horizontalSwipesAndDefaultTapsFollowReadingDirection() {
        val pages = (1..2).map { ReaderPage(it, null) }
        for (rtl in listOf(false, true)) {
            val mode = if (rtl) ReadingMode.RIGHT_TO_LEFT else ReadingMode.LEFT_TO_RIGHT
            for (eink in listOf(false, true)) {
                withViewer(mode, einkMode = eink, pages = pages) { viewer, events, _ ->
                    val pager = (viewer.view as ViewGroup).getChildAt(0) as ViewPager2
                    assertEquals(View.LAYOUT_DIRECTION_LTR, viewer.view.layoutDirection)
                    assertEquals(if (rtl) View.LAYOUT_DIRECTION_RTL else View.LAYOUT_DIRECTION_LTR, pager.layoutDirection)
                    swipe(viewer.view, right = rtl, settle = !eink)
                    assertEquals(2, events.selectedPage)
                    assertEquals(ViewPager2.SCROLL_STATE_IDLE, pager.scrollState)
                    swipe(viewer.view, right = !rtl, settle = !eink)
                    assertEquals(1, events.selectedPage)
                    assertEquals(ViewPager2.SCROLL_STATE_IDLE, pager.scrollState)

                    tap(viewer.view, if (rtl) .1f else .9f, .15f)
                    assertEquals(2, events.selectedPage)
                    tap(viewer.view, if (rtl) .9f else .1f, .15f)
                    assertEquals(1, events.selectedPage)
                }
            }
        }
    }

    @Test
    fun zoomedWidePagePansAndHandsOffTheSameSwipeAtEitherPhysicalEdge() {
        for (rtl in listOf(false, true)) {
            val mode = if (rtl) ReadingMode.RIGHT_TO_LEFT else ReadingMode.LEFT_TO_RIGHT
            withViewer(mode, pages = (1..3).map { ReaderPage(it, PageSize(1600, 600)) }) { viewer, events, _ ->
                for (forward in listOf(true, false)) {
                    viewer.seek(2)
                    layout(viewer.view)
                    val holder = checkNotNull(row(viewer, 2)) as ViewGroup
                    val spread = holder.getChildAt(0) as ViewGroup
                    val tile = spread.getChildAt(0) as ViewGroup
                    val image = tile.getChildAt(0) as SubsamplingScaleImageView
                    val bitmap = Bitmap.createBitmap(1600, 600, Bitmap.Config.ARGB_8888)
                    val frame = Bitmap.createBitmap(image.width, image.height, Bitmap.Config.ARGB_8888)
                    val canvas = Canvas(frame)
                    val right = forward == rtl
                    try {
                        image.setImage(ImageSource.cachedBitmap(bitmap))
                        image.setScaleAndCenter(1f, PointF(800f, 300f))
                        image.draw(canvas)
                        assertTrue(image.isReady)
                        assertTrue(image.scale > image.minScale)
                        val centerBefore = checkNotNull(image.center).x
                        swipe(viewer.view, right, distance = .35f)
                        val centerAfter = checkNotNull(image.center).x
                        assertTrue(if (right) centerAfter < centerBefore else centerAfter > centerBefore)
                        assertEquals(2, events.selectedPage)

                        val nearLeft = image.width / 2f + 48f
                        image.setScaleAndCenter(1f, PointF(if (right) nearLeft else bitmap.width - nearLeft, 300f))
                        image.draw(canvas)
                        swipe(viewer.view, right)
                        assertEquals(if (forward) 3 else 1, events.selectedPage)
                    } finally {
                        image.recycle()
                        frame.recycle()
                        bitmap.recycle()
                    }
                }
            }
        }
    }

    @Test
    fun horizontalSwipesEnterBothChapterTransitionsBeforeChangingChapter() {
        for (rtl in listOf(false, true)) {
            val mode = if (rtl) ReadingMode.RIGHT_TO_LEFT else ReadingMode.LEFT_TO_RIGHT
            for (eink in listOf(false, true)) {
                withViewer(mode, einkMode = eink) { viewer, events, _ ->
                    val pager = (viewer.view as ViewGroup).getChildAt(0) as ViewPager2
                    for (forward in listOf(true, false)) {
                        val right = forward == rtl
                        val position = if (forward) 2 else 0
                        swipe(viewer.view, right, settle = !eink)
                        assertEquals(position, pager.currentItem)
                        assertEquals(ViewPager2.SCROLL_STATE_IDLE, pager.scrollState)
                        assertTrue(row(viewer, position) is ReaderTransitionView)
                        assertTrue(events.advances.isEmpty())

                        swipe(viewer.view, right, settle = !eink)
                        assertEquals(listOf(forward), events.advances)
                        events.advances.clear()
                        swipe(viewer.view, !right, settle = !eink)
                        assertEquals(1, events.selectedPage)
                        assertEquals(ViewPager2.SCROLL_STATE_IDLE, pager.scrollState)
                    }
                    if (eink) assertEquals(4, events.turns)
                }
            }
        }
    }

    @Test
    fun detectsWebtoonAfterTwoRegularCoversUsingOnlyBackgroundFetches() = runBlocking {
        val book = ReaderBook("book", "series", "Volume", "1", 1)
        val regular = png(100, 150)
        val tall = png(100, 300)
        val fetched = mutableListOf<Pair<Int, Boolean>>()
        val store = ReaderPageStore(temporary.root, { true }) { key, background, transfer ->
            val page = key.number
            fetched += page to background
            val bytes = if (page < 3) regular else tall
            transfer(bytes.inputStream(), bytes.size.toLong())
        }
        try {
            assertTrue(store.detectWebtoon(book, (1..7).map { ReaderPage(it, null) }))
            assertEquals((1..4).map { it to true }, fetched)
        } finally {
            store.close()
        }
    }

    private fun png(width: Int, height: Int): ByteArray {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        return try {
            val output = ByteArrayOutputStream()
            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
            output.toByteArray()
        } finally {
            bitmap.recycle()
        }
    }

    @Test
    fun pagerAndWebtoonTransitionTapsNavigateAndButtonDoesNotToggleControls() {
        assertTrue(ReaderConfigSnapshot().alwaysShowChapterTransition)
        for (mode in listOf(ReadingMode.LEFT_TO_RIGHT, ReadingMode.RIGHT_TO_LEFT, ReadingMode.VERTICAL, ReadingMode.WEBTOON)) {
            withViewer(mode) { viewer, events, _ ->
                for (forward in listOf(true, false)) {
                    showTransition(viewer, forward)
                    val outward = if (forward == (mode != ReadingMode.RIGHT_TO_LEFT)) .9f else .1f
                    tap(viewer.view, outward, .25f)
                    assertEquals(listOf(forward), events.advances)
                    events.advances.clear()

                    tap(viewer.view, .5f, .25f)
                    assertEquals(1, events.menuTaps)
                    events.menuTaps = 0

                    val transition = checkNotNull(row(viewer, if (forward) 2 else 0)) as ReaderTransitionView
                    val action = (0 until transition.childCount).map(transition::getChildAt).filterIsInstance<Button>().single()
                    assertEquals(if (forward) "阅读下一卷" else "阅读上一卷", action.text.toString())
                    val button = IntArray(2).also(action::getLocationInWindow)
                    val viewport = IntArray(2).also(viewer.view::getLocationInWindow)
                    tap(viewer.view,
                        (button[0] - viewport[0] + action.width / 2f) / viewer.view.width,
                        (button[1] - viewport[1] + action.height / 2f) / viewer.view.height)
                    assertEquals(listOf(forward), events.advances)
                    assertEquals(0, events.menuTaps)
                    events.advances.clear()

                    tap(viewer.view, 1f - outward, .25f)
                    assertTrue(events.advances.isEmpty())
                    assertEquals(1, events.selectedPage)
                }
            }
        }
    }

    @Test
    fun upwardSwipeCanAdvanceFromAPartiallyVisibleWebtoonTransition() {
        withViewer(ReadingMode.WEBTOON) { viewer, events, _ ->
            val list = (viewer.view as ViewGroup).getChildAt(0) as RecyclerView
            val manager = list.layoutManager as LinearLayoutManager
            manager.scrollToPositionWithOffset(2, 260)
            layout(viewer.view)
            assertTrue(list.canScrollVertically(1))
            assertTrue(checkNotNull(row(viewer, 2)).top > 180)

            val time = SystemClock.uptimeMillis()
            val x = viewer.view.width * .9f
            for ((index, event) in listOf(
                MotionEvent.ACTION_DOWN to 570f,
                MotionEvent.ACTION_MOVE to 510f,
                MotionEvent.ACTION_MOVE to 350f,
                MotionEvent.ACTION_MOVE to 270f,
                MotionEvent.ACTION_UP to 260f,
            ).withIndex()) {
                MotionEvent.obtain(time, time + index * 16, event.first, x, event.second, 0).also {
                    viewer.view.dispatchTouchEvent(it)
                    it.recycle()
                }
            }
            assertEquals(listOf(true), events.advances)
        }
    }

    @Test
    fun unchangedPagerRepageRestartsAReleasedAttachedHolder() {
        val downloads = AtomicInteger()
        withViewer(ReadingMode.LEFT_TO_RIGHT, fetch = { downloads.incrementAndGet(); awaitCancellation() }) { viewer, _, _ ->
            eventually { downloads.get() == 1 }
            val pager = (viewer.view as ViewGroup).getChildAt(0) as ViewPager2
            val list = pager.getChildAt(0) as RecyclerView
            val holder = checkNotNull(list.findViewHolderForAdapterPosition(1))
            holder.javaClass.getDeclaredMethod("release").invoke(holder)
            PagerViewer::class.java.getDeclaredMethod("requestRepage").apply { isAccessible = true }.invoke(viewer)
            eventually { downloads.get() == 2 }
            val overlay = (holder.itemView as ViewGroup).getChildAt(1)
            assertTrue(overlay is PageLoadingView && overlay.visibility == View.VISIBLE)
        }
    }

    @Test
    fun stretchLayoutLeavesFiniteTransformsWhenMeasurementsAreZero() {
        withViewer(ReadingMode.LEFT_TO_RIGHT, scale = ScaleType.STRETCH) { viewer, _, context ->
            val type = PagerViewer::class.java.declaredClasses.single { it.simpleName == "TiledPage" }
            val page = type.getDeclaredConstructor(PagerViewer::class.java, Context::class.java, ReaderPage::class.java)
                .apply { isAccessible = true }.newInstance(viewer, context, ReaderPage(1, null)) as ViewGroup
            type.getDeclaredField("stretchSize").apply { isAccessible = true }.set(page, PageSize(100, 200))
            page.measure(exact(0), exact(0))
            page.layout(0, 0, 100, 100)
            val image = page.getChildAt(0)
            assertTrue(image.scaleX.isFinite())
            assertTrue(image.scaleY.isFinite())
        }
    }

    @Test
    fun webtoonOverlaysFollowTheVisiblePortionOfATallPage() {
        val fail = CompletableDeferred<Unit>()
        withViewer(ReadingMode.WEBTOON, page = ReaderPage(1, PageSize(100, 3500)), fetch = {
            fail.await()
            throw IOException("fixture download failed")
        }) { viewer, _, _ ->
            val list = (viewer.view as ViewGroup).getChildAt(0) as RecyclerView
            (list.layoutManager as LinearLayoutManager).scrollToPositionWithOffset(1, -4_000)
            layout(viewer.view)
            val strip = checkNotNull(row(viewer, 1)) as ViewGroup
            assertTrue(strip.height > 10_000)

            fun assertFloating(overlay: View) {
                val visible = Rect()
                assertTrue(strip.getLocalVisibleRect(visible))
                assertTrue(visible.top >= 4_000)
                assertEquals(View.VISIBLE, overlay.visibility)
                assertEquals(visible.exactCenterY(), overlay.y + overlay.height / 2f, 1f)
            }
            assertFloating(strip.getChildAt(1))
            fail.complete(Unit)
            val error = strip.getChildAt(2) as TextView
            eventually { error.visibility == View.VISIBLE }
            assertFloating(error)
            assertEquals(View.INVISIBLE, strip.getChildAt(1).visibility)
        }
    }

    @Test
    fun webtoonWaitsForLayoutAndEveryVisibleStripAfterScrollingAndZoom() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup()
        try {
            val image = StripImageView(activity.get())
            image.measure(exact(200), exact(0))
            image.layout(0, 0, 200, image.measuredHeight)
            image.setSize(PageSize(800, 7000))
            image.showRegion(Rect(0, 0, 200, 750))
            assertNull(image.plan())

            fun reflow(width: Int, top: Int) {
                image.measure(exact(width), exact(0))
                image.layout(0, 0, width, image.measuredHeight)
                image.showRegion(Rect(0, top, width, top + 750))
            }
            fun add(plan: StripImageView.Plan, index: Int) {
                image.put(index, plan, Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888))
            }

            reflow(200, 0)
            val initial = checkNotNull(image.plan())
            assertTrue(initial.indices.count() > 1)
            add(initial, initial.indices.first)
            assertFalse(image.visibleTilesReady())
            initial.indices.drop(1).forEach { add(initial, it) }
            assertTrue(image.visibleTilesReady())

            reflow(200, 850)
            assertFalse(image.visibleTilesReady())
            val scrolled = checkNotNull(image.plan())
            scrolled.indices.forEach { add(scrolled, it) }
            assertTrue(image.visibleTilesReady())

            reflow(350, 850)
            assertNotNull(image.plan())
            assertFalse(image.visibleTilesReady())
            image.clear()
        } finally {
            activity.destroy()
        }
    }

    private fun withViewer(
        mode: ReadingMode,
        scale: ScaleType = ScaleType.FIT_SCREEN,
        page: ReaderPage = ReaderPage(1, null),
        fetch: suspend () -> Unit = { awaitCancellation() },
        einkMode: Boolean = false,
        pages: List<ReaderPage> = listOf(page),
        exercise: (ReaderViewer, TestEvents, Context) -> Unit,
    ) {
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        val activity = controller.get()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val store = ReaderPageStore(temporary.newFolder(), { true }) { _, _, _ -> fetch() }
        val spec = ViewerSpec(
            mode, scale, ZoomStart.AUTOMATIC, false, false, false,
            false, false, false, false, false, false, 0, false, false, einkMode, true, false,
            einkMode = einkMode,
        )
        val events = TestEvents()
        val viewer = createReaderViewer(activity, scope, store, ReaderBook("book", "series", "Volume", "1", pages.size),
            pages, spec, events, 1)
        events.viewer = viewer
        try {
            activity.setContentView(viewer.view)
            layout(viewer.view)
            exercise(viewer, events, activity)
        } finally {
            scope.cancel()
            viewer.recycle()
            store.close()
            controller.destroy()
        }
    }

    private fun showTransition(viewer: ReaderViewer, forward: Boolean) {
        val position = if (forward) 2 else 0
        when (val child = (viewer.view as ViewGroup).getChildAt(0)) {
            is ViewPager2 -> child.setCurrentItem(position, false)
            is RecyclerView -> (child.layoutManager as LinearLayoutManager).scrollToPositionWithOffset(position, 0)
        }
        layout(viewer.view)
    }

    private fun row(viewer: ReaderViewer, position: Int): View? {
        val child = (viewer.view as ViewGroup).getChildAt(0)
        val list = if (child is ViewPager2) child.getChildAt(0) as RecyclerView else child as RecyclerView
        return list.layoutManager?.findViewByPosition(position)
    }

    private fun layout(view: View) {
        view.measure(exact(393), exact(720))
        view.layout(0, 0, 393, 720)
        shadowOf(Looper.getMainLooper()).idle()
    }

    private fun tap(view: View, fractionalX: Float, fractionalY: Float) {
        val now = SystemClock.uptimeMillis()
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            MotionEvent.obtain(now, now, action, fractionalX * view.width, fractionalY * view.height, 0).also {
                val handled = view.dispatchTouchEvent(it)
                it.recycle()
                if (action == MotionEvent.ACTION_DOWN) assertTrue(handled)
            }
        }
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(350))
        layout(view)
    }

    private fun swipe(view: View, right: Boolean, distance: Float = .8f, settle: Boolean = true) {
        val looper = shadowOf(Looper.getMainLooper())
        val start = SystemClock.uptimeMillis()
        val span = view.width * distance * if (right) 1 else -1
        val steps = 12
        for (step in 0..steps) {
            if (step > 0) looper.idleFor(Duration.ofMillis(30))
            val action = when (step) {
                0 -> MotionEvent.ACTION_DOWN
                steps -> MotionEvent.ACTION_UP
                else -> MotionEvent.ACTION_MOVE
            }
            val x = view.width / 2f + span * (step.toFloat() / steps - .5f)
            val event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, x, view.height * .15f, 0)
            try {
                view.dispatchTouchEvent(event)
            } finally {
                event.recycle()
            }
        }
        if (settle) looper.idleFor(Duration.ofSeconds(1))
        layout(view)
    }

    private fun eventually(condition: () -> Boolean) {
        val deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos()
        while (!condition() && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(5)
        }
        assertTrue(condition())
    }

    private fun exact(size: Int) = View.MeasureSpec.makeMeasureSpec(size, View.MeasureSpec.EXACTLY)

    private class TestEvents : ViewerEvents {
        lateinit var viewer: ReaderViewer
        val advances = mutableListOf<Boolean>()
        var menuTaps = 0
        var turns = 0
        override fun turned() { turns++ }
        var selectedPage: Int? = null
        override val transitionAppearance = ChapterTransitionAppearance(Color.BLACK, false)
        override fun selected(page: Int?) { selectedPage = page }
        override fun viewed(page: Int, pageFinished: Boolean) = Unit
        override fun tap(x: Float, y: Float) {
            when (TapLayout.DEFAULT.action(x, y, TapInvert.NONE)) {
                TapAction.LEFT -> viewer.moveSide(false)
                TapAction.RIGHT -> viewer.moveSide(true)
                TapAction.MENU -> toggleControls()
                TapAction.PREVIOUS -> viewer.move(false)
                TapAction.NEXT -> viewer.move(true)
            }
        }
        override fun longPress(target: LongPressPageTarget) = Unit
        override fun toggleControls() { menuTaps++ }
        override fun pageError(error: Throwable) = Unit
        override fun transition(forward: Boolean) { advances += forward }
        override fun transitionInfo(forward: Boolean) = ChapterTransitionInfo("Volume", "Adjacent volume", forward)
        override fun pageBackgroundDetected(color: Int) = Unit
    }
}

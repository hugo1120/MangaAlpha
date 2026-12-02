package io.github.xjogger.fakekomga115.reader.ui

import android.content.ComponentName
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color as AndroidColor
import android.graphics.Paint
import android.graphics.Rect as AndroidRect
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.inspector.WindowInspector
import android.widget.Button
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.click
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.core.graphics.ColorUtils
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureRoboImage
import com.github.takahirom.roborazzi.captureScreenRoboImage
import io.github.xjogger.fakekomga115.reader.data.BookLoadStatus
import io.github.xjogger.fakekomga115.readerHidesSystemBars
import io.github.xjogger.fakekomga115.reader.data.LowBandwidthState
import io.github.xjogger.fakekomga115.reader.data.loadProgressDisplay
import io.github.xjogger.fakekomga115.reader.model.ReaderBackground
import io.github.xjogger.fakekomga115.reader.model.ReaderConfigSnapshot
import io.github.xjogger.fakekomga115.reader.model.ReaderOrientation
import io.github.xjogger.fakekomga115.reader.model.ReadingMode
import io.github.xjogger.fakekomga115.reader.viewer.ChapterTransitionAppearance
import io.github.xjogger.fakekomga115.reader.viewer.ChapterTransitionInfo
import io.github.xjogger.fakekomga115.reader.viewer.LongPressPageTarget
import io.github.xjogger.fakekomga115.reader.viewer.ReaderTransitionView
import io.github.xjogger.fakekomga115.reader.viewer.ViewerEvents
import java.io.File
import kotlin.math.ceil
import kotlin.math.floor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w393dp-h820dp-notnight-mdpi")
@OptIn(ExperimentalRoborazziApi::class)
class ReaderUiScreenshotTest {
    @get:Rule(order = 0)
    val registerTestActivity = object : ExternalResource() {
        override fun before() {
            // The test Activity is only declared by the debug manifest dependency.
            val app = RuntimeEnvironment.getApplication()
            Shadows.shadowOf(app.packageManager).addActivityIfNotPresent(ComponentName(app, ComponentActivity::class.java))
        }
    }

    @get:Rule(order = 1)
    val compose = createComposeRule()

    @Test
    fun darkChromeHasReadableForegrounds() = checkChrome(dark)

    @Test
    fun lightChromeHasReadableForegrounds() = checkChrome(light)

    @Test
    fun einkChromeHasOpaqueBlackAndWhiteContrastAndDarkSystemIcons() {
        val visible = mutableStateOf(true)
        lateinit var scheme: ColorScheme
        compose.setContent {
            ReaderTheme(einkMode = true) {
                val view = LocalView.current
                val colors = MaterialTheme.colorScheme
                SideEffect {
                    scheme = colors
                    applyReaderSystemBarAppearance((view.context as ComponentActivity).window, view, lightBars = true)
                }
                Box(Modifier.fillMaxSize().background(pageColor)) {
                    ReaderTopBar(visible.value, seriesTitle, bookTitle, false, {}, null, Modifier.align(Alignment.TopCenter))
                    if (visible.value) Column(Modifier.align(Alignment.BottomCenter)) {
                        ReaderBottomBar(false, {}, {}, {}, {})
                    }
                }
            }
        }
        val file = screenshot("eink-bars")
        compose.onRoot().captureRoboImage(file)
        val image = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
        assertEquals(AndroidColor.WHITE, image.getPixel(image.width - 4, 10))
        assertEquals(AndroidColor.WHITE, image.getPixel(image.width - 4, image.height - 10))
        for (title in listOf(seriesTitle, bookTitle)) {
            assertReadable(image, compose.onNodeWithText(title), AndroidColor.WHITE, title, minimumContrast = 7.0)
        }
        for (label in listOf("返回", "阅读模式", "阅读设置")) {
            assertReadable(image, compose.onNodeWithContentDescription(label), AndroidColor.WHITE, label, minimumContrast = 7.0)
        }
        image.recycle()
        assertEquals(Color.White, scheme.background)
        assertEquals(Color.Black, scheme.onSurface)
        for ((foreground, background) in listOf(
            scheme.onSurface to scheme.surface, scheme.onBackground to scheme.background,
            scheme.onPrimary to scheme.primary, scheme.onSecondaryContainer to scheme.secondaryContainer,
            scheme.onSurface to scheme.surfaceContainerHigh,
        )) {
            assertTrue(ColorUtils.calculateContrast(foreground.toArgb(), background.toArgb()) >= 7.0)
        }
        val bars = WindowInspector.getGlobalWindowViews().last().windowInsetsController?.systemBarsAppearance ?: 0
        val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        assertEquals(mask, bars and mask)

        val changeAt = compose.mainClock.currentTime
        compose.runOnIdle { visible.value = false }
        compose.onNodeWithText(seriesTitle).assertDoesNotExist()
        assertTrue(compose.mainClock.currentTime - changeAt < 200)
        compose.runOnIdle { visible.value = true }
        compose.onNodeWithText(seriesTitle).assertIsDisplayed()
    }

    @Test
    fun einkQuickSettingsShareTheActivityWindowAndBackDismissesImmediately() {
        val open = mutableStateOf(false)
        lateinit var activity: ComponentActivity
        compose.setContent {
            ReaderTheme(einkMode = true) {
                val view = LocalView.current
                SideEffect {
                    activity = view.context as ComponentActivity
                    applyReaderSystemBarAppearance(activity.window, view, lightBars = true)
                }
                Box(Modifier.fillMaxSize().background(pageColor)) {
                    if (open.value) {
                        ReaderQuickSettingsSheet(
                            ReaderQuickSetting.ORIENTATION, config, ReadingMode.RIGHT_TO_LEFT,
                            config.orientation, ReadingMode.RIGHT_TO_LEFT, controls, { open.value = false },
                        )
                    }
                }
            }
        }
        val windows = WindowInspector.getGlobalWindowViews()
        compose.runOnIdle { open.value = true }
        compose.onNodeWithText("屏幕旋转").assertIsDisplayed()
        compose.onNodeWithText("关闭").assertIsDisplayed()
        assertEquals(windows, WindowInspector.getGlobalWindowViews())
        val file = screenshot("eink-orientation")
        compose.onRoot().captureRoboImage(file)
        val image = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
        assertReadable(image, compose.onNodeWithText("屏幕旋转"), AndroidColor.WHITE, "屏幕旋转", minimumContrast = 7.0)
        image.recycle()
        compose.runOnIdle { activity.onBackPressedDispatcher.onBackPressed() }
        compose.onNodeWithText("屏幕旋转").assertDoesNotExist()
        assertEquals(windows, WindowInspector.getGlobalWindowViews())
    }

    @Test
    fun einkImmersionKeepsSystemBarsIndependentOfChromeAndStatus() {
        for (fullscreen in listOf(false, true)) {
            for (chrome in listOf(false, true)) {
                for (status in listOf(false, true)) {
                    assertEquals(fullscreen, readerHidesSystemBars(true, fullscreen, chrome, status))
                    assertEquals(fullscreen && !chrome && !status, readerHidesSystemBars(false, fullscreen, chrome, status))
                }
            }
        }
    }

    @Test
    fun einkSettingsReachTheFinalSliderAndKeepTheColorPreviewTransparent() {
        val tab = mutableIntStateOf(0)
        var change: Pair<String, Any>? = null
        var open by mutableStateOf(true)
        var pageTaps = 0
        lateinit var view: View
        compose.setContent {
            ReaderTheme(einkMode = true) {
                view = LocalView.current
                CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 1.6f)) {
                    Box(Modifier.size(380.dp, 300.dp)) {
                        Box(Modifier.matchParentSize().background(pageColor).clickable { pageTaps++ })
                        if (open) {
                            ReaderSettingsSheet(
                                config.copy(flashOnPageChange = true), ReadingMode.RIGHT_TO_LEFT, ReadingMode.RIGHT_TO_LEFT,
                                ReaderSettingControls(false, {}, { false }, false, {}, {}, { key, value, _ ->
                                    change = key to value
                                }, { _, _ -> }),
                                tab.intValue, { tab.intValue = it }, { open = false },
                            )
                        }
                    }
                }
            }
        }
        compose.onNodeWithText("常规").performScrollTo().performClick().assertIsSelected()
        compose.onNodeWithText("↓ 向下滑动查看更多").assertIsDisplayed()
        compose.onNodeWithText("反转音量键").performScrollTo().assertFullyDisplayed().performTouchInput { click(center) }
        assertEquals("invertVolumeKeys" to true, change)
        compose.onNodeWithContentDescription("全刷间隔").performScrollTo().assertFullyDisplayed()
            .performSemanticsAction(SemanticsActions.SetProgress) { it(8f) }
        assertEquals("flashEveryPages" to 8, change)
        compose.runOnIdle {
            view.dispatchApplyWindowInsets(
                WindowInsets.Builder()
                    .setInsetsIgnoringVisibility(WindowInsets.Type.statusBars(), android.graphics.Insets.of(0, 22, 0, 0))
                    .setInsetsIgnoringVisibility(WindowInsets.Type.navigationBars(), android.graphics.Insets.of(0, 0, 48, 32))
                    .build(),
            )
        }
        val panel = compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "阅读设置"))
        val bounds = panel.fetchSemanticsNode().boundsInRoot
        assertTrue("sheet clears the bottom navigation bar", bounds.bottom <= 300f - 32f)
        assertTrue("sheet clears side navigation", bounds.right <= 380f - 48f)
        compose.onNodeWithText("关闭").performClick()
        panel.assertDoesNotExist()

        compose.runOnIdle {
            tab.intValue = ReaderColorTab
            open = true
        }
        compose.onNodeWithText("反色模式").performScrollTo().assertFullyDisplayed().performTouchInput { click(center) }
        assertEquals("invertedColors" to true, change)
        val file = screenshot("eink-color-preview")
        compose.onRoot().captureRoboImage(file)
        val preview = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
        assertEquals(pageColor.toArgb(), preview.getPixel(12, 12))
        preview.recycle()
        compose.onRoot().performTouchInput { click(Offset(12f, 12f)) }
        panel.assertDoesNotExist()
        assertEquals(0, pageTaps)
    }

    @Test
    fun einkQuickSettingsAndPageActionsCanActivateTheirLastItemsInAShortViewport() {
        val pageActions = mutableStateOf(false)
        var selected: Any? = null
        compose.setContent {
            ReaderTheme(einkMode = true) {
                Box(Modifier.size(380.dp, 220.dp)) {
                    if (pageActions.value) {
                        ReaderPageActionsSheet(LongPressPageTarget(2, 3), true, {}, { action, _ -> selected = action })
                    } else {
                        ReaderQuickSettingsSheet(
                            ReaderQuickSetting.ORIENTATION, config, ReadingMode.RIGHT_TO_LEFT,
                            config.orientation, ReadingMode.RIGHT_TO_LEFT,
                            ReaderSettingControls(false, {}, { false }, false, {}, {}, { _, value, _ ->
                                selected = value
                            }, { _, _ -> }), {},
                        )
                    }
                }
            }
        }
        val orientation = ReaderOrientation.entries.last()
        compose.onNodeWithText(orientation.label).performScrollTo().assertFullyDisplayed().performTouchInput { click(center) }
        assertEquals(orientation.name, selected)
        compose.runOnIdle { pageActions.value = true }
        compose.onNodeWithText(ReaderPageAction.COVER.label).performScrollTo().assertFullyDisplayed()
            .performTouchInput { click(center) }
        assertEquals(ReaderPageAction.COVER, selected)
    }

    private fun checkChrome(theme: Theme) {
        val vertical = mutableStateOf(false)
        val background = mutableStateOf(pageColor)
        compose.setContent {
            ReaderTheme(theme.colors, theme.isDark) {
                Box(Modifier.fillMaxSize().background(background.value)) {
                    ReaderTopBar(true, seriesTitle, bookTitle, false, {}, {}, Modifier.align(Alignment.TopCenter))
                    if (vertical.value) {
                        VerticalChapterNavigator(
                            2, 180, true, false, {}, {},
                            Modifier.align(Alignment.CenterEnd).height(340.dp),
                        )
                    }
                    Column(Modifier.align(Alignment.BottomCenter), horizontalAlignment = Alignment.CenterHorizontally) {
                        if (!vertical.value) ChapterNavigator(2, 180, true, false, true, {}, {})
                        ReaderBottomBar(vertical.value, {}, {}, {}, {})
                    }
                }
            }
        }

        for (direction in listOf("horizontal", "vertical")) {
            val underlay = if (theme.isDark) Color.White else Color.Black
            compose.runOnIdle {
                vertical.value = direction == "vertical"
                background.value = underlay
            }
            val file = screenshot("${theme.name}-bars-$direction")
            compose.onRoot().captureRoboImage(file)
            val image = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
            val chromeBackground = ColorUtils.compositeColors(
                readerBarBackgroundColor(theme.colors, theme.isDark).toArgb(), underlay.toArgb(),
            )
            for (title in listOf(seriesTitle, bookTitle, "2", "180")) {
                assertReadable(image, compose.onNodeWithText(title), chromeBackground, title)
            }
            for (label in listOf("返回", "在网页阅读器中打开", "阅读模式", "屏幕旋转", "自动裁切白边", "阅读设置")) {
                assertReadable(image, compose.onNodeWithContentDescription(label), chromeBackground, label)
            }
            for (label in listOf("上一卷", "下一卷")) {
                val bounds = compose.onNodeWithContentDescription(label).fetchSemanticsNode().boundsInRoot
                val center = AndroidRect(
                    bounds.center.x.toInt() - 12, bounds.center.y.toInt() - 12,
                    bounds.center.x.toInt() + 12, bounds.center.y.toInt() + 12,
                )
                assertReadable(image, center, chromeBackground, label)
            }
            image.recycle()
        }
    }

    @Test
    fun darkSettingsTabs() = checkSettingsTabs(dark)

    @Test
    fun lightSettingsTabs() = checkSettingsTabs(light)

    private fun checkSettingsTabs(theme: Theme) {
        val tab = mutableIntStateOf(0)
        setThemedContent(theme) {
            ReaderSettingsSheet(
                config, ReadingMode.RIGHT_TO_LEFT, ReadingMode.RIGHT_TO_LEFT, controls,
                tab.intValue, { tab.intValue = it }, {},
                showLowBandwidth = true, lowBandwidthState = LowBandwidthState(policy = "force_on", effective = true),
            )
        }
        val tabs = listOf("阅读模式", "常规", "色彩滤镜")
        captureSheet(theme, "settings-reading-mode", tabs + "缩放类型")

        compose.onNodeWithText("常规").performClick()
        compose.onNodeWithText("省流模式（压缩至 1280px）").assertIsNotEnabled()
        captureSheet(
            theme, "settings-general",
            tabs + listOf("背景颜色", "缩放采样", "区域平均", "Catmull-Rom", "Lanczos3", "管理员已全服强制开启"),
        )

        compose.onNodeWithText("色彩滤镜").performClick()
        captureSheet(theme, "settings-color-filter", tabs + "反色模式")
    }

    @Test
    fun darkQuickSettings() = checkQuickSettings(dark)

    @Test
    fun lightQuickSettings() = checkQuickSettings(light)

    private fun checkQuickSettings(theme: Theme) {
        setThemedContent(theme) {
            ReaderQuickSettingsSheet(
                ReaderQuickSetting.MODE, config, ReadingMode.RIGHT_TO_LEFT, ReaderOrientation.DEFAULT,
                ReadingMode.RIGHT_TO_LEFT, controls, {},
            )
        }
        captureSheet(
            theme, "quick-settings",
            listOf("阅读模式", "当前：从右向左", "全局默认设置") + ReadingMode.entries.drop(1).map { it.label },
            selectedChip = "默认（当前：从右向左）",
        )
    }

    @Test
    fun darkPageActions() = checkPageActions(dark)

    @Test
    fun lightPageActions() = checkPageActions(light)

    private fun checkPageActions(theme: Theme) {
        setThemedContent(theme) { ReaderPageActionsSheet(LongPressPageTarget(2, 3), true, {}, { _, _ -> }) }
        captureSheet(theme, "page-actions", ReaderPageAction.entries.map { it.label } + "第 3 页", selectedChip = "第 2 页")
    }

    @Test
    fun darkStatusAcrossReaderBackgrounds() = checkStatusAcrossBackgrounds(dark, loading = false)

    @Test
    fun lightStatusAcrossReaderBackgrounds() = checkStatusAcrossBackgrounds(light, loading = false)

    @Test
    fun bookLoadingProgressIsReadableAcrossReaderBackgrounds() = checkStatusAcrossBackgrounds(dark, loading = true)

    @Test
    fun lightBookLoadingProgressIsReadableAcrossReaderBackgrounds() = checkStatusAcrossBackgrounds(light, loading = true)

    private fun checkStatusAcrossBackgrounds(theme: Theme, loading: Boolean) {
        val background = mutableStateOf(Color.Black)
        val error = "请求失败，请检查连接后重试。"
        val progress = loadProgressDisplay(
            "正在打开漫画…",
            BookLoadStatus(active = true, stage = "downloading", provider = "115", bytesLoaded = 1_048_576, bytesTotal = 2_097_152),
            elapsedMs = 4000,
        )
        val status = if (loading) ReaderStatus("正在打开漫画…", loading = true, progress = progress)
        else ReaderStatus(error, retry = {})
        compose.setContent {
            ReaderTheme(theme.colors, theme.isDark) {
                Box(Modifier.fillMaxSize().background(background.value)) {
                    ReaderStatusOverlay(
                        status, {}, Modifier.align(Alignment.Center),
                        onEnableLowBandwidth = if (loading) ({}) else null,
                        onIgnoreLowBandwidth = if (loading) ({}) else null,
                    )
                }
            }
        }
        for ((name, color) in mapOf("white" to Color.White, "gray" to Color.Gray, "black" to Color.Black, "auto" to pageColor)) {
            compose.runOnIdle { background.value = color }
            val type = if (loading) "book-load" else "reader-status"
            val file = screenshot("${theme.name}-$type-$name")
            compose.onRoot().captureRoboImage(file)
            val bitmap = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
            val colors = theme.colors
            val labels = if (loading) mapOf(
                "115 网盘串流" to colors.secondaryContainer,
                "正在从网络源拉取数据分块…" to colors.surfaceContainerHigh,
                "50% · 1.0 MiB / 2.0 MiB" to colors.surfaceContainerHigh,
                "4 秒" to colors.surfaceContainerHigh,
                "页面较大，本次临时开启省流模式" to colors.secondaryContainer,
                "忽略" to colors.surfaceContainerHigh,
            ) else mapOf(error to colors.surfaceContainerHigh, "重试" to colors.primary)
            for ((label, fill) in labels + ("返回书架" to colors.surfaceContainerHigh)) {
                assertReadable(bitmap, compose.onNodeWithText(label).assertIsDisplayed(), fill.toArgb(), label)
            }
            bitmap.recycle()
        }
    }

    @Test
    fun chapterTransitionsKeepContrastThroughInversion() {
        val context = RuntimeEnvironment.getApplication()
        val events = TransitionEvents()
        val transition = ReaderTransitionView(context, events)
        transition.bind(forward = true)
        val width = 393
        val height = 540
        transition.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
        )
        transition.layout(0, 0, width, height)

        for (mode in ReaderBackground.entries) {
            val background = if (mode == ReaderBackground.AUTO) 0xFF777777.toInt()
            else mode.fallbackColor(context.resources.configuration)
            for (inverted in listOf(false, true)) {
                events.transitionAppearance = ChapterTransitionAppearance(background, inverted)
                transition.updateAppearance()
                val image = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(image)
                canvas.drawColor(background)
                // Match the viewport's filter while keeping the reader background outside its layer.
                val layer = canvas.saveLayer(0f, 0f, width.toFloat(), height.toFloat(), Paint().apply {
                    colorFilter = readerColorFilter(grayscale = false, inverted = inverted)
                })
                transition.draw(canvas)
                canvas.restoreToCount(layer)
                val name = "transition-${mode.name.lowercase()}-${if (inverted) "inverted" else "normal"}"
                image.captureRoboImage(screenshot(name))
                for (index in 0 until transition.childCount) {
                    val label = transition.getChildAt(index)
                    val bounds = AndroidRect(label.left, label.top, label.right, label.bottom)
                    assertReadable(image, bounds, background, "$name label $index")
                    if (label is Button) {
                        val fill = image.getPixel(label.left + 8, bounds.centerY())
                        bounds.inset(12, 8)
                        assertReadable(image, bounds, fill, "$name action text")
                    }
                }
            }
        }
    }

    private fun setThemedContent(theme: Theme, content: @Composable BoxScope.() -> Unit) {
        compose.setContent {
            ReaderTheme(theme.colors, theme.isDark) {
                Box(Modifier.fillMaxSize().background(pageColor), content = content)
            }
        }
    }

    private fun SemanticsNodeInteraction.assertFullyDisplayed(): SemanticsNodeInteraction {
        assertIsDisplayed()
        assertEquals(getUnclippedBoundsInRoot(), getBoundsInRoot())
        return this
    }

    private fun captureSheet(theme: Theme, name: String, labels: List<String>, selectedChip: String? = null) {
        for (label in labels) compose.onAllNodesWithText(label)[0].assertIsDisplayed()
        compose.waitForIdle()
        val views = WindowInspector.getGlobalWindowViews()
        assertTrue("expected sheet dialog window view", views.size >= 2)
        val appearance = views.last().windowInsetsController?.systemBarsAppearance ?: 0
        val lightMask =
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS or
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
        assertEquals("sheet system bar appearance", if (theme.isDark) 0 else lightMask, appearance and lightMask)

        val file = screenshot("${theme.name}-$name")
        captureScreenRoboImage(file)
        val image = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
        for (label in labels) assertSheetReadable(image, label, theme.colors.surfaceContainerHigh)
        if (selectedChip != null) assertSheetReadable(image, selectedChip, theme.colors.secondaryContainer)
        image.recycle()
    }

    private fun assertSheetReadable(screen: Bitmap, text: String, background: Color) {
        val bounds = compose.onAllNodesWithText(text)[0].fetchSemanticsNode().boundsInWindow
        assertReadable(
            screen,
            AndroidRect(
                floor(bounds.left).toInt(), floor(bounds.top).toInt(),
                ceil(bounds.right).toInt(), ceil(bounds.bottom).toInt(),
            ),
            background.toArgb(),
            "弹窗文字 $text",
        )
    }

    private fun assertReadable(
        image: Bitmap, node: SemanticsNodeInteraction, background: Int, label: String, minimumContrast: Double = 4.5,
    ) {
        val bounds = node.fetchSemanticsNode().boundsInRoot
        assertReadable(
            image,
            AndroidRect(
                floor(bounds.left).toInt(), floor(bounds.top).toInt(),
                ceil(bounds.right).toInt(), ceil(bounds.bottom).toInt(),
            ),
            background,
            label,
            minimumContrast,
        )
    }

    private fun assertReadable(
        image: Bitmap, bounds: AndroidRect, background: Int, label: String, minimumContrast: Double = 4.5,
    ) {
        assertTrue("$label bounds $bounds outside screenshot", bounds.intersect(0, 0, image.width, image.height))
        var readablePixels = 0
        for (y in bounds.top until bounds.bottom) {
            for (x in bounds.left until bounds.right) {
                if (ColorUtils.calculateContrast(image.getPixel(x, y), background) >= minimumContrast) readablePixels++
            }
        }
        assertTrue("$label has only $readablePixels pixels with $minimumContrast:1 contrast", readablePixels >= 4)
    }

    private fun screenshot(name: String) = File(screenshotDirectory, "$name.png")

    private class TransitionEvents : ViewerEvents {
        override var transitionAppearance = ChapterTransitionAppearance(AndroidColor.BLACK, false)
        override fun transitionInfo(forward: Boolean) =
            ChapterTransitionInfo(bookTitle, "光死去的夏天 Vol.02.zip", forward)

        override fun viewed(page: Int, pageFinished: Boolean) = Unit
        override fun tap(x: Float, y: Float) = Unit
        override fun longPress(target: LongPressPageTarget) = Unit
        override fun toggleControls() = Unit
        override fun pageError(error: Throwable) = Unit
        override fun transition(forward: Boolean) = Unit
        override fun pageBackgroundDetected(color: Int) = Unit
    }

    private data class Theme(val name: String, val colors: ColorScheme, val isDark: Boolean)

    private companion object {
        const val seriesTitle = "光死去的夏天"
        const val bookTitle = "光死去的夏天 Vol.01.zip"
        val pageColor = Color(0xFF42678A)
        val dark = Theme("dark", ReaderMihonDarkColors, isDark = true)
        val light = Theme("light", ReaderMihonLightColors, isDark = false)
        val config = ReaderConfigSnapshot()
        val controls = ReaderSettingControls(false, {}, { false }, false, {}, {}, { _, _, _ -> }, { _, _ -> })
        val screenshotDirectory = File(
            System.getProperty("mangaalpha.roborazzi.outputDir") ?: "build/outputs/roborazzi",
        ).apply { mkdirs() }
    }
}

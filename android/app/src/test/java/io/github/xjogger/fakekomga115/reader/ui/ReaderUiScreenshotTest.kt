package io.github.xjogger.fakekomga115.reader.ui

import android.content.ComponentName
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color as AndroidColor
import android.graphics.Paint
import android.graphics.Rect as AndroidRect
import android.view.View
import android.view.WindowInsetsController
import android.view.inspector.WindowInspector
import android.widget.Button
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.material3.ColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.core.graphics.ColorUtils
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureRoboImage
import com.github.takahirom.roborazzi.captureScreenRoboImage
import io.github.xjogger.fakekomga115.reader.data.BookLoadStatus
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
import org.junit.Assert.assertFalse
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
    fun defaultChromeHasReadableForegrounds() = checkChrome("default", ReaderDarkColors)

    @Test
    fun warmDynamicChromeHasReadableForegrounds() = checkChrome("warm", warmColors)

    private fun checkChrome(name: String, colors: ColorScheme) {
        val vertical = mutableStateOf(false)
        compose.setContent {
            ReaderTheme(colors) {
                Box(Modifier.fillMaxSize().background(pageColor)) {
                    ReaderTopBar(true, seriesTitle, bookTitle, false, {}, {}, Modifier.align(Alignment.TopCenter))
                    if (vertical.value) {
                        VerticalChapterNavigator(
                            2, 180, true, true, {}, {},
                            Modifier.align(Alignment.CenterEnd).height(340.dp),
                        )
                    }
                    Column(Modifier.align(Alignment.BottomCenter), horizontalAlignment = Alignment.CenterHorizontally) {
                        if (!vertical.value) ChapterNavigator(2, 180, true, true, true, {}, {})
                        ReaderBottomBar(false, {}, {}, {}, {})
                    }
                }
            }
        }

        for (direction in listOf("horizontal", "vertical")) {
            compose.runOnIdle { vertical.value = direction == "vertical" }
            val file = screenshot("$name-bars-$direction")
            compose.onRoot().captureRoboImage(file)
            val image = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
            val chromeBackground = ColorUtils.compositeColors(
                colors.surfaceContainer.copy(alpha = ReaderChromeAlpha).toArgb(), pageColor.toArgb(),
            )
            assertReadable(image, compose.onNodeWithText(seriesTitle), chromeBackground, "系列标题")
            for (label in listOf("返回", "在网页阅读器中打开", "阅读模式", "屏幕旋转", "自动裁切白边", "阅读设置")) {
                assertReadable(image, compose.onNodeWithContentDescription(label), chromeBackground, label)
            }
            val navigatorBackground = ColorUtils.compositeColors(
                colors.surfaceContainerHigh.copy(alpha = 0.92f).toArgb(), pageColor.toArgb(),
            )
            for (page in listOf("2", "180")) {
                assertReadable(image, compose.onNodeWithText(page), navigatorBackground, "$direction 页码 $page")
            }
        }
    }

    @Test
    fun settingsTabs() {
        val tab = mutableIntStateOf(0)
        setWarmContent {
            ReaderSettingsSheet(
                config, ReadingMode.RIGHT_TO_LEFT, ReadingMode.RIGHT_TO_LEFT, controls,
                tab.intValue, { tab.intValue = it }, {},
            )
        }
        compose.onNodeWithText("缩放类型").assertIsDisplayed()
        assertDarkSheetBars()
        val modeFile = screenshot("settings-reading-mode")
        captureScreenRoboImage(modeFile)
        val modeShot = requireNotNull(BitmapFactory.decodeFile(modeFile.absolutePath))
        for (label in listOf("阅读模式", "常规", "色彩滤镜", "缩放类型")) {
            assertSheetReadable(modeShot, label)
        }

        compose.onNodeWithText("常规").performClick()
        for (label in listOf("背景颜色", "缩放采样", "Mitchell（默认）", "区域平均", "Catmull-Rom", "Lanczos3")) {
            compose.onNodeWithText(label).assertIsDisplayed()
        }
        assertDarkSheetBars()
        val generalFile = screenshot("settings-general")
        captureScreenRoboImage(generalFile)
        val general = requireNotNull(BitmapFactory.decodeFile(generalFile.absolutePath))
        for (label in listOf("背景颜色", "缩放采样", "区域平均", "Catmull-Rom", "Lanczos3")) {
            assertSheetReadable(general, label)
        }

        compose.onNodeWithText("色彩滤镜").performClick()
        compose.onNodeWithText("反色模式").assertIsDisplayed()
        assertDarkSheetBars()
        val colorFile = screenshot("settings-color-filter")
        captureScreenRoboImage(colorFile)
        assertSheetReadable(requireNotNull(BitmapFactory.decodeFile(colorFile.absolutePath)), "反色模式")
    }

    @Test
    fun quickSettings() {
        setWarmContent {
            ReaderQuickSettingsSheet(
                ReaderQuickSetting.MODE, config, ReadingMode.RIGHT_TO_LEFT, ReaderOrientation.DEFAULT,
                ReadingMode.RIGHT_TO_LEFT, controls, {},
            )
        }
        compose.onNodeWithText("阅读模式").assertIsDisplayed()
        assertDarkSheetBars()
        val file = screenshot("quick-settings")
        captureScreenRoboImage(file)
        assertSheetReadable(requireNotNull(BitmapFactory.decodeFile(file.absolutePath)), "阅读模式")
    }

    @Test
    fun pageActions() {
        setWarmContent { ReaderPageActionsSheet(LongPressPageTarget(2), true, {}, { _, _ -> }) }
        compose.onNodeWithText("保存到相册").assertIsDisplayed()
        assertDarkSheetBars()
        val file = screenshot("page-actions")
        captureScreenRoboImage(file)
        assertSheetReadable(requireNotNull(BitmapFactory.decodeFile(file.absolutePath)), "保存到相册")
    }

    @Test
    fun readerStatus() {
        setWarmContent {
            ReaderStatusOverlay(ReaderStatus("请求失败，请检查连接后重试。", retry = {}), {}, Modifier.align(Alignment.Center))
        }
        compose.onNodeWithText("重试").assertIsDisplayed()
        compose.onRoot().captureRoboImage(screenshot("reader-status"))
    }

    @Test
    fun bookLoadingProgressIsReadableAcrossReaderBackgrounds() {
        val background = mutableStateOf(Color.Black)
        val progress = loadProgressDisplay(
            "正在打开漫画…",
            BookLoadStatus(active = true, stage = "downloading", provider = "115", bytesLoaded = 1_048_576, bytesTotal = 2_097_152),
            elapsedMs = 2400,
        )
        compose.setContent {
            ReaderTheme(warmColors) {
                Box(Modifier.fillMaxSize().background(background.value)) {
                    ReaderStatusOverlay(ReaderStatus("正在打开漫画…", loading = true, progress = progress), {}, Modifier.align(Alignment.Center))
                }
            }
        }
        for ((name, color) in mapOf("white" to Color.White, "gray" to Color.Gray, "black" to Color.Black, "auto" to pageColor)) {
            compose.runOnIdle { background.value = color }
            val file = screenshot("book-load-$name")
            compose.onRoot().captureRoboImage(file)
            val bitmap = requireNotNull(BitmapFactory.decodeFile(file.absolutePath))
            val provider = compose.onNodeWithText("115 网盘串流").assertIsDisplayed()
            val stage = compose.onNodeWithText("正在从网络源拉取数据分块…").assertIsDisplayed()
            val bytes = compose.onNodeWithText("50% · 1.0 MiB / 2.0 MiB").assertIsDisplayed()
            assertReadable(bitmap, provider, warmColors.secondaryContainer.toArgb(), "来源")
            assertReadable(bitmap, stage, warmColors.surfaceContainerHighest.toArgb(), "阶段")
            assertReadable(bitmap, bytes, warmColors.surfaceContainerHighest.toArgb(), "已加载字节")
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

    private fun setWarmContent(content: @Composable BoxScope.() -> Unit) {
        compose.setContent {
            ReaderTheme(warmColors) {
                Box(Modifier.fillMaxSize().background(pageColor), content = content)
            }
        }
    }

    private fun assertDarkSheetBars() {
        compose.waitForIdle()
        val views = WindowInspector.getGlobalWindowViews()
        assertTrue("expected sheet dialog window view", views.size >= 2)
        val dialogDecor = views.last()
        val appearance = dialogDecor.windowInsetsController?.systemBarsAppearance ?: 0
        val lightMask =
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS or
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
        assertFalse("sheet window must not request light system bar icons", (appearance and lightMask) != 0)
    }

    private fun assertSheetReadable(screen: Bitmap, text: String) {
        val node = compose.onAllNodesWithText(text)[0].fetchSemanticsNode()
        val bounds = node.boundsInWindow
        assertReadable(
            screen,
            AndroidRect(
                floor(bounds.left).toInt(), floor(bounds.top).toInt(),
                ceil(bounds.right).toInt(), ceil(bounds.bottom).toInt(),
            ),
            warmColors.surfaceContainer.toArgb(),
            "弹窗文字 $text",
        )
    }

    private fun assertReadable(image: Bitmap, node: SemanticsNodeInteraction, background: Int, label: String) {
        val bounds = node.fetchSemanticsNode().boundsInRoot
        assertReadable(
            image,
            AndroidRect(
                floor(bounds.left).toInt(), floor(bounds.top).toInt(),
                ceil(bounds.right).toInt(), ceil(bounds.bottom).toInt(),
            ),
            background,
            label,
        )
    }

    private fun assertReadable(image: Bitmap, bounds: AndroidRect, background: Int, label: String) {
        assertTrue("$label bounds $bounds outside screenshot", bounds.intersect(0, 0, image.width, image.height))
        var readablePixels = 0
        for (y in bounds.top until bounds.bottom) {
            for (x in bounds.left until bounds.right) {
                if (ColorUtils.calculateContrast(image.getPixel(x, y), background) >= 4.5) readablePixels++
            }
        }
        assertTrue("$label has only $readablePixels pixels with 4.5:1 contrast", readablePixels >= 4)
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

    private companion object {
        const val seriesTitle = "光死去的夏天"
        const val bookTitle = "光死去的夏天 Vol.01.zip"
        val pageColor = Color(0xFF42678A)
        val warmColors = ReaderDarkColors.copy(
            surfaceContainer = Color(0xFF251E1E),
            surfaceContainerHigh = Color(0xFF302828),
            onSurface = Color(0xFFF1DFDE),
            onSurfaceVariant = Color(0xFFD7C2C1),
            primary = Color(0xFFFFB3B0),
        )
        val config = ReaderConfigSnapshot()
        val controls = ReaderSettingControls(false, {}, { false }, false, {}, {}, { _, _, _ -> }, { _, _ -> })
        val screenshotDirectory = File(
            System.getProperty("mangaalpha.roborazzi.outputDir") ?: "build/outputs/roborazzi",
        ).apply { mkdirs() }
    }
}

package io.github.xjogger.fakekomga115

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import io.github.xjogger.fakekomga115.reader.data.EpubUnsupportedCode
import io.github.xjogger.fakekomga115.reader.data.EpubUnsupportedInfo
import io.github.xjogger.fakekomga115.reader.data.PageHalf
import io.github.xjogger.fakekomga115.reader.data.ProgressUpdate
import io.github.xjogger.fakekomga115.reader.data.LowBandwidthState
import io.github.xjogger.fakekomga115.reader.data.ReaderApi
import io.github.xjogger.fakekomga115.reader.data.ReaderBook
import io.github.xjogger.fakekomga115.reader.data.ReaderHttpError
import io.github.xjogger.fakekomga115.reader.data.ReaderPage
import io.github.xjogger.fakekomga115.reader.data.ReaderPageStore
import io.github.xjogger.fakekomga115.reader.data.ReaderProgress
import io.github.xjogger.fakekomga115.reader.data.ReaderSeries
import io.github.xjogger.fakekomga115.reader.data.loadProgressDisplay
import io.github.xjogger.fakekomga115.reader.data.pollLoadStatus
import io.github.xjogger.fakekomga115.reader.data.shouldOfferOneShotLowBandwidth
import io.github.xjogger.fakekomga115.reader.model.DownloadedEpub
import io.github.xjogger.fakekomga115.reader.model.EinkDefaultFlashInterval
import io.github.xjogger.fakekomga115.reader.model.EpubExportHelper
import io.github.xjogger.fakekomga115.reader.model.FlashColor
import io.github.xjogger.fakekomga115.reader.model.NativeReaderSettings
import io.github.xjogger.fakekomga115.reader.model.NavBarMode
import io.github.xjogger.fakekomga115.reader.model.PageActionsHelper
import io.github.xjogger.fakekomga115.reader.model.ReaderBackground
import io.github.xjogger.fakekomga115.reader.model.ReaderConfigSnapshot
import io.github.xjogger.fakekomga115.reader.model.ReaderWrites
import io.github.xjogger.fakekomga115.reader.model.ReadingMode
import io.github.xjogger.fakekomga115.reader.model.SeriesReadingDirection
import io.github.xjogger.fakekomga115.reader.model.SpreadCombineMode
import io.github.xjogger.fakekomga115.reader.model.TapAction
import io.github.xjogger.fakekomga115.reader.model.TapLayout
import io.github.xjogger.fakekomga115.reader.ui.ChapterNavigator
import io.github.xjogger.fakekomga115.reader.ui.EinkRefreshHelper
import io.github.xjogger.fakekomga115.reader.ui.EpubUnsupportedUiState
import io.github.xjogger.fakekomga115.reader.ui.ReaderChromeVisibility
import io.github.xjogger.fakekomga115.reader.ui.ReaderBottomBar
import io.github.xjogger.fakekomga115.reader.ui.ReaderColorOverlay
import io.github.xjogger.fakekomga115.reader.ui.ReaderColorTab
import io.github.xjogger.fakekomga115.reader.ui.ReaderFlashOverlay
import io.github.xjogger.fakekomga115.reader.ui.ReaderPageAction
import io.github.xjogger.fakekomga115.reader.ui.ReaderPageActionsSheet
import io.github.xjogger.fakekomga115.reader.ui.ReaderPageIndicator
import io.github.xjogger.fakekomga115.reader.ui.ReaderPageJumpOverlay
import io.github.xjogger.fakekomga115.reader.ui.ReaderQuickSetting
import io.github.xjogger.fakekomga115.reader.ui.ReaderQuickSettingsSheet
import io.github.xjogger.fakekomga115.reader.ui.ReaderSettingControls
import io.github.xjogger.fakekomga115.reader.ui.ReaderSettingsSheet
import io.github.xjogger.fakekomga115.reader.ui.EinkWaterRipple
import io.github.xjogger.fakekomga115.reader.ui.ReaderStatus
import io.github.xjogger.fakekomga115.reader.ui.ReaderStatusOverlay
import io.github.xjogger.fakekomga115.reader.ui.ReaderTapZonesOverlay
import io.github.xjogger.fakekomga115.reader.ui.ReaderTheme
import io.github.xjogger.fakekomga115.reader.ui.ReaderTopBar
import io.github.xjogger.fakekomga115.reader.ui.ReaderUnlockDialog
import io.github.xjogger.fakekomga115.reader.ui.VerticalChapterNavigator
import io.github.xjogger.fakekomga115.reader.ui.applyReaderColorMatrix
import io.github.xjogger.fakekomga115.reader.ui.applyReaderSystemBarAppearance
import io.github.xjogger.fakekomga115.reader.ui.readerNavigationBarInsets
import io.github.xjogger.fakekomga115.reader.ui.readerStatusBarInsets
import io.github.xjogger.fakekomga115.reader.viewer.ChapterTransitionAppearance
import io.github.xjogger.fakekomga115.reader.viewer.ChapterTransitionInfo
import io.github.xjogger.fakekomga115.reader.viewer.LongPressPageTarget
import io.github.xjogger.fakekomga115.reader.viewer.ReaderPosition
import io.github.xjogger.fakekomga115.reader.viewer.ReaderViewer
import io.github.xjogger.fakekomga115.reader.viewer.ViewerEvents
import io.github.xjogger.fakekomga115.reader.viewer.ViewerSpec
import io.github.xjogger.fakekomga115.reader.viewer.createReaderViewer
import io.github.xjogger.fakekomga115.reader.viewer.readerKeyDirection
import io.github.xjogger.fakekomga115.shell.AppBootstrapPrefs
import io.github.xjogger.fakekomga115.shell.EinkDeviceProbe
import io.github.xjogger.fakekomga115.shell.ReaderPreferences
import io.github.xjogger.fakekomga115.shell.ServerOrigin
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

internal class NativeReaderActivity : AppCompatActivity(), ViewerEvents {
    private val readerScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var api: ReaderApi
    private lateinit var store: ReaderPageStore
    private lateinit var root: FrameLayout
    private lateinit var viewport: FrameLayout
    private var progress: ReaderProgress? = null
    private var settings: NativeReaderSettings? = null
    private var config by mutableStateOf<ReaderConfigSnapshot?>(null)
    private var settingsConfig by mutableStateOf<ReaderConfigSnapshot?>(null)
    private var colorPreview by mutableStateOf<Pair<String, Int>?>(null)
    private var seriesId = ""
    private var seriesTitle by mutableStateOf("")
    private var incognito = false
    private var einkMode = false
    private var appliedEinkSystemBarsHidden: Boolean? = null
    private val pageKeys = mutableSetOf<Int>()
    private var book by mutableStateOf<ReaderBook?>(null)
    private var pages by mutableStateOf(emptyList<ReaderPage>())
    private var page by mutableIntStateOf(1)
    private var pageHalf by mutableStateOf(PageHalf.FULL)
    private var pageFinished = true
    private var ready = false
    private var resumed by mutableStateOf(false)
    private var closing = false
    private var showChrome by mutableStateOf(false)
    private var launchWeb = false
    private var refreshDetail = false
    private var readingDirection by mutableStateOf(SeriesReadingDirection())
    private var bookReadingDirectionHint by mutableStateOf<ReadingMode?>(null)
    private var inferredWebtoon by mutableStateOf(false)
    private var opening: Job? = null
    private var openingBookId: String? = null
    private var openingRequestedPage = 0
    private var openingRequestedHalf = PageHalf.FULL
    private var lowBandwidthState by mutableStateOf<LowBandwidthState?>(null)
    private var savingLowBandwidth by mutableStateOf(false)
    private var sessionLowBandwidth = false
    private var dismissedForBook = false
    private var inspecting: Job? = null
    private var prefetch: Job? = null
    private var selectedPage: Int? = null
    private var inspectedWebtoon = false
    private var neighbors: Job? = null
    private var changingVolume: Job? = null
    private var exportingPage: Job? = null
    private var downloadingEpub: Job? = null
    private var epubErrorContext: EpubErrorContext? = null
    private var epubNextBook by mutableStateOf<ReaderBook?>(null)
    private var pendingGallerySave: (() -> Unit)? = null
    private val galleryPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val save = pendingGallerySave ?: return@registerForActivityResult
        pendingGallerySave = null
        if (granted) save() else toast("需要存储权限才能保存到相册")
    }
    private var pendingEpubDownloadsSave: (() -> Unit)? = null
    private val epubStoragePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val save = pendingEpubDownloadsSave ?: return@registerForActivityResult
        pendingEpubDownloadsSave = null
        if (granted) save() else toast("未检测到可打开 EPUB 的外部阅读器，需要存储权限才能保存到下载目录")
    }
    private var unlockJob: Job? = null
    private var pendingUnlock by mutableStateOf<PendingUnlock?>(null)
    private var unlockError by mutableStateOf<String?>(null)
    private var verifyingUnlock by mutableStateOf(false)
    private var lastPageError: Throwable? = null
    private var previous by mutableStateOf<ReaderBook?>(null)
    private var next by mutableStateOf<ReaderBook?>(null)
    private var previousKnown by mutableStateOf(false)
    private var nextKnown by mutableStateOf(false)
    private var viewer: ReaderViewer? = null
    private var viewerScope: CoroutineScope? = null
    private var viewerSpec by mutableStateOf<ViewerSpec?>(null)
    private var status by mutableStateOf<ReaderStatus?>(null)
    private var detectedBackground: Int? = null
    private var appliedMatrix: Pair<Boolean, Boolean>? = null
    override var transitionAppearance = ChapterTransitionAppearance(AndroidColor.BLACK, invertedColors = false)
        private set
    private var showGuide by mutableStateOf(false)
    private var flashColor by mutableStateOf<Color?>(null)
    private var flashJob: Job? = null
    private var pageTurns = 0
    private var sheet by mutableStateOf<Sheet?>(null)
    private var selectedTab by mutableIntStateOf(0)
    private var perSeries by mutableStateOf(true)
    private var settingsRevision by mutableIntStateOf(0)
    private var pageJumpOpen by mutableStateOf(false)
    private var pageActionsTarget by mutableStateOf<LongPressPageTarget?>(null)
    private var einkProbeBaselineMarked by mutableStateOf(EinkDeviceProbe.hasBaseline())
    private var einkProbeBusy by mutableStateOf(false)
    private var einkProbeJob: Job? = null

    private enum class Sheet { MODE, ORIENTATION, SETTINGS }
    private data class PendingUnlock(val bookId: String, val retry: () -> Unit)
    private data class EpubErrorContext(
        val book: ReaderBook,
        val info: EpubUnsupportedInfo,
        val downloadPath: String?,
        val cachedDownload: DownloadedEpub? = null,
    )

    private val fallbackMode: ReadingMode
        get() = readingDirection.resolve(config, inferredWebtoon, includeSeries = false, bookHint = bookReadingDirectionHint)

    private val effectiveMode: ReadingMode
        get() = readingDirection.resolve(config, inferredWebtoon, bookHint = bookReadingDirectionHint)

    private val colorTabVisible: Boolean
        get() = sheet == Sheet.SETTINGS && selectedTab == ReaderColorTab

    private val displayEffects: ReaderConfigSnapshot?
        get() = (if (colorTabVisible) settingsConfig ?: config else config)?.let(::previewConfig)

    private val chromeVisible: Boolean
        get() = showChrome && !colorTabVisible && status == null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val origin = runCatching { ServerOrigin.parse(intent.getStringExtra("origin").orEmpty()) }.getOrNull()
        val local = intent.getBooleanExtra("local", false)
        seriesId = intent.getStringExtra("seriesId").orEmpty()
        val bookId = savedInstanceState?.getString("bookId") ?: intent.getStringExtra("bookId").orEmpty()
        val session = origin?.let { ReaderPreferences.Session(it, local) }
        if (session == null || session.key != intent.getStringExtra("sessionKey") ||
            !session.current() || !validId(seriesId) || !validId(bookId)
        ) {
            super.finish()
            return
        }
        einkMode = intent.getBooleanExtra("einkMode", false)
        api = ReaderApi(session, AppBootstrapPrefs(this).deviceId())
        ReaderPreferences.cachedIdentity(session)?.let { cached ->
            api.seedIdentity(cached.userId, cached.isAdmin, cached.rolesKnown)
        }
        savedInstanceState?.getString("userId")?.let(api::seedUserId)
        incognito = intent.getBooleanExtra("incognito", false)
        refreshDetail = savedInstanceState?.getBoolean("refreshDetail", false) ?: false
        progress = ReaderProgress(this, api, incognito).apply {
            savedInstanceState?.getString("changedProgress")?.let { raw ->
                restoreSaved(parseSavedProgress(raw))
            }
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = finish()
        })
        createContent()
        try {
            store = ReaderPageStore(cacheDir, api)
        } catch (_: IOException) {
            showError("无法创建临时图片缓存。")
            return
        }
        val start = savedInstanceState?.getInt("page") ?: intent.getIntExtra("page", 0)
        if (savedInstanceState?.getString("bookId") == bookId) {
            openingBookId = bookId
            sessionLowBandwidth = savedInstanceState.getBoolean("sessionLowBandwidth")
            dismissedForBook = savedInstanceState.getBoolean("dismissedForBook")
            store.lowBandwidth = sessionLowBandwidth
        }
        val startHalf = PageHalf.entries.find { it.name == savedInstanceState?.getString("pageHalf") }
        openBook(bookId, start, startHalf ?: PageHalf.FULL)
    }

    @Suppress("DEPRECATION")
    private fun createContent() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = AndroidColor.TRANSPARENT
        window.navigationBarColor = AndroidColor.TRANSPARENT
        if (Build.VERSION.SDK_INT >= 29) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        root = FrameLayout(this)
        viewport = FrameLayout(this)
        root.addView(viewport, FrameLayout.LayoutParams(-1, -1))
        root.addView(
            ComposeView(this).apply {
                setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnViewTreeLifecycleDestroyed)
                setContent { ReaderTheme(einkMode = einkMode) { ReaderScreenOverlay() } }
            },
            FrameLayout.LayoutParams(-1, -1),
        )
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val current = config
            val bars = if (current?.fullscreen == true) Insets.NONE else insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val cutout = if (current?.fullscreen == true && current.drawUnderCutout) Insets.NONE
            else insets.getInsets(WindowInsetsCompat.Type.displayCutout())
            val safe = Insets.max(bars, cutout)
            viewport.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            insets
        }
        setContentView(root)
        applyAppearance()
    }

    @Composable
    private fun ReaderScreenOverlay() {
        val snapshot = config
        val effectConfig = displayEffects
        val systemBars = WindowInsets.systemBars
        val cutout = WindowInsets.displayCutout
        val navigationBars = readerNavigationBarInsets()
        val chromeInsets = if (einkMode) readerStatusBarInsets().union(navigationBars).union(cutout)
        else systemBars.union(cutout)
        val pageInsets = if (snapshot?.fullscreen == true) {
            if (snapshot.drawUnderCutout) WindowInsets(0, 0, 0, 0) else cutout
        } else {
            systemBars.union(cutout)
        }
        val total = pages.size
        val currentBook = book
        val colorTab = colorTabVisible
        val visible = chromeVisible && !pageJumpOpen
        val landscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
        val nav = snapshot?.navBarMode ?: NavBarMode.BOTTOM
        val verticalNav = when (nav) {
            NavBarMode.BOTTOM -> false
            NavBarMode.VERTICAL_LEFT, NavBarMode.VERTICAL_RIGHT -> true
            NavBarMode.PORTRAIT_VERTICAL -> !landscape
            NavBarMode.LANDSCAPE_VERTICAL -> landscape
        }
        val rightSide = when (nav) {
            NavBarMode.VERTICAL_LEFT -> false
            NavBarMode.VERTICAL_RIGHT -> true
            else -> snapshot?.verticalNavSideRight == true
        }
        val crop = if (effectiveMode.isWebtoonType) snapshot?.cropBordersWebtoon == true
        else snapshot?.cropBordersPager == true
        val activeUnlock = pendingUnlock.takeIf { resumed }
        val guideVisible = showGuide && sheet == null && pageActionsTarget == null &&
            !pageJumpOpen && activeUnlock == null && status == null
        LaunchedEffect(guideVisible) {
            if (guideVisible) {
                delay(5_000)
                showGuide = false
            }
        }

        val splitEnabled = if (effectiveMode.isWebtoonType) snapshot?.webtoonDualPageSplit == true
        else snapshot?.dualPageSplit == true
        val halfNumber = if (splitEnabled) readerHalfNumber(viewerSpec, pageHalf) else null
        Box(Modifier.fillMaxSize()) {
            effectConfig?.let { ReaderColorOverlay(it) }
            if (!showChrome && !colorTab && status == null && snapshot?.showPageNumber == true && total > 0) {
                val safeBottom = if (snapshot.fullscreen && !einkMode) Modifier else Modifier.windowInsetsPadding(
                    navigationBars.union(cutout).only(WindowInsetsSides.Bottom),
                )
                ReaderPageIndicator(
                    page, total, Modifier.align(Alignment.BottomCenter).then(safeBottom).padding(bottom = 10.dp),
                    halfNumber = halfNumber,
                )
            }
            ReaderTopBar(
                visible, seriesTitle, currentBook?.let { it.title.ifBlank { it.numberLabel } }.orEmpty(),
                incognito, ::finish, if (currentBook != null && !incognito && !einkMode) ::switchToWeb else null,
                Modifier.align(Alignment.TopCenter),
            )
            ReaderChromeVisibility(
                visible = visible && total > 0,
                modifier = Modifier.align(Alignment.BottomCenter),
                enter = slideInVertically(tween(200)) { it } + fadeIn(tween(200)),
                exit = slideOutVertically(tween(200)) { it } + fadeOut(tween(200)),
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    if (!verticalNav && total > 0) {
                        key(currentBook?.id) {
                            ChapterNavigator(
                                page, total, effectiveMode == ReadingMode.RIGHT_TO_LEFT,
                                !previousKnown || previous != null, !nextKnown || next != null,
                                ::seek, ::transition,
                                Modifier.windowInsetsPadding(
                                    chromeInsets.only(WindowInsetsSides.Horizontal),
                                ).padding(bottom = 8.dp),
                                onJump = { pageJumpOpen = true },
                                halfNumber = halfNumber,
                            )
                        }
                    }
                    ReaderBottomBar(
                        crop, { sheet = Sheet.MODE }, { sheet = Sheet.ORIENTATION },
                        ::toggleCrop, {
                            selectedTab = 0
                            sheet = Sheet.SETTINGS
                        },
                    )
                }
            }
            if (verticalNav && snapshot != null) {
                ReaderChromeVisibility(
                    visible = visible && total > 0,
                    modifier = Modifier.align(if (rightSide) AbsoluteAlignment.CenterRight else AbsoluteAlignment.CenterLeft)
                        .windowInsetsPadding(chromeInsets)
                        .padding(top = if (incognito) 84.dp else 60.dp, bottom = 56.dp),
                    enter = fadeIn(tween(200)),
                    exit = fadeOut(tween(200)),
                ) {
                    if (total > 0) {
                        key(currentBook?.id) {
                            VerticalChapterNavigator(
                                page, total, !previousKnown || previous != null, !nextKnown || next != null,
                                ::seek, ::transition,
                                Modifier.fillMaxHeight(snapshot.verticalNavHeightPercent.coerceIn(65, 100) / 100f)
                                    .padding(horizontal = 8.dp, vertical = 4.dp),
                                onJump = { pageJumpOpen = true },
                                halfNumber = halfNumber,
                            )
                        }
                    }
                }
            }

            if (snapshot != null) {
                val webtoon = effectiveMode.isWebtoonType
                ReaderTapZonesOverlay(
                    guideVisible,
                    if (webtoon) snapshot.webtoonTapLayout else snapshot.pagerTapLayout,
                    if (webtoon) snapshot.webtoonTapInvert else snapshot.pagerTapInvert,
                    { showGuide = false },
                    Modifier.windowInsetsPadding(pageInsets),
                    rtl = effectiveMode == ReadingMode.RIGHT_TO_LEFT,
                )
            }
            status?.takeIf { !it.loading || it.progress != null }?.let {
                val promptBookId = if (it.offerLowBandwidth) openingBookId else null
                ReaderStatusOverlay(
                    it, ::finish, Modifier.align(Alignment.Center),
                    onEnableLowBandwidth = promptBookId?.let { id -> { enableLowBandwidth(id, null) } },
                    onIgnoreLowBandwidth = promptBookId?.let { id -> { dismissLowBandwidth(id) } },
                    onSkipNextVolume = if (it.epubUnsupported != null && epubNextBook != null) ::skipUnsupportedEpubToNext else null,
                    onDownloadOrOpenEpub = if (it.epubUnsupported?.canDownload == true) ::downloadOrOpenUnsupportedEpub else null,
                )
            }
            ReaderFlashOverlay(flashColor)

            ReaderMenus(snapshot, activeUnlock)
            if (pageJumpOpen && total > 0) {
                ReaderPageJumpOverlay(page, total, { pageJumpOpen = false }, ::seek)
            }
        }
    }

    @Composable
    private fun ReaderMenus(snapshot: ReaderConfigSnapshot?, activeUnlock: PendingUnlock?) {
        val edited = settingsConfig
        val preferences = settings
        if (snapshot != null && edited != null && preferences != null && sheet != null) {
            val controls = remember(preferences, perSeries, settingsRevision) {
                ReaderSettingControls(
                    perSeries, ::changeSettingsScope, preferences::hasOverride, preferences.hasAnySeriesOverride(),
                    ::clearSettingOverride, ::clearAllSettingOverrides, ::changeSetting, ::previewSetting,
                )
            }
            when (sheet) {
                Sheet.MODE, Sheet.ORIENTATION -> ReaderQuickSettingsSheet(
                    if (sheet == Sheet.MODE) ReaderQuickSetting.MODE else ReaderQuickSetting.ORIENTATION,
                    edited, effectiveMode, snapshot.orientation, fallbackMode, controls, ::dismissSheet,
                )
                Sheet.SETTINGS -> ReaderSettingsSheet(
                    edited, effectiveMode, fallbackMode, controls, selectedTab, { tab ->
                        selectedTab = tab
                        colorPreview = null
                        applyAppearance()
                    }, ::dismissSheet,
                    showLowBandwidth = !api.session.local || lowBandwidthState != null,
                    lowBandwidthState = lowBandwidthState,
                    savingLowBandwidth = savingLowBandwidth,
                    onLowBandwidthChange = ::changeLowBandwidth,
                    onMarkEinkProbeBaseline = if (einkMode) ::markEinkProbeBaseline else null,
                    onReportEinkProbe = if (einkMode) ::reportEinkProbe else null,
                    einkProbeBaselineMarked = einkProbeBaselineMarked,
                    einkProbeBusy = einkProbeBusy,
                )
                null -> Unit
            }
        }
        pageActionsTarget?.let { target ->
            ReaderPageActionsSheet(
                target, api.isAdmin && !incognito, { pageActionsTarget = null },
                { action, selected -> performPageAction(target, selected, action) },
            )
        }
        if (activeUnlock != null) {
            key(activeUnlock) {
                ReaderUnlockDialog(unlockError, verifyingUnlock, ::unlock, ::dismissUnlock)
            }
        }
    }

    private fun openBook(id: String, requestedPage: Int, requestedHalf: PageHalf = PageHalf.FULL) {
        if (closing) return
        dismissUnlock()
        dismissSheet()
        pageActionsTarget = null
        pageJumpOpen = false
        opening?.cancel()
        downloadingEpub?.cancel()
        downloadingEpub = null
        pendingEpubDownloadsSave = null
        epubErrorContext = null
        epubNextBook = null
        removeViewer()
        if (openingBookId != id) {
            openingBookId = id
            sessionLowBandwidth = false
            dismissedForBook = false
            store.lowBandwidth = lowBandwidthState?.effective == true
        }
        openingRequestedPage = requestedPage
        openingRequestedHalf = requestedHalf
        neighbors?.cancel()
        stopFlash()
        viewport.visibility = View.INVISIBLE
        status = ReaderStatus("正在打开漫画…", loading = true)
        applyAppearance()
        val retry = { openBook(id, requestedPage, requestedHalf) }
        opening = readerScope.launch {
            var fetchedBook: ReaderBook? = null
            try {
                val (loadedBook, pagesResponse) = coroutineScope {
                    val started = SystemClock.elapsedRealtime()
                    val polling = launch {
                        pollLoadStatus({ if (api.userId != null || api.identified) api.loadStatus(id) else null }) { result ->
                            val loading = status?.takeIf { it.loading } ?: return@pollLoadStatus
                            val elapsed = SystemClock.elapsedRealtime() - started
                            val active = result?.takeIf { it.active }
                            status = loading.copy(
                                progress = loadProgressDisplay(loading.message, result, elapsed),
                                offerLowBandwidth = offerLowBandwidth(
                                    maxOf(active?.bytesTotal ?: 0, active?.bytesLoaded ?: 0),
                                    maxOf(elapsed, active?.elapsedMs ?: 0),
                                ),
                            )
                        }
                    }
                    try {
                        val identifyDeferred = async {
                            if (!api.identified) api.identify()
                        }
                        val seriesDeferred = async {
                            if (settings == null) api.series(seriesId) else null
                        }
                        val rawSettingsDeferred = async {
                            if (settings == null) fetchRawSettings() else null
                        }
                        val accountDeferred = async {
                            if (lowBandwidthState == null) {
                                try {
                                    lowBandwidthState = withTimeoutOrNull(2_500) { api.fetchLowBandwidthState() }
                                    store.lowBandwidth = sessionLowBandwidth || lowBandwidthState?.effective == true
                                    if (store.lowBandwidth) status = status?.copy(offerLowBandwidth = false)
                                } catch (cancel: CancellationException) {
                                    throw cancel
                                } catch (_: Exception) {
                                    // Older or temporarily unavailable account endpoints leave the reader usable.
                                }
                            }
                        }
                        val bookDeferred = async { api.book(id) }
                        val pagesDeferred = async {
                            try {
                                Result.success(api.pages(id))
                            } catch (cancel: CancellationException) {
                                throw cancel
                            } catch (error: Throwable) {
                                Result.failure(error)
                            }
                        }

                        identifyDeferred.await()
                        progress?.replayPersisted()
                        val current = bookDeferred.await()
                        if (current.seriesId != seriesId) throw IOException("Volume does not belong to series")
                        fetchedBook = current
                        val availablePages = pagesDeferred.await().getOrThrow()
                        if (settings == null) {
                            applyConfiguration(checkNotNull(seriesDeferred.await()), rawSettingsDeferred.await())
                        } else {
                            seriesDeferred.await()
                            rawSettingsDeferred.await()
                        }
                        accountDeferred.await()
                        current to availablePages
                    } finally {
                        polling.cancel()
                    }
                }
                val loadedPages = pagesResponse.pages
                if (loadedPages.isEmpty()) {
                    showError("此卷没有可阅读的页面。", retry)
                    return@launch
                }
                if (loadedBook.epubLayout == "unknown") {
                    refreshDetail = true
                }
                val firstVolume = book == null
                progress?.flush()
                book = loadedBook
                pages = loadedPages
                bookReadingDirectionHint = pagesResponse.readingDirectionHint ?: loadedBook.readingDirectionHint
                page = (if (requestedPage <= 0) loadedBook.resumePage else requestedPage).coerceIn(1, loadedPages.size)
                pageHalf = requestedHalf
                pageFinished = requestedHalf == PageHalf.FULL
                if (firstVolume && !incognito && settings?.webDefault() == true) {
                    switchToWeb()
                    return@launch
                }
                previous = null
                next = null
                previousKnown = false
                nextKnown = false
                inferredWebtoon = false
                inspectedWebtoon = false
                detectedBackground = null
                status = null
                viewport.visibility = View.VISIBLE
                renderViewer()
                loadNeighbors(loadedBook)
                applyAppearance()
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: ReaderHttpError) {
                val epubInfo = error.epubUnsupported
                if (epubInfo != null) {
                    val targetBook = fetchedBook ?: ReaderBook(id, seriesId, "", "", 1)
                    showEpubUnsupported(targetBook, epubInfo)
                } else if (error.archiveLocked) {
                    val retryUnlock = { requestUnlock(id, error.code == "ARCHIVE_PASSWORD_INVALID", retry) }
                    showError("此卷需要解压密码。", retryUnlock)
                    retryUnlock()
                } else {
                    showError(errorText(error), if (error.status in SESSION_ERRORS) null else retry)
                }
            } catch (_: Exception) {
                showError("无法打开此卷，请检查连接后重试。", retry)
            }
        }
    }

    override fun offerLowBandwidth(bytesHint: Long, elapsedMs: Long): Boolean =
        shouldOfferOneShotLowBandwidth(bytesHint, elapsedMs, store.lowBandwidth, dismissedForBook, api.session.local)

    override fun enableLowBandwidth(bookId: String, pageNumber: Int?) {
        if (closing || openingBookId != bookId || dismissedForBook || store.lowBandwidth || api.session.local) return
        sessionLowBandwidth = true
        store.lowBandwidth = true
        status = status?.copy(offerLowBandwidth = false)
        if (pageNumber != null) refreshPageRequests(pageNumber)
    }

    override fun dismissLowBandwidth(bookId: String) {
        if (openingBookId != bookId) return
        dismissedForBook = true
        status = status?.copy(offerLowBandwidth = false)
    }

    private fun changeLowBandwidth(enabled: Boolean) {
        val state = lowBandwidthState ?: return
        if (savingLowBandwidth || state.policy == "force_on" || closing) return
        savingLowBandwidth = true
        readerScope.launch {
            try {
                val updated = api.updateLowBandwidthMode(enabled) ?: throw IOException("Missing bandwidth preference")
                lowBandwidthState = updated
                sessionLowBandwidth = false
                store.lowBandwidth = updated.effective
                refreshPageRequests(selectedPage ?: page)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                toast("无法保存省流设置，请重试。")
            } finally {
                savingLowBandwidth = false
            }
        }
    }

    private fun refreshPageRequests(startPage: Int) {
        // Closing the viewer cancels its stalled downloads, decodes, and prefetch.
        val startHalf = if (viewerSpec?.dualPageSplit == true) {
            viewer?.position?.takeIf { it.page == startPage }?.half
                ?: if (page == startPage) pageHalf else PageHalf.FULL
        } else {
            PageHalf.FULL
        }
        removeViewer()
        pages = pages.map { ReaderPage(it.number, it.initialSize, it.sizeBytes) }
        page = startPage
        pageHalf = startHalf
        renderViewer()
    }

    private suspend fun fetchRawSettings(): JSONObject? = try {
        api.settings()
    } catch (cancel: CancellationException) {
        throw cancel
    } catch (error: ReaderHttpError) {
        when {
            error.status == 400 -> JSONObject()
            error.status in SESSION_ERRORS -> throw error
            else -> null
        }
    } catch (_: Exception) {
        null
    }

    private suspend fun applyConfiguration(series: ReaderSeries, rawSettings: JSONObject?) {
        val metadata = series.data.optJSONObject("metadata") ?: JSONObject()
        seriesTitle = metadata.optString("title").ifBlank { series.data.optString("name") }
        readingDirection = SeriesReadingDirection.fromMetadata(
            metadata = metadata,
            explicitDirectionSupported = series.explicitDirectionSupported,
            readingDirectionLock = series.readingDirectionLock,
        )

        val preferences = NativeReaderSettings(api, seriesId, einkMode)
        if (rawSettings != null) {
            preferences.loadFrom(rawSettings)
        }
        settings = preferences
        refreshSettings()
    }

    private fun inspectWebtoon() {
        val current = book ?: return
        if (!resumed || !ready || selectedPage != page || inspectedWebtoon ||
            !readingDirection.detectWebtoon(config, bookReadingDirectionHint) || inspecting?.isActive == true
        ) return
        inspecting = readerScope.launch {
            val webtoon = store.detectWebtoon(current, pages)
            if (book == current && readingDirection.detectWebtoon(config, bookReadingDirectionHint)) {
                inspectedWebtoon = true
                if (webtoon) {
                    inferredWebtoon = true
                    renderViewer()
                }
            }
        }
    }

    private fun loadNeighbors(current: ReaderBook) {
        neighbors?.cancel()
        neighbors = readerScope.launch {
            coroutineScope {
                for (forward in listOf(false, true)) launch {
                    try {
                        val sibling = api.sibling(current, forward)
                        if (book == current) setNeighbor(forward, sibling)
                    } catch (cancel: CancellationException) {
                        throw cancel
                    } catch (_: Exception) {
                        // An explicit transition retries a failed lookup.
                    }
                }
            }
        }
    }

    private fun setNeighbor(forward: Boolean, sibling: ReaderBook?) {
        if (forward) {
            next = sibling
            nextKnown = true
        } else {
            previous = sibling
            previousKnown = true
        }
        viewer?.refreshTransitions()
    }

    override fun transitionInfo(forward: Boolean): ChapterTransitionInfo {
        val adjacentTitle = if (forward) {
            if (nextKnown) next?.title else "下一卷"
        } else {
            if (previousKnown) previous?.title else "上一卷"
        }
        return ChapterTransitionInfo(book?.title.orEmpty(), adjacentTitle, forward)
    }

    override fun transition(forward: Boolean) {
        val current = book ?: return
        if (closing || opening?.isActive == true || changingVolume?.isActive == true || status != null) return
        cancelPageBackground()
        changingVolume = readerScope.launch {
            try {
                val known = if (forward) nextKnown else previousKnown
                val sibling = if (known) (if (forward) next else previous) else api.sibling(current, forward)
                setNeighbor(forward, sibling)
                if (sibling == null) {
                    toast(if (forward) "已到最后一卷" else "已到第一卷")
                    return@launch
                }
                openBook(sibling.id, if (forward) 1 else Int.MAX_VALUE)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                showError(errorText(error)) {
                    status = null
                    viewport.visibility = View.VISIBLE
                    applyAppearance()
                    transition(forward)
                }
            }
        }
    }

    private fun renderViewer(force: Boolean = false, layout: Configuration = resources.configuration) {
        val current = book ?: return
        val snapshot = config ?: return
        if (status != null || closing) return
        val mode = effectiveMode
        val webtoon = mode.isWebtoonType
        val wideScreen = layout.orientation == Configuration.ORIENTATION_LANDSCAPE || layout.smallestScreenWidthDp >= 600
        val split = if (webtoon) snapshot.webtoonDualPageSplit else snapshot.dualPageSplit
        val doublePages = (mode == ReadingMode.LEFT_TO_RIGHT || mode == ReadingMode.RIGHT_TO_LEFT) && !split &&
            (snapshot.spreadCombine == SpreadCombineMode.ALWAYS || snapshot.spreadCombine == SpreadCombineMode.AUTO && wideScreen)
        val spec = ViewerSpec(
            effectiveMode = mode,
            downsampleFilter = snapshot.downsampleFilter,
            scaleType = snapshot.scaleType,
            zoomStart = snapshot.zoomStart,
            landscapeZoom = snapshot.landscapeZoom,
            navigateToPan = snapshot.navigateToPan,
            cropBorders = if (webtoon) snapshot.cropBordersWebtoon else snapshot.cropBordersPager,
            dualPageSplit = split,
            dualPageInvert = if (webtoon) snapshot.webtoonDualPageInvert else snapshot.dualPageInvert,
            dualPageRotateToFit = !split && (if (webtoon) snapshot.webtoonDualPageRotate else snapshot.dualPageRotateToFit),
            dualPageRotateToFitInvert = if (webtoon) snapshot.webtoonDualPageRotateInvert else snapshot.dualPageRotateToFitInvert,
            doublePages = doublePages,
            shiftDoublePages = snapshot.shiftDoublePages,
            webtoonSidePadding = snapshot.webtoonSidePadding,
            webtoonDoubleTapZoom = snapshot.webtoonDoubleTapZoom,
            webtoonDisableZoomOut = snapshot.webtoonDisableZoomOut,
            pageTransitions = snapshot.pageTransitions,
            waterRippleMode = snapshot.waterRippleMode,
            einkMode = einkMode,
            alwaysShowChapterTransition = snapshot.alwaysShowChapterTransition,
            autoBackground = !einkMode && snapshot.background == ReaderBackground.AUTO,
        )
        val previousSpec = viewerSpec
        if (!force && previousSpec != null && previousSpec.copy(downsampleFilter = spec.downsampleFilter) == spec) {
            if (previousSpec.downsampleFilter != spec.downsampleFilter) viewer?.updateDownsampleFilter(spec.downsampleFilter)
            viewerSpec = spec
            return
        }
        if (force || previousSpec != spec) {
            val start = viewer?.position ?: ReaderPosition(page, pageHalf)
            val startHalf = if (spec.dualPageSplit) start.half else PageHalf.FULL
            if (!spec.dualPageSplit) pageHalf = PageHalf.FULL
            removeViewer()
            viewerSpec = spec
            val scope = CoroutineScope(SupervisorJob(readerScope.coroutineContext[Job]) + Dispatchers.Main.immediate)
            viewerScope = scope
            val created = createReaderViewer(this, scope, store, current, pages, spec, this, start.page, startHalf)
            if (status == null) {
                viewer = created
                viewport.addView(created.view, FrameLayout.LayoutParams(-1, -1))
            } else {
                scope.cancel()
                created.recycle()
            }
        }
    }

    private fun removeViewer() {
        cancelPageBackground()
        selectedPage = null
        viewerScope?.cancel()
        viewerScope = null
        viewer?.recycle()
        viewer = null
        viewerSpec = null
        lastPageError = null
        ready = false
        viewport.removeAllViews()
    }

    override fun selected(page: Int?) {
        if (selectedPage == page) return
        selectedPage = page
        cancelPageBackground()
    }

    private fun cancelPageBackground() {
        prefetch?.cancel()
        prefetch = null
        inspecting?.cancel()
        inspecting = null
    }

    override fun viewed(page: Int, pageFinished: Boolean, half: PageHalf) {
        val current = book ?: return
        if (closing || status != null || page !in 1..pages.size) return
        selected(page)
        if (ready && this.page == page && this.pageFinished == pageFinished && pageHalf == half) {
            if (resumed && prefetch == null) {
                inspectWebtoon()
                prefetchNext()
            }
            return
        }
        val shouldPrefetch = !ready || this.page != page || prefetch == null
        val turned = ready && this.page != page
        this.page = page
        pageHalf = half
        this.pageFinished = pageFinished
        ready = true
        if (resumed) {
            val instantPager = !effectiveMode.isWebtoonType &&
                viewerSpec?.instantPageTurns(EinkWaterRipple.process.isSupported) == true
            if (turned && !einkMode && !instantPager && shouldRefreshOnPageTurn()) refreshAfterPageTurn()
            progress?.viewed(current, page, pages.size, pageFinished)
            if (shouldPrefetch) {
                inspectWebtoon()
                prefetchNext()
            }
        }
    }

    private fun prefetchNext() {
        val current = book ?: return
        prefetch?.cancel()
        val upcoming = selectPrefetchPages(pages, page, viewer?.adjacentPreloadedPages.orEmpty())
        if (upcoming.isEmpty()) {
            prefetch = null
            return
        }
        prefetch = readerScope.launch {
            for (entry in upcoming) {
                try {
                    store.prefetch(current, entry)
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (_: Exception) {
                    break
                }
            }
        }
    }

    private fun seek(target: Int) {
        if (!closing && status == null && target in 1..pages.size) {
            cancelPageBackground()
            viewer?.seek(target)
        }
    }

    override fun tap(x: Float, y: Float) {
        val snapshot = config ?: return
        val current = viewer ?: return
        if (closing || status != null || pendingUnlock != null) return
        val webtoon = effectiveMode.isWebtoonType
        val layout = if (webtoon) snapshot.webtoonTapLayout else snapshot.pagerTapLayout
        val invert = if (webtoon) snapshot.webtoonTapInvert else snapshot.pagerTapInvert
        when (layout.action(x, y, invert, rtl = effectiveMode == ReadingMode.RIGHT_TO_LEFT)) {
            TapAction.MENU -> toggleControls()
            TapAction.PREVIOUS -> current.move(false)
            TapAction.NEXT -> current.move(true)
            TapAction.LEFT -> current.moveSide(false)
            TapAction.RIGHT -> current.moveSide(true)
        }
    }

    override fun toggleControls() {
        if (closing || status != null) return
        showChrome = !showChrome
        applyAppearance()
    }

    override fun longPress(target: LongPressPageTarget) {
        if (!closing && status == null && pendingUnlock == null && sheet == null &&
            exportingPage?.isActive != true && pendingGallerySave == null && api.session.current()
        ) {
            pageActionsTarget = target
        }
    }

    private fun performPageAction(target: LongPressPageTarget, selected: Int, action: ReaderPageAction) {
        val current = book ?: return
        val entry = pages.getOrNull(selected - 1) ?: return
        val crop = viewerSpec?.cropBorders == true
        if (exportingPage?.isActive == true || pendingGallerySave != null || closing || !api.session.current() ||
            action == ReaderPageAction.COVER && (incognito || !api.isAdmin)
        ) return
        pageActionsTarget = null
        val half = if (target.secondaryPage == null) target.half else PageHalf.FULL
        if (action == ReaderPageAction.SAVE && Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
                PackageManager.PERMISSION_GRANTED
        ) {
            pendingGallerySave = { exportPageAction(current, entry, half, crop, action) }
            galleryPermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        } else {
            exportPageAction(current, entry, half, crop, action)
        }
    }

    private fun exportPageAction(
        current: ReaderBook,
        entry: ReaderPage,
        half: PageHalf,
        crop: Boolean,
        action: ReaderPageAction,
    ) {
        if (closing || !api.session.current()) return
        exportingPage = readerScope.launch {
            try {
                if (action == ReaderPageAction.COVER) {
                    PageActionsHelper.setAsBookCover(api, store, current, entry, half, crop)
                    toast("已设为本卷封面")
                    return@launch
                }
                val exported = store.exportImage(current, entry, half, crop)
                if (!api.session.current() || closing) return@launch
                val name = "${current.title} - ${entry.number}"
                when (action) {
                    ReaderPageAction.SAVE -> {
                        PageActionsHelper.saveToGallery(this@NativeReaderActivity, exported, name)
                        toast("已保存到系统相册")
                    }
                    ReaderPageAction.SHARE -> {
                        startActivity(PageActionsHelper.shareImage(this@NativeReaderActivity, exported, name))
                    }
                    ReaderPageAction.COPY -> {
                        PageActionsHelper.copyToClipboard(this@NativeReaderActivity, exported, name)
                        toast("已复制图片到剪贴板")
                    }
                    ReaderPageAction.COVER -> Unit // Handled by the cover-specific export above.
                }
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                toast(if (error is ReaderHttpError) errorText(error) else "${action.label}失败，请重试。")
            }
        }
    }

    override fun pageBackgroundDetected(color: Int) {
        if (config?.background == ReaderBackground.AUTO && detectedBackground != color) {
            detectedBackground = color
            applyAppearance()
        }
    }

    override fun pageError(error: Throwable) {
        if (closing || status != null || lastPageError === error) return
        val current = book ?: return
        lastPageError = error
        if (error is ReaderHttpError && error.epubUnsupported != null) {
            removeViewer()
            showEpubUnsupported(current, error.epubUnsupported!!)
        } else if (error is ReaderHttpError && error.archiveLocked) {
            val retryUnlock = {
                requestUnlock(current.id, error.code == "ARCHIVE_PASSWORD_INVALID") { recoverViewer() }
            }
            showError("此卷需要解压密码。", retryUnlock)
            retryUnlock()
        } else if (error is ReaderHttpError && error.status in SESSION_ERRORS) {
            removeViewer()
            showError(errorText(error))
        }
    }

    private fun showEpubUnsupported(targetBook: ReaderBook, info: EpubUnsupportedInfo) {
        cancelPageBackground()
        stopFlash()
        neighbors?.cancel()
        downloadingEpub?.cancel()
        downloadingEpub = null
        pendingEpubDownloadsSave = null
        sheet = null
        colorPreview = null
        pageActionsTarget = null
        pageJumpOpen = false
        progress?.flush()
        book = targetBook
        pages = emptyList()
        previous = null
        next = null
        previousKnown = false
        nextKnown = false
        bookReadingDirectionHint = null
        refreshDetail = true
        viewport.visibility = View.INVISIBLE

        val downloadPath = info.fileDownloadPath ?: targetBook.fileDownloadPath
        val displayTitle = targetBook.title.ifBlank { targetBook.fileName }
        epubErrorContext = EpubErrorContext(targetBook, info, downloadPath)
        epubNextBook = null
        status = ReaderStatus(
            message = info.code.wireCode,
            loading = false,
            retry = null,
            epubUnsupported = EpubUnsupportedUiState(
                code = info.code,
                bookTitle = displayTitle,
                canDownload = downloadPath != null,
            ),
        )
        applyAppearance()

        neighbors = readerScope.launch {
            val nextVolume = try {
                api.sibling(targetBook, next = true)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                null
            }
            if (!closing && openingBookId == targetBook.id && epubErrorContext?.book?.id == targetBook.id) {
                next = nextVolume
                nextKnown = true
                epubNextBook = nextVolume
                updateEpubUnsupportedUi(targetBook.id) { currentUi ->
                    currentUi.copy(nextBookTitle = nextVolume?.title?.ifBlank { nextVolume.fileName })
                }
            }
        }
    }

    private fun updateEpubUnsupportedUi(
        bookId: String,
        transform: (EpubUnsupportedUiState) -> EpubUnsupportedUiState,
    ) {
        if (closing || epubErrorContext?.book?.id != bookId) return
        val current = status ?: return
        val ui = current.epubUnsupported ?: return
        status = current.copy(epubUnsupported = transform(ui))
    }

    private fun skipUnsupportedEpubToNext() {
        val nextVolume = epubNextBook ?: return
        if (closing || downloadingEpub?.isActive == true) return
        openBook(nextVolume.id, 1)
    }

    private fun downloadOrOpenUnsupportedEpub() {
        val ctx = epubErrorContext ?: return
        val downloadPath = ctx.downloadPath ?: return
        if (closing || downloadingEpub?.isActive == true || !api.session.current()) return
        val cached = ctx.cachedDownload
        if (cached != null && cached.file.isFile && cached.file.length() > 0) {
            downloadingEpub = readerScope.launch {
                openOrSaveDownloadedEpub(ctx.book.id, cached)
            }
            return
        }
        updateEpubUnsupportedUi(ctx.book.id) {
            it.copy(downloading = true, downloadProgress = "正在下载 EPUB…")
        }
        downloadingEpub = readerScope.launch {
            try {
                val fallbackName = ctx.book.fileName.ifBlank { ctx.book.title.ifBlank { ctx.book.id } }
                val downloaded = EpubExportHelper.downloadToShareCache(
                    this@NativeReaderActivity,
                    api,
                    downloadPath,
                    fallbackName,
                ) { loaded, total ->
                    val label = EpubExportHelper.formatDownloadProgress(loaded, total)
                    readerScope.launch {
                        updateEpubUnsupportedUi(ctx.book.id) { currentUi ->
                            if (currentUi.downloading) currentUi.copy(downloadProgress = label) else currentUi
                        }
                    }
                }
                if (closing || !api.session.current() || epubErrorContext?.book?.id != ctx.book.id) {
                    if (!api.session.current()) downloaded.file.delete()
                    return@launch
                }
                epubErrorContext = ctx.copy(cachedDownload = downloaded)
                updateEpubUnsupportedUi(ctx.book.id) { it.copy(downloading = false, downloadProgress = null) }
                openOrSaveDownloadedEpub(ctx.book.id, downloaded)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                toast(if (error is ReaderHttpError) errorText(error) else "下载 EPUB 失败，请重试。")
            } finally {
                updateEpubUnsupportedUi(ctx.book.id) { it.copy(downloading = false, downloadProgress = null) }
            }
        }
    }

    private suspend fun openOrSaveDownloadedEpub(bookId: String, downloaded: DownloadedEpub) {
        if (closing || !api.session.current() || epubErrorContext?.book?.id != bookId) return
        if (EpubExportHelper.launchExternalViewer(this, downloaded)) return
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
                PackageManager.PERMISSION_GRANTED
        ) {
            pendingEpubDownloadsSave = {
                downloadingEpub = readerScope.launch {
                    saveDownloadedEpubToDownloads(bookId, downloaded)
                }
            }
            epubStoragePermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        } else {
            saveDownloadedEpubToDownloads(bookId, downloaded)
        }
    }

    private suspend fun saveDownloadedEpubToDownloads(bookId: String, downloaded: DownloadedEpub) {
        if (closing || !api.session.current() || epubErrorContext?.book?.id != bookId) return
        try {
            EpubExportHelper.saveToDownloads(this@NativeReaderActivity, downloaded)
            toast("未检测到电子书阅读器，已保存到「下载/MangaAlpha」")
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            toast("未检测到可打开 EPUB 的外部阅读器，请安装电子书阅读器或通过 Kobo 无线同步阅读")
        }
    }

    private fun recoverViewer() {
        status = null
        viewport.visibility = View.VISIBLE
        renderViewer(force = true)
        loadNeighbors(book ?: return)
        applyAppearance()
    }

    private fun showError(message: String, retry: (() -> Unit)? = null) {
        cancelPageBackground()
        stopFlash()
        sheet = null
        colorPreview = null
        pageActionsTarget = null
        pageJumpOpen = false
        viewport.visibility = View.INVISIBLE
        status = ReaderStatus(message, retry = retry)
        applyAppearance()
    }

    private fun requestUnlock(id: String, invalid: Boolean, retry: () -> Unit) {
        if (pendingUnlock != null || closing) return
        pendingUnlock = PendingUnlock(id, retry)
        unlockError = if (invalid) "密码不正确，请重试" else null
    }

    private fun unlock(password: String) {
        val request = pendingUnlock ?: return
        if (verifyingUnlock || closing) return
        verifyingUnlock = true
        unlockError = null
        unlockJob = readerScope.launch {
            try {
                api.unlock(request.bookId, password)
                unlockJob = null
                pendingUnlock = null
                request.retry()
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                unlockError = if (error is ReaderHttpError && error.archiveLocked) "密码不正确，请重试" else errorText(error)
            } finally {
                verifyingUnlock = false
            }
        }
    }

    private fun dismissUnlock() {
        unlockJob?.cancel()
        unlockJob = null
        pendingUnlock = null
        unlockError = null
        verifyingUnlock = false
    }

    private fun errorText(error: Throwable): String {
        val httpError = error as? ReaderHttpError
        httpError?.epubUnsupported?.let { info ->
            return when (info.code) {
                EpubUnsupportedCode.REFLOW -> "该文件为文字排版型 EPUB，不支持按漫画页面阅读。"
                EpubUnsupportedCode.DRM -> "该 EPUB 文件受 DRM 加密保护，暂不支持解析阅读。"
                EpubUnsupportedCode.INVALID -> "无法解析该 EPUB 文件。"
            }
        }
        return when (httpError?.status) {
            401, 409 -> "登录账号已更改或会话已过期，请返回书架重新打开。"
            403 -> "当前账号没有操作权限。"
            404 -> "此卷不存在或当前账号无法访问。"
            else -> "请求失败，请检查连接后重试。"
        }
    }

    private fun refreshSettings() {
        val preferences = settings ?: return
        val old = config
        val updated = preferences.snapshot()
        val previousMode = effectiveMode
        if (old?.background != updated.background) detectedBackground = null
        config = updated
        settingsConfig = preferences.snapshot(perSeriesView = perSeries)
        settingsRevision++
        val webtoon = effectiveMode.isWebtoonType
        val tapSettingsChanged = old?.let {
            previousMode != effectiveMode ||
                (if (webtoon) it.webtoonTapLayout != updated.webtoonTapLayout || it.webtoonTapInvert != updated.webtoonTapInvert
                else it.pagerTapLayout != updated.pagerTapLayout || it.pagerTapInvert != updated.pagerTapInvert)
        } ?: true
        val tapLayout = if (webtoon) updated.webtoonTapLayout else updated.pagerTapLayout
        if (updated.showTapZonesOverlay && tapLayout != TapLayout.DISABLED) {
            if (old?.showTapZonesOverlay != true || tapSettingsChanged) showGuide = true
        } else {
            showGuide = false
        }
        if (old == null || old.flashOnPageChange != updated.flashOnPageChange ||
            old.flashEveryPages != updated.flashEveryPages || old.flashColor != updated.flashColor ||
            old.flashDurationMillis != updated.flashDurationMillis
        ) stopFlash()
        if (!readingDirection.detectWebtoon(updated, bookReadingDirectionHint)) {
            inspecting?.cancel()
            inspecting = null
        }
        applyAppearance()
        renderViewer()
        inspectWebtoon()
    }

    private fun changeSettingsScope(useSeries: Boolean) {
        perSeries = useSeries
        colorPreview = null
        settingsConfig = settings?.snapshot(perSeriesView = perSeries)
        applyAppearance()
    }

    private fun changeSetting(field: String, value: Any, useSeries: Boolean) {
        colorPreview = null
        if (closing || !api.session.current()) return
        settings?.update(field, value, useSeries, ::settingsSyncError)
        refreshSettings()
    }

    private fun clearSettingOverride(field: String) {
        if (closing || !api.session.current()) return
        colorPreview = null
        settings?.clearSeriesOverride(field, ::settingsSyncError)
        refreshSettings()
    }

    private fun clearAllSettingOverrides() {
        if (closing || !api.session.current()) return
        colorPreview = null
        settings?.clearAllSeriesOverrides(::settingsSyncError)
        refreshSettings()
    }

    private fun toggleCrop() {
        val snapshot = config ?: return
        val webtoon = effectiveMode.isWebtoonType
        val field = if (webtoon) "cropBordersWebtoon" else "cropBordersPager"
        val enabled = !(if (webtoon) snapshot.cropBordersWebtoon else snapshot.cropBordersPager)
        changeSetting(field, enabled, perSeries || settings?.hasOverride(field) == true)
        toast(if (enabled) "已开启自动裁白边" else "已关闭自动裁白边")
    }

    private fun settingsSyncError(unsupportedEinkSettings: Boolean) {
        toast(if (unsupportedEinkSettings) "当前服务端版本不支持保存电纸书独立阅读设置" else "阅读设置暂未同步")
    }

    private fun previewSetting(field: String, value: Int) {
        colorPreview = field to value
        if (field == "customBrightnessValue") applyBrightness()
    }

    private fun previewConfig(snapshot: ReaderConfigSnapshot): ReaderConfigSnapshot {
        val (field, value) = colorPreview ?: return snapshot
        return when (field) {
            "customBrightnessValue" -> snapshot.copy(customBrightnessValue = value)
            "colorFilterR" -> snapshot.copy(colorFilterR = value)
            "colorFilterG" -> snapshot.copy(colorFilterG = value)
            "colorFilterB" -> snapshot.copy(colorFilterB = value)
            "colorFilterA" -> snapshot.copy(colorFilterA = value)
            else -> snapshot
        }
    }

    private fun markEinkProbeBaseline() {
        if (!einkMode || closing || einkProbeBusy) return
        einkProbeBusy = true
        val appContext = applicationContext
        einkProbeJob = readerScope.launch {
            try {
                withContext(Dispatchers.IO) { EinkDeviceProbe.markBaseline(appContext) }
                einkProbeBaselineMarked = EinkDeviceProbe.hasBaseline()
                toast("已记录硬件基线，请切到系统阅读器翻页后切回上报")
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                toast("记录基线失败，请重试")
            } finally {
                einkProbeBusy = false
            }
        }
    }

    private fun reportEinkProbe() {
        if (!einkMode || closing || einkProbeBusy) return
        einkProbeBusy = true
        val appContext = applicationContext
        val session = api.session
        val knownUid = api.userId
        val appDeviceId = AppBootstrapPrefs(this).deviceId()
        einkProbeJob = readerScope.launch {
            try {
                val result = withContext(Dispatchers.IO) {
                    EinkDeviceProbe.probeAndUpload(appContext, session, knownUid, appDeviceId)
                }
                if (!closing && !isDestroyed) {
                    Toast.makeText(
                        this@NativeReaderActivity,
                        result.message,
                        if (result.ok) Toast.LENGTH_SHORT else Toast.LENGTH_LONG,
                    ).show()
                }
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                toast("硬件探测上报失败，请重试")
            } finally {
                einkProbeBusy = false
            }
        }
    }

    private fun dismissSheet() {
        sheet = null
        colorPreview = null
        applyAppearance()
    }

    private fun stopFlash() {
        flashJob?.cancel()
        flashJob = null
        flashColor = null
        pageTurns = 0
    }

    override fun shouldRefreshOnPageTurn(): Boolean {
        val snapshot = config ?: return false
        if (!resumed || closing || status != null || (!einkMode && !snapshot.flashOnPageChange)) return false
        val interval = if (snapshot.flashOnPageChange) snapshot.flashEveryPages.coerceIn(1, 10) else EinkDefaultFlashInterval
        return ++pageTurns >= interval
    }

    override fun refreshAfterPageTurn() {
        val snapshot = config ?: return
        stopFlash()
        if (einkMode) {
            val refresh = EinkRefreshHelper.process
            if (refresh.refresh(root) == EinkRefreshHelper.Strategy.SOFTWARE_DOUBLE_FLASH) {
                flashJob = readerScope.launch { refresh.doubleFlash { flashColor = it } }
            }
            return
        }
        val duration = snapshot.flashDurationMillis.coerceIn(100, 1500).toLong()
        flashJob = readerScope.launch {
            when (snapshot.flashColor) {
                FlashColor.BLACK -> {
                    flashColor = Color.Black
                    delay(duration)
                }
                FlashColor.WHITE -> {
                    flashColor = Color.White
                    delay(duration)
                }
                FlashColor.WHITE_BLACK -> {
                    flashColor = Color.White
                    delay(duration / 2)
                    flashColor = Color.Black
                    delay(duration - duration / 2)
                }
            }
            flashColor = null
        }
    }

    private fun applyBrightness() {
        val snapshot = displayEffects
        val value = if (snapshot?.customBrightness == true) snapshot.customBrightnessValue.coerceIn(-75, 100) else 0
        val level = if (value > 0) value / 100f else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
        val attributes = window.attributes
        if (attributes.screenBrightness != level) {
            attributes.screenBrightness = level
            window.attributes = attributes
        }
    }

    private fun applyAppearance(configuration: Configuration = resources.configuration) {
        if (!::root.isInitialized || closing) return
        val snapshot = config
        val background = if (einkMode) AndroidColor.WHITE else snapshot?.background?.let {
            if (it == ReaderBackground.AUTO) detectedBackground ?: it.fallbackColor(configuration)
            else it.fallbackColor(configuration)
        } ?: AndroidColor.BLACK
        root.setBackgroundColor(background)

        val effects = displayEffects
        val matrix = (effects?.grayscale == true) to (effects?.invertedColors == true)
        val appearance = ChapterTransitionAppearance(background, invertedColors = matrix.second)
        if (transitionAppearance != appearance) {
            transitionAppearance = appearance
            viewer?.updateTransitionAppearance()
        }
        if (matrix != appliedMatrix) {
            applyReaderColorMatrix(viewport, matrix.first, matrix.second)
            appliedMatrix = matrix
        }
        if (snapshot != null && requestedOrientation != snapshot.orientation.activityFlag) {
            requestedOrientation = snapshot.orientation.activityFlag
        }
        if (snapshot?.keepScreenOn == true) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        if (Build.VERSION.SDK_INT >= 28) {
            val mode = when {
                Build.VERSION.SDK_INT >= 30 -> WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                snapshot?.fullscreen == true && snapshot.drawUnderCutout -> WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                else -> WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_NEVER
            }
            val attributes = window.attributes
            if (attributes.layoutInDisplayCutoutMode != mode) {
                attributes.layoutInDisplayCutoutMode = mode
                window.attributes = attributes
            }
        }
        applyBrightness()

        val insets = WindowCompat.getInsetsController(window, root)
        insets.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        val darkIcons = einkMode || if (chromeVisible) {
            (configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_YES
        } else {
            AndroidColor.luminance(background) > .5f
        }
        applyReaderSystemBarAppearance(window, root, darkIcons)
        val hideBars = readerHidesSystemBars(einkMode, snapshot?.fullscreen == true, chromeVisible, status != null)
        if (!einkMode || appliedEinkSystemBarsHidden != hideBars) {
            if (hideBars) insets.hide(WindowInsetsCompat.Type.systemBars())
            else insets.show(WindowInsetsCompat.Type.systemBars())
            if (einkMode) appliedEinkSystemBarsHidden = hideBars
        }
        ViewCompat.requestApplyInsets(root)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_UP && pageKeys.remove(event.keyCode)) return true
        val snapshot = config
        val current = viewer
        if (event.action == KeyEvent.ACTION_DOWN && current != null && snapshot != null && status == null &&
            pendingUnlock == null && sheet == null && pageActionsTarget == null && !pageJumpOpen && !closing
        ) {
            val forward = readerKeyDirection(
                event.keyCode, effectiveMode, einkMode, snapshot.volumeKeys, snapshot.invertVolumeKeys,
            )
            if (forward != null) {
                if (event.repeatCount == 0) {
                    pageKeys.add(event.keyCode)
                    current.move(forward)
                }
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        renderViewer(layout = newConfig)
        applyAppearance(newConfig)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) applyAppearance()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        einkProbeBaselineMarked = EinkDeviceProbe.hasBaseline()
        if (::api.isInitialized && !api.session.current()) {
            finish()
            return
        }
        if (::api.isInitialized && api.userId != null) {
            progress?.replayPersisted()
        }
        val current = book
        if (ready && current != null && status == null && selectedPage == page) {
            progress?.viewed(current, page, pages.size, pageFinished)
            inspectWebtoon()
            prefetchNext()
        }
        applyAppearance()
    }

    override fun onPause() {
        resumed = false
        cancelPageBackground()
        stopFlash()
        progress?.flush()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        openingBookId?.let { id ->
            outState.putString("bookId", id)
            val anchor = if (book?.id == id) viewer?.position ?: ReaderPosition(page, pageHalf)
                else ReaderPosition(openingRequestedPage, openingRequestedHalf)
            outState.putInt("page", anchor.page)
            outState.putString("pageHalf", anchor.half.name)
            outState.putBoolean("sessionLowBandwidth", sessionLowBandwidth)
            outState.putBoolean("dismissedForBook", dismissedForBook)
        }
        if (::api.isInitialized) {
            api.userId?.let { outState.putString("userId", it) }
        }
        outState.putBoolean("refreshDetail", refreshDetail)
        val changed = progress?.changed.orEmpty()
        if (changed.isNotEmpty() && !incognito) {
            outState.putString("changedProgress", serializeSavedProgress(changed))
        }
        super.onSaveInstanceState(outState)
    }

    private fun switchToWeb() {
        if (einkMode || incognito || !api.session.current()) return
        launchWeb = true
        finish()
    }

    override fun finish() {
        if (closing) return
        if (!::api.isInitialized) {
            super.finish()
            return
        }
        closing = true
        if (!api.session.current()) {
            viewport.visibility = View.INVISIBLE
            finishActivity()
            return
        }
        dismissUnlock()
        sheet = null
        pageActionsTarget = null
        pageJumpOpen = false
        opening?.cancel()
        cancelPageBackground()
        neighbors?.cancel()
        changingVolume?.cancel()
        exportingPage?.cancel()
        downloadingEpub?.cancel()
        einkProbeJob?.cancel()
        pendingEpubDownloadsSave = null
        stopFlash()
        readerScope.launch {
            withTimeoutOrNull(6_500) { progress?.flush()?.join() }
            if (api.session.current()) {
                if (progress?.hasPending == true) toast("阅读进度暂未同步", duringExit = true)
                deliverResult()
            }
            finishActivity()
        }
    }

    private fun deliverResult() {
        val changed = progress?.changed.orEmpty()
        val hasPending = progress?.hasPending == true && !incognito
        if (!launchWeb && changed.isEmpty() && !refreshDetail && !hasPending) return
        val result = Intent()
        val currentBookId = book?.id ?: openingBookId
        if (currentBookId != null) {
            result.putExtra("bookId", currentBookId).putExtra("page", page)
            if (launchWeb && book != null) {
                result.data = Uri.parse(api.origin.url).buildUpon()
                    .appendPath("reader").appendPath("series").appendPath(seriesId)
                    .appendPath("book").appendPath(currentBookId).appendQueryParameter("page", page.toString())
                    .build()
            }
        }
        if (changed.isNotEmpty() && !incognito) {
            result.putExtra("progress", serializeSavedProgress(changed))
        }
        if (refreshDetail) {
            result.putExtra("refresh", true)
        }
        if (hasPending) {
            result.putExtra("syncPending", true)
        }
        if ((changed.isNotEmpty() && !incognito) || refreshDetail || hasPending) {
            result.putExtra("userId", api.userId)
        }
        setResult(RESULT_OK, result)
    }

    private fun toast(message: String, duringExit: Boolean = false) {
        if ((!closing || duringExit) && !isDestroyed) Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }

    private fun finishActivity() {
        super.finish()
    }

    override fun onDestroy() {
        pendingGallerySave = null
        pendingEpubDownloadsSave = null
        if (::viewport.isInitialized) removeViewer()
        readerScope.cancel()
        if (::store.isInitialized) ReaderWrites.scope.launch(Dispatchers.IO) { store.close() }
        super.onDestroy()
    }

    companion object {
        private val SESSION_ERRORS = setOf(401, 403, 409)
        private fun validId(id: String) = id.matches(Regex("[A-Za-z0-9_-]+"))

        @JvmStatic
        fun launch(
            host: Activity, requestCode: Int, origin: String, local: Boolean, sessionKey: String,
            seriesId: String, bookId: String, page: Int, incognito: Boolean, einkMode: Boolean,
        ): Boolean {
            val intent = Intent(host, NativeReaderActivity::class.java)
                .putExtra("origin", origin).putExtra("local", local).putExtra("sessionKey", sessionKey)
                .putExtra("seriesId", seriesId).putExtra("bookId", bookId).putExtra("page", page)
                .putExtra("incognito", incognito).putExtra("einkMode", einkMode)
            host.startActivityForResult(intent, requestCode)
            return true
        }
    }
}

internal fun readerHidesSystemBars(
    einkMode: Boolean,
    fullscreen: Boolean,
    chromeVisible: Boolean,
    statusVisible: Boolean,
): Boolean = fullscreen && (einkMode || (!chromeVisible && !statusVisible))

internal fun readerHalfNumber(spec: ViewerSpec?, half: PageHalf): Int? = when {
    spec == null || !spec.dualPageSplit || half == PageHalf.FULL -> null
    half == spec.pageHalves().first() -> 1
    else -> 2
}

internal fun selectPrefetchPages(
    pages: List<ReaderPage>,
    currentPage: Int,
    skipPages: Set<Int>,
    maxCount: Int = 4,
): List<ReaderPage> {
    if (pages.isEmpty() || maxCount <= 0) return emptyList()
    val startIndex = currentPage.coerceIn(0, pages.size)
    return pages.asSequence()
        .drop(startIndex)
        .filter { it.number !in skipPages }
        .take(maxCount)
        .toList()
}

internal fun serializeSavedProgress(entries: Collection<ProgressUpdate>): String {
    val updates = JSONArray()
    entries.toList().takeLast(64).forEach { updates.put(it.toJson()) }
    return updates.toString()
}

internal fun parseSavedProgress(raw: String): List<ProgressUpdate> {
    val array = runCatching { JSONArray(raw) }.getOrNull() ?: return emptyList()
    return buildList {
        for (index in 0 until array.length()) {
            array.optJSONObject(index)?.let(ProgressUpdate::fromJson)?.let(::add)
        }
    }
}

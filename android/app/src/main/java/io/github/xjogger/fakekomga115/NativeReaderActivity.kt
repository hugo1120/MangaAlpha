package io.github.xjogger.fakekomga115

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import kotlin.math.max

class NativeReaderActivity : AppCompatActivity(), ViewerEvents {
    private val readerScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var api: ReaderApi
    private lateinit var store: ReaderPageStore
    private lateinit var root: FrameLayout
    private lateinit var viewport: FrameLayout
    private lateinit var topBar: LinearLayout
    private lateinit var lowerPanel: LinearLayout
    private lateinit var status: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var spinner: ProgressBar
    private lateinit var retry: Button
    private lateinit var volumeTitle: TextView
    private lateinit var counter: TextView
    private lateinit var slider: SeekBar
    private lateinit var previousButton: Button
    private lateinit var nextButton: Button
    private var progress: ReaderProgress? = null
    private var settings: NativeReaderSettings? = null
    private var seriesId = ""
    private var incognito = false
    private var book: ReaderBook? = null
    private var pages = emptyList<ReaderPage>()
    private var page = 1
    private var ready = false
    private var resumed = false
    private var closing = false
    private var showChrome = false
    private var launchWeb = false
    private var directionLocked = false
    private var metadataMode = ReadingMode.RTL
    private var inferredWebtoon = false
    private var detectWebtoon = false
    private var opening: Job? = null
    private var inspecting: Job? = null
    private var prefetch: Job? = null
    private var neighbors: Job? = null
    private var changingVolume: Job? = null
    private var unlockDialog: AlertDialog? = null
    private var pendingUnlock: PendingUnlock? = null
    private var lastPageError: Throwable? = null
    private var previous: ReaderBook? = null
    private var next: ReaderBook? = null
    private var previousKnown = false
    private var nextKnown = false
    private var viewer: ReaderViewer? = null
    private var viewerConfig: ViewerConfig? = null
    private var retryOpen: (() -> Unit)? = null

    private data class ViewerConfig(val mode: ReadingMode, val double: Boolean, val shift: Boolean, val crop: Boolean)
    private data class PendingUnlock(val bookId: String, val invalid: Boolean, val unlocked: () -> Unit)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = finish()
        })
        val origin = runCatching { ServerOrigin.parse(intent.getStringExtra("origin").orEmpty()) }.getOrNull()
        val local = intent.getBooleanExtra("local", false)
        seriesId = intent.getStringExtra("seriesId").orEmpty()
        val bookId = savedInstanceState?.getString("bookId") ?: intent.getStringExtra("bookId").orEmpty()
        val session = origin?.let { ReaderPreferences.Session(it, local) }
        if (session == null || session.key != intent.getStringExtra("sessionKey") ||
            !validId(seriesId) || !validId(bookId)
        ) {
            super.finish()
            return
        }
        api = ReaderApi(session)
        incognito = intent.getBooleanExtra("incognito", false)
        progress = ReaderProgress(api, incognito)
        createContent()
        try {
            store = ReaderPageStore(cacheDir, api)
        } catch (_: IOException) {
            showError("无法创建临时图片缓存。", null)
            return
        }
        val start = savedInstanceState?.getInt("page") ?: intent.getIntExtra("page", 0)
        openBook(bookId, start)
    }

    private fun createContent() {
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        setContentView(R.layout.native_reader_activity)
        root = findViewById(R.id.native_reader_root)
        viewport = findViewById(R.id.native_reader_viewport)
        topBar = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xE6202020.toInt())
        }
        volumeTitle = TextView(this).apply {
            setTextColor(Color.WHITE)
            maxLines = 2
            setPadding(dp(8), dp(4), dp(8), dp(4))
        }
        topBar.addView(action("返回") { finish() })
        topBar.addView(volumeTitle, LinearLayout.LayoutParams(0, -2, 1f))
        topBar.addView(action("阅读设置", ::showSettings))
        root.addView(topBar, FrameLayout.LayoutParams(-1, -2, Gravity.TOP))

        lowerPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xE6202020.toInt())
        }
        val row = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        previousButton = action("上一卷") { transition(false) }
        nextButton = action("下一卷") { transition(true) }
        counter = TextView(this).apply {
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
        }
        row.addView(previousButton)
        row.addView(counter, LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(nextButton)
        lowerPanel.addView(row)
        slider = SeekBar(this).apply {
            contentDescription = "跳转页码"
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(seekBar: SeekBar, value: Int, fromUser: Boolean) {
                    if (fromUser) counter.text = "${value + 1} / ${pages.size}"
                }

                override fun onStartTrackingTouch(seekBar: SeekBar) = Unit

                override fun onStopTrackingTouch(seekBar: SeekBar) {
                    viewer?.seek(seekBar.progress + 1)
                }
            })
        }
        lowerPanel.addView(slider)
        root.addView(lowerPanel, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM))

        status = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(16), dp(12), dp(16), dp(12))
            setBackgroundColor(0xE6202020.toInt())
        }
        statusText = TextView(this).apply {
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setPadding(0, dp(8), 0, dp(8))
        }
        spinner = ProgressBar(this)
        retry = action("重试") { retryOpen?.invoke() }
        status.addView(spinner)
        status.addView(statusText)
        status.addView(retry)
        status.addView(action("返回书架") { finish() })
        root.addView(status, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))

        root.setOnApplyWindowInsetsListener { _, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                val cutout = insets.getInsets(WindowInsets.Type.displayCutout())
                val safe = settings?.boolean("avoidCutout", true) != false
                viewport.setPadding(
                    max(bars.left, if (safe) cutout.left else 0),
                    max(bars.top, if (safe) cutout.top else 0),
                    max(bars.right, if (safe) cutout.right else 0),
                    max(bars.bottom, if (safe) cutout.bottom else 0),
                )
                topBar.setPadding(max(bars.left, cutout.left), max(bars.top, cutout.top), max(bars.right, cutout.right), 0)
                lowerPanel.setPadding(max(bars.left, cutout.left), 0, max(bars.right, cutout.right), max(bars.bottom, cutout.bottom))
            } else {
                val cutout = if (Build.VERSION.SDK_INT >= 28) insets.displayCutout else null
                val safe = settings?.boolean("avoidCutout", true) != false
                val left = max(insets.systemWindowInsetLeft, if (safe) cutout?.safeInsetLeft ?: 0 else 0)
                val right = max(insets.systemWindowInsetRight, if (safe) cutout?.safeInsetRight ?: 0 else 0)
                val top = max(insets.systemWindowInsetTop, if (safe) cutout?.safeInsetTop ?: 0 else 0)
                val bottom = max(insets.systemWindowInsetBottom, if (safe) cutout?.safeInsetBottom ?: 0 else 0)
                viewport.setPadding(left, top, right, bottom)
                topBar.setPadding(left, top, right, 0)
                lowerPanel.setPadding(left, 0, right, bottom)
            }
            insets
        }
        applyAppearance()
    }

    private fun action(name: String, click: () -> Unit) = Button(this).apply {
        text = name
        isAllCaps = false
        setOnClickListener { click() }
    }

    private fun openBook(id: String, requestedPage: Int) {
        if (closing) return
        pendingUnlock = null
        opening?.cancel()
        retryOpen = { openBook(id, requestedPage) }
        showLoading("正在打开漫画…")
        opening = readerScope.launch {
            try {
                api.identify()
                val currentPages = coroutineScope {
                    val list = async { api.pages(id) }
                    val currentBook = async { api.book(id) }
                    val configuration = async {
                        if (settings == null) {
                            loadConfiguration(api.series(seriesId))
                        }
                    }
                    val loadedBook = currentBook.await()
                    if (loadedBook.seriesId != seriesId) throw IOException("Volume does not belong to series")
                    // List/metadata are requested only after an explicit reader launch or volume turn.
                    val loadedPages = list.await()
                    configuration.await()
                    loadedBook to loadedPages
                }
                if (currentPages.second.isEmpty()) {
                    showError("此卷没有可阅读的页面。", null)
                    return@launch
                }

                val firstVolume = book == null
                progress?.flush()
                inspecting?.cancel()
                prefetch?.cancel()
                neighbors?.cancel()
                removeViewer()
                book = currentPages.first
                pages = currentPages.second
                page = (if (requestedPage <= 0) currentPages.first.resumePage else requestedPage).coerceIn(1, pages.size)
                if (firstVolume && !incognito && settings?.webDefault() == true) {
                    launchWeb = true
                    finish()
                    return@launch
                }
                ready = false
                previous = null
                next = null
                previousKnown = false
                nextKnown = false
                inferredWebtoon = false
                retryOpen = null
                status.visibility = View.GONE
                volumeTitle.text = currentPages.first.title + if (incognito) " · 无痕" else ""
                slider.max = pages.size - 1
                renderViewer()
                updatePageLabel()
                loadNeighbors(currentPages.first)
                inspectWebtoon()
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: ReaderHttpError) {
                if (error.archiveLocked) {
                    showError("此卷需要解压密码。", retryOpen)
                    requestUnlock(id, error.code == "ARCHIVE_PASSWORD_INVALID") { openBook(id, requestedPage) }
                } else {
                    showError(errorText(error), retryOpen)
                }
            } catch (_: Exception) {
                showError("无法打开此卷，请检查连接后重试。", retryOpen)
            }
        }
    }

    private suspend fun loadConfiguration(series: JSONObject) {
        val meta = series.optJSONObject("metadata") ?: JSONObject()
        directionLocked = meta.optBoolean("readingDirectionLock")
        metadataMode = when (meta.optString("readingDirection").uppercase(java.util.Locale.ROOT)) {
            "VERTICAL", "WEBTOON" -> ReadingMode.WEBTOON
            "LEFT_TO_RIGHT" -> if (directionLocked) ReadingMode.LTR else ReadingMode.RTL
            else -> ReadingMode.RTL
        }
        val tags = sequenceOf(meta.optJSONArray("tags"), meta.optJSONArray("genres"))
            .filterNotNull().flatMap { source -> (0 until source.length()).asSequence().map(source::optString) }
        if (!directionLocked && tags.any { tag ->
                val lower = tag.lowercase(java.util.Locale.ROOT)
                listOf("webtoon", "条漫", "條漫", "条带", "長條", "长条", "scroll comic", "웹툰").any(lower::contains)
            }
        ) metadataMode = ReadingMode.WEBTOON
        detectWebtoon = !directionLocked && metadataMode != ReadingMode.WEBTOON

        val preferences = NativeReaderSettings(api, seriesId)
        try {
            preferences.load()
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (error: ReaderHttpError) {
            if (error.status in listOf(401, 403, 409)) throw error
        } catch (_: Exception) {
            // Settings can be loaded on the next launch. The reader uses its defaults meanwhile.
        }
        settings = preferences
    }

    private fun inspectWebtoon() {
        val current = book ?: return
        if (!detectWebtoon || inferredWebtoon ||
            settings?.choice("mode", ReadingMode.AUTO) != ReadingMode.AUTO
        ) return
        inspecting?.cancel()
        inspecting = readerScope.launch {
            try {
                val samples = coroutineScope {
                    pages.take(5).map { sample ->
                        async {
                            try {
                                store.size(current, sample).ratio
                            } catch (cancel: CancellationException) {
                                throw cancel
                            } catch (_: Exception) {
                                0f
                            } catch (_: LinkageError) {
                                0f
                            }
                        }
                    }.map { it.await() }
                }
                if (book == current && (samples.any { it >= 3.5f } || samples.count { it >= 2.5f } >= 2)) {
                    inferredWebtoon = true
                    renderViewer()
                }
            } catch (cancel: CancellationException) {
                throw cancel
            }
        }
    }

    private fun loadNeighbors(current: ReaderBook) {
        neighbors = readerScope.launch {
            coroutineScope {
                for (forward in listOf(false, true)) launch {
                    try {
                        val sibling = api.sibling(current, forward)
                        if (book == current) {
                            setNeighbor(forward, sibling)
                            viewer?.refreshTransitions()
                        }
                    } catch (cancel: CancellationException) {
                        throw cancel
                    } catch (_: Exception) {
                        // An explicit transition will retry the lookup.
                    }
                }
            }
        }
    }

    private fun setNeighbor(forward: Boolean, sibling: ReaderBook?) {
        if (forward) {
            next = sibling
            nextKnown = true
            nextButton.isEnabled = sibling != null
        } else {
            previous = sibling
            previousKnown = true
            previousButton.isEnabled = sibling != null
        }
    }

    override fun transitionText(forward: Boolean): String? = if (forward) {
        if (nextKnown) next?.title else "下一卷"
    } else {
        if (previousKnown) previous?.title else "上一卷"
    }

    override fun transition(forward: Boolean) {
        val current = book ?: return
        if (closing || opening?.isActive == true || changingVolume?.isActive == true) return
        changingVolume = readerScope.launch {
            try {
                val known = if (forward) nextKnown else previousKnown
                val sibling = if (known) (if (forward) next else previous) else api.sibling(current, forward)
                setNeighbor(forward, sibling)
                viewer?.refreshTransitions()
                if (sibling == null) {
                    Toast.makeText(this@NativeReaderActivity, if (forward) "已到最后一卷" else "已到第一卷", Toast.LENGTH_SHORT).show()
                    return@launch
                }
                progress?.flush()
                openBook(sibling.id, if (forward) 1 else Int.MAX_VALUE)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                Toast.makeText(this@NativeReaderActivity, errorText(error), Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun renderViewer(force: Boolean = false) {
        val current = book ?: return
        val preferences = settings ?: return
        val config = resources.configuration
        val mode = preferences.choice("mode", ReadingMode.AUTO).let {
            if (it == ReadingMode.AUTO) {
                if (inferredWebtoon) ReadingMode.WEBTOON else metadataMode
            } else it
        }
        val spread = preferences.choice("spread", SpreadMode.AUTO)
        val double = (mode == ReadingMode.RTL || mode == ReadingMode.LTR) &&
            (spread == SpreadMode.DOUBLE || (spread == SpreadMode.AUTO &&
                (config.orientation == Configuration.ORIENTATION_LANDSCAPE || config.smallestScreenWidthDp >= 600)))
        val nextConfig = ViewerConfig(mode, double, preferences.boolean("shiftDoublePages", false),
            preferences.boolean("cropBorders", true))
        if (force || viewerConfig != nextConfig) {
            removeViewer()
            ready = false
            viewerConfig = nextConfig
            viewer = if (mode == ReadingMode.WEBTOON) {
                WebtoonViewer(this, readerScope, store, current, pages, nextConfig.crop, this, page)
            } else {
                PagerViewer(this, readerScope, store, current, pages, mode, nextConfig.double, nextConfig.shift, nextConfig.crop, this, page)
            }
            viewport.addView(viewer!!.view, FrameLayout.LayoutParams(-1, -1))
            slider.layoutDirection = if (mode == ReadingMode.RTL) View.LAYOUT_DIRECTION_RTL else View.LAYOUT_DIRECTION_LTR
        }
        previousButton.isEnabled = !previousKnown || previous != null
        nextButton.isEnabled = !nextKnown || next != null
        applyAppearance()
    }

    private fun removeViewer() {
        viewer?.recycle()
        viewer = null
        viewerConfig = null
        lastPageError = null
        viewport.removeAllViews()
    }

    override fun viewed(page: Int) {
        val current = book ?: return
        if (closing || (ready && this.page == page)) return
        this.page = page
        ready = true
        updatePageLabel()
        if (resumed) {
            progress?.viewed(current, page, pages.size)
            prefetchNext()
        }
    }

    private fun prefetchNext() {
        val current = book ?: return
        prefetch?.cancel()
        val upcoming = pages.subList(page, minOf(page + 4, pages.size))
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

    private fun updatePageLabel() {
        counter.text = "$page / ${pages.size}"
        if (!slider.isPressed) slider.progress = page - 1
    }

    override fun tap(x: Float, y: Float) {
        val preferences = settings ?: return
        val current = viewer ?: return
        val layout = preferences.choice("tapLayout", TapLayout.RIGHT_AND_LEFT)
        val invert = preferences.choice("tapInvert", TapInvert.NONE)
        when (val action = layout.action(x, y, invert)) {
            TapAction.MENU -> toggleControls()
            TapAction.PREVIOUS -> current.move(false)
            TapAction.NEXT -> current.move(true)
            TapAction.LEFT, TapAction.RIGHT -> {
                val right = action == TapAction.RIGHT
                if (current is PagerViewer) current.moveSide(right)
                else current.move(right)
            }
        }
    }

    override fun pageError(error: Throwable) {
        if (closing || lastPageError === error) return
        val current = book ?: return
        lastPageError = error
        if (error is ReaderHttpError && error.archiveLocked) {
            requestUnlock(current.id, error.code == "ARCHIVE_PASSWORD_INVALID") { renderViewer(force = true) }
        } else if (error is ReaderHttpError && error.status in listOf(401, 403, 409)) {
            showError(errorText(error), null)
        }
    }

    private fun requestUnlock(id: String, invalid: Boolean, unlocked: () -> Unit) {
        if (unlockDialog != null || closing || isFinishing || isDestroyed) return
        if (!resumed) {
            pendingUnlock = PendingUnlock(id, invalid, unlocked)
            return
        }
        pendingUnlock = null
        val password = EditText(this).apply {
            hint = "解压密码"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            isSaveEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            if (invalid) error = "密码不正确"
        }
        val box = FrameLayout(this).apply {
            setPadding(dp(24), dp(8), dp(24), 0)
            addView(password, FrameLayout.LayoutParams(-1, -2))
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle("解锁加密归档")
            .setView(box)
            .setNegativeButton("取消", null)
            .setPositiveButton("解锁", null)
            .create()
        unlockDialog = dialog
        var verifying: Job? = null
        dialog.setOnDismissListener {
            verifying?.cancel()
            password.text?.clear()
            unlockDialog = null
        }
        dialog.setOnShowListener {
            val button = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            button.setOnClickListener {
                val value = password.text?.toString().orEmpty()
                if (value.isEmpty()) {
                    password.error = "请输入解压密码"
                    return@setOnClickListener
                }
                button.isEnabled = false
                verifying = readerScope.launch {
                    try {
                        api.unlock(id, value)
                        dialog.dismiss()
                        unlocked()
                    } catch (cancel: CancellationException) {
                        throw cancel
                    } catch (error: Exception) {
                        password.error = when {
                            error is ReaderHttpError && error.archiveLocked -> "密码不正确，请重试"
                            else -> errorText(error)
                        }
                        button.isEnabled = true
                    }
                }
            }
        }
        dialog.show()
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }

    private fun showLoading(message: String) {
        statusText.text = message
        status.visibility = View.VISIBLE
        spinner.visibility = View.VISIBLE
        retry.visibility = View.GONE
    }

    private fun showError(message: String, action: (() -> Unit)?) {
        retryOpen = action
        statusText.text = message
        status.visibility = View.VISIBLE
        spinner.visibility = View.GONE
        retry.visibility = if (action == null) View.GONE else View.VISIBLE
    }

    private fun errorText(error: Throwable): String = when ((error as? ReaderHttpError)?.status) {
        401, 409 -> "登录账号已更改或会话已过期，请返回书架重新打开。"
        403 -> "当前账号没有操作权限。"
        404 -> "此卷不存在或当前账号无法访问。"
        else -> "请求失败，请检查连接后重试。"
    }

    override fun toggleControls() {
        showChrome = !showChrome
        applyAppearance()
    }

    private fun applyAppearance() {
        if (!::root.isInitialized) return
        val preferences = settings
        val sessionBackground = preferences?.choice("background", ReaderBackground.BLACK) ?: ReaderBackground.BLACK
        val background = sessionBackground.color(resources.configuration)
        root.setBackgroundColor(background)
        (preferences?.choice("filter", ReaderFilter.NONE) ?: ReaderFilter.NONE).apply(viewport)
        val brightness = preferences?.number("brightness", 0)?.coerceIn(0, 100) ?: 0
        val safe = preferences?.boolean("avoidCutout", true) != false
        window.attributes = window.attributes.apply {
            screenBrightness = if (brightness == 0) WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            else brightness.toFloat() / 100
            if (Build.VERSION.SDK_INT >= 28) {
                layoutInDisplayCutoutMode = if (safe) WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_NEVER
                else WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        topBar.visibility = if (showChrome) View.VISIBLE else View.GONE
        lowerPanel.visibility = if (showChrome && book != null) View.VISIBLE else View.GONE
        val hideBars = preferences?.boolean("immersive", true) != false && !showChrome
        val darkIcons = !showChrome && Color.luminance(background) > .5f
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.let { controller ->
                controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                val lightBars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                controller.setSystemBarsAppearance(if (darkIcons) lightBars else 0, lightBars)
                if (hideBars) controller.hide(WindowInsets.Type.systemBars())
                else controller.show(WindowInsets.Type.systemBars())
            }
        } else {
            val visibility = if (hideBars) View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION else 0
            val icons = if (darkIcons) View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR else 0
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or visibility or icons
        }
        root.requestApplyInsets()
    }

    private fun showSettings() {
        val preferences = settings ?: return
        val controls = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(8), dp(16), dp(12))
        }
        val seriesOnly = SwitchCompat(this).apply { text = "仅设置当前系列" }
        controls.addView(seriesOnly)
        val refreshers = mutableListOf<() -> Unit>()

        fun save(field: String, value: Any, globalOnly: Boolean = false) {
            if (field == "mode" && value != ReadingMode.AUTO.name) inspecting?.cancel()
            preferences.update(field, value, !globalOnly && seriesOnly.isChecked) {
                if (!closing && !isFinishing && !isDestroyed) {
                    Toast.makeText(this@NativeReaderActivity, "阅读设置暂未同步", Toast.LENGTH_SHORT).show()
                }
            }
            renderViewer()
            if (field == "mode") inspectWebtoon()
            refreshers.forEach { it() }
        }

        fun choice(
            name: String,
            field: String,
            options: List<Pair<String, Any>>,
            current: (Boolean) -> Any,
            globalOnly: Boolean = false,
        ) {
            val button = Button(this).apply { isAllCaps = false }
            val refresh = {
                val value = current(globalOnly || !seriesOnly.isChecked)
                val label = options.firstOrNull { it.second == value }?.first.orEmpty()
                button.text = "$name · $label"
            }
            button.setOnClickListener {
                val seriesScope = !globalOnly && seriesOnly.isChecked
                val choices = if (seriesScope) options + ("沿用全局" to JSONObject.NULL) else options
                val value = if (seriesScope && !preferences.hasOverride(field)) JSONObject.NULL else current(!seriesScope)
                AlertDialog.Builder(this)
                    .setTitle(name)
                    .setSingleChoiceItems(choices.map { it.first }.toTypedArray(), choices.indexOfFirst { it.second == value }) { dialog, index ->
                        save(field, choices[index].second, globalOnly)
                        dialog.dismiss()
                    }
                    .setNegativeButton("取消", null)
                    .show()
            }
            controls.addView(button)
            refreshers.add(refresh)
            refresh()
        }

        fun toggle(name: String, field: String, default: Boolean) {
            choice(name, field, listOf("开启" to true, "关闭" to false),
                { global -> preferences.boolean(field, default, global) })
        }

        choice("阅读模式", "mode", ReadingMode.entries.map { it.label to it.name },
            { preferences.choice("mode", ReadingMode.AUTO, it).name })
        choice("双页模式", "spread", SpreadMode.entries.map { it.label to it.name },
            { preferences.choice("spread", SpreadMode.AUTO, it).name })
        toggle("双页错位（首页单放）", "shiftDoublePages", false)
        toggle("自动裁切白边", "cropBorders", true)
        choice("点击区", "tapLayout", TapLayout.entries.map { it.label to it.name },
            { preferences.choice("tapLayout", TapLayout.RIGHT_AND_LEFT, it).name })
        choice("点击区翻转", "tapInvert", TapInvert.entries.map { it.label to it.name },
            { preferences.choice("tapInvert", TapInvert.NONE, it).name })
        toggle("音量键翻页", "volumeKeys", false)
        toggle("反转音量键", "invertVolumeKeys", false)
        toggle("沉浸全屏", "immersive", true)
        toggle("避开屏幕刘海", "avoidCutout", true)
        choice("背景颜色", "background", ReaderBackground.entries.map { it.label to it.name },
            { preferences.choice("background", ReaderBackground.BLACK, it).name })
        choice("图像滤镜", "filter", ReaderFilter.entries.map { it.label to it.name },
            { preferences.choice("filter", ReaderFilter.NONE, it).name })
        val levels = listOf("跟随系统" to 0) + listOf(5, 10, 20, 35, 50, 65, 80, 100).map { "$it%" to it }
        choice("屏幕亮度", "brightness", levels, { preferences.number("brightness", 0, it) })
        choice("默认阅读器", "useWebReader", listOf("原生" to false, "网页" to true),
            { preferences.webDefault() }, globalOnly = true)
        if (!incognito) {
            controls.addView(action("在网页阅读器中打开本卷") {
                launchWeb = true
                finish()
            })
        }
        seriesOnly.setOnCheckedChangeListener { _, _ -> refreshers.forEach { it() } }

        AlertDialog.Builder(this)
            .setTitle("阅读设置")
            .setView(ScrollView(this).apply { addView(controls) })
            .setPositiveButton("完成", null)
            .show()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val preferences = settings
        val up = event.keyCode == KeyEvent.KEYCODE_VOLUME_UP
        if ((up || event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) &&
            viewer != null && unlockDialog == null && preferences?.boolean("volumeKeys", false) == true
        ) {
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                viewer?.move(up == preferences.boolean("invertVolumeKeys", false))
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        renderViewer()
        applyAppearance()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) applyAppearance()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (::api.isInitialized && !api.session.current()) {
            finish()
            return
        }
        val current = book
        if (ready && current != null) {
            progress?.viewed(current, page, pages.size)
            prefetchNext()
        }
        applyAppearance()
        val deferred = pendingUnlock
        if (deferred != null && !closing && !isFinishing && !isDestroyed) {
            pendingUnlock = null
            requestUnlock(deferred.bookId, deferred.invalid, deferred.unlocked)
        }
    }

    override fun onPause() {
        resumed = false
        prefetch?.cancel()
        progress?.flush()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        book?.let {
            outState.putString("bookId", it.id)
            outState.putInt("page", page)
        }
        super.onSaveInstanceState(outState)
    }

    override fun finish() {
        if (closing) return
        closing = true
        pendingUnlock = null
        prefetch?.cancel()
        readerScope.launch {
            withTimeoutOrNull(6_500) { progress?.flush()?.join() }
            if (progress?.hasPending == true && api.session.current()) {
                Toast.makeText(this@NativeReaderActivity, "阅读进度暂未同步", Toast.LENGTH_SHORT).show()
            }
            val changed = progress?.changed.orEmpty()
            val result = Intent()
            book?.let { current ->
                result.putExtra("bookId", current.id).putExtra("page", page)
                if (launchWeb) {
                    val url = Uri.parse(api.origin.url).buildUpon()
                        .appendPath("reader").appendPath("series").appendPath(seriesId)
                        .appendPath("book").appendPath(current.id).appendQueryParameter("page", page.toString())
                        .build()
                    result.data = url
                }
            }
            if (changed.isNotEmpty()) {
                val updates = JSONArray()
                changed.toList().takeLast(64).forEach {
                    updates.put(JSONObject().put("bookId", it.book.id).put("seriesId", it.book.seriesId)
                        .put("page", it.page).put("total", it.total))
                }
                result.putExtra("progress", updates.toString()).putExtra("userId", api.userId)
            }
            if (changed.isNotEmpty() || launchWeb) setResult(RESULT_OK, result)
            finishActivity()
        }
    }

    private fun finishActivity() {
        super.finish()
    }

    override fun onDestroy() {
        pendingUnlock = null
        unlockDialog?.dismiss()
        if (::viewport.isInitialized) removeViewer()
        readerScope.cancel()
        if (::store.isInitialized) ReaderWrites.scope.launch(Dispatchers.IO) { store.close() }
        super.onDestroy()
    }

    companion object {
        private fun validId(id: String) = id.matches(Regex("[A-Za-z0-9_-]+"))

        @JvmStatic
        fun launch(
            host: Activity, requestCode: Int, origin: String, local: Boolean, sessionKey: String,
            seriesId: String, bookId: String, page: Int, incognito: Boolean,
        ): Boolean {
            val intent = Intent(host, NativeReaderActivity::class.java)
                .putExtra("origin", origin).putExtra("local", local).putExtra("sessionKey", sessionKey)
                .putExtra("seriesId", seriesId).putExtra("bookId", bookId).putExtra("page", page)
                .putExtra("incognito", incognito)
            host.startActivityForResult(intent, requestCode)
            return true
        }
    }
}

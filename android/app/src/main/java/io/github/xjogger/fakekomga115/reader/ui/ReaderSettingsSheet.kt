// SPDX-License-Identifier: Apache-2.0
// Reader settings sheet adapted from Mihon v0.21.3 (Mihon Open Source Project).
package io.github.xjogger.fakekomga115.reader.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.github.xjogger.fakekomga115.reader.data.LowBandwidthState
import io.github.xjogger.fakekomga115.reader.model.ColorFilterBlendMode
import io.github.xjogger.fakekomga115.reader.model.EinkDefaultFlashInterval
import io.github.xjogger.fakekomga115.reader.model.FlashColor
import io.github.xjogger.fakekomga115.reader.model.NavBarMode
import io.github.xjogger.fakekomga115.reader.model.ReaderBackground
import io.github.xjogger.fakekomga115.reader.model.ReaderConfigSnapshot
import io.github.xjogger.fakekomga115.reader.model.ReaderOrientation
import io.github.xjogger.fakekomga115.reader.model.ReadingMode
import io.github.xjogger.fakekomga115.reader.model.ScaleType
import io.github.xjogger.fakekomga115.reader.model.SpreadCombineMode
import io.github.xjogger.fakekomga115.reader.model.TapInvert
import io.github.xjogger.fakekomga115.reader.model.TapLayout
import io.github.xjogger.fakekomga115.reader.model.ZoomStart
import io.github.xjogger.fakekomga115.reader.viewer.DownsampleFilter
import kotlin.math.roundToInt

internal enum class ReaderQuickSetting { MODE, ORIENTATION }

internal data class ReaderSettingControls(
    val perSeries: Boolean,
    val onScope: (Boolean) -> Unit,
    val hasOverride: (String) -> Boolean,
    val hasAnyOverride: Boolean,
    val onClear: (String) -> Unit,
    val onReset: () -> Unit,
    val onChange: (String, Any, Boolean) -> Unit,
    val onPreview: (String, Int) -> Unit,
) {
    fun change(field: String, value: Any) = onChange(field, value, perSeries)
}

internal const val ReaderColorTab = 2

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReaderSettingsSheet(
    config: ReaderConfigSnapshot,
    effectiveMode: ReadingMode,
    fallbackMode: ReadingMode,
    controls: ReaderSettingControls,
    selectedTab: Int,
    onTabChange: (Int) -> Unit,
    onDismiss: () -> Unit,
    showLowBandwidth: Boolean = false,
    lowBandwidthState: LowBandwidthState? = null,
    savingLowBandwidth: Boolean = false,
    onLowBandwidthChange: (Boolean) -> Unit = {},
    waterRippleSupported: Boolean = EinkWaterRipple.process.isSupported,
    onMarkEinkProbeBaseline: (() -> Unit)? = null,
    onReportEinkProbe: (() -> Unit)? = null,
    einkProbeBaselineMarked: Boolean = false,
    einkProbeBusy: Boolean = false,
) {
    val einkMode = LocalReaderEinkMode.current
    val colorPreview = selectedTab == ReaderColorTab
    val scrim = if (colorPreview) Color.Transparent else Color.Black.copy(alpha = 0.48f)
    val blocks = SettingBlocks(einkMode).apply {
        when (selectedTab) {
            0 -> readingModePage(config, effectiveMode, fallbackMode, controls)
            1 -> {
                if (showLowBandwidth) {
                    lowBandwidthBlocks(lowBandwidthState, savingLowBandwidth, onLowBandwidthChange)
                }
                generalSettingsPage(
                    config,
                    controls,
                    waterRippleSupported && effectiveMode.isHorizontalPaged,
                    onMarkEinkProbeBaseline = onMarkEinkProbeBaseline,
                    onReportEinkProbe = onReportEinkProbe,
                    einkProbeBaselineMarked = einkProbeBaselineMarked,
                    einkProbeBusy = einkProbeBusy,
                )
            }
            ReaderColorTab -> colorFilterPage(config, controls)
        }
    }
    if (einkMode) {
        key(selectedTab, controls.perSeries) {
            val scope = einkScopeBlocks(controls)
            EinkModalSheet(
                onDismiss, "阅读设置", scrim, colorPreview,
                header = { ReaderSettingsTabs(selectedTab, onTabChange) },
                blocks = scope + blocks.items,
                pinnedCount = scope.size,
                compactHeader = { ReaderSettingsTabs(selectedTab, onTabChange, onDismiss) },
            )
        }
    } else {
        val height = LocalConfiguration.current.screenHeightDp.dp * if (colorPreview) 0.55f else 0.82f
        ReaderModalSheet(onDismiss, scrim, clearDim = true) {
            Column(Modifier.fillMaxWidth().heightIn(max = height)) {
                ScopeControls(controls)
                ReaderSettingsTabs(selectedTab, onTabChange)
                key(selectedTab, controls.perSeries) {
                    Column(
                        Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        blocks.items.forEach { it() }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ReaderSettingsTabs(
    selectedTab: Int,
    onTabChange: (Int) -> Unit,
    onDismiss: (() -> Unit)? = null,
) {
    val labels = listOf("阅读模式", "常规", "色彩滤镜")
    if (LocalReaderEinkMode.current) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = if (onDismiss == null) 16.dp else 8.dp),
            horizontalArrangement = Arrangement.spacedBy(if (onDismiss == null) 0.dp else 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(Modifier.weight(1f).selectableGroup()) {
                labels.forEachIndexed { index, label ->
                    val selected = selectedTab == index
                    val weight = if (onDismiss == null) 1f else label.length + 1f
                    Box(
                        Modifier.weight(weight).heightIn(min = 32.dp)
                            .background(if (selected) Color.Black else Color.White)
                            .border(1.dp, Color.Black)
                            .selectable(selected = selected, role = Role.Tab, onClick = { onTabChange(index) })
                            .padding(4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            label, color = if (selected) Color.White else Color.Black,
                            style = MaterialTheme.typography.labelMedium, textAlign = TextAlign.Center,
                        )
                    }
                }
            }
            if (onDismiss != null) EinkButton("关闭", onClick = onDismiss)
        }
    } else {
        PrimaryTabRow(
            selectedTabIndex = selectedTab,
            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            contentColor = MaterialTheme.colorScheme.onSurface,
        ) {
            labels.forEachIndexed { index, label ->
                Tab(
                    selected = selectedTab == index,
                    onClick = { onTabChange(index) },
                    selectedContentColor = MaterialTheme.colorScheme.primary,
                    unselectedContentColor = MaterialTheme.colorScheme.onSurface,
                    text = { Text(label) },
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReaderQuickSettingsSheet(
    setting: ReaderQuickSetting,
    config: ReaderConfigSnapshot,
    effectiveMode: ReadingMode,
    effectiveOrientation: ReaderOrientation,
    fallbackMode: ReadingMode,
    controls: ReaderSettingControls,
    onDismiss: () -> Unit,
) {
    val isMode = setting == ReaderQuickSetting.MODE
    val label = if (isMode) "阅读模式" else "屏幕旋转"
    val current = if (isMode) effectiveMode.label else effectiveOrientation.label
    val einkMode = LocalReaderEinkMode.current
    val blocks = SettingBlocks(einkMode).apply {
        if (isMode) {
            choices(null, "mode", config.mode, ReadingMode.entries, { modeLabel(it, fallbackMode) }, controls, onDismiss)
        } else {
            choices(null, "orientation", config.orientation, ReaderOrientation.entries, { it.label }, controls, onDismiss)
        }
    }
    val currentBlock: @Composable () -> Unit = {
        Text(
            "当前：$current",
            Modifier.padding(vertical = 4.dp),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    if (einkMode) {
        key(controls.perSeries) {
            EinkModalSheet(onDismiss, label, blocks = listOf(currentBlock) + einkScopeBlocks(controls) + blocks.items)
        }
    } else {
        ReaderModalSheet(onDismiss) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 16.dp)) {
                Column(Modifier.padding(horizontal = 16.dp)) {
                    Text(label, style = MaterialTheme.typography.titleLarge)
                    currentBlock()
                }
                ScopeControls(controls)
                Column(Modifier.padding(horizontal = 16.dp)) { blocks.items.forEach { it() } }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReaderModalSheet(
    onDismiss: () -> Unit,
    scrim: Color = Color.Black.copy(alpha = 0.32f),
    clearDim: Boolean = false,
    content: @Composable () -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurface,
        scrimColor = scrim,
    ) {
        ReaderSheetSystemBars(clearDim)
        content()
    }
}

private fun einkScopeBlocks(controls: ReaderSettingControls): List<@Composable () -> Unit> = buildList {
    add {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            EinkButton("当前系列", selected = controls.perSeries) {
                if (!controls.perSeries) controls.onScope(true)
            }
            EinkButton("全局默认", selected = !controls.perSeries) {
                if (controls.perSeries) controls.onScope(false)
            }
        }
    }
    if (controls.hasAnyOverride) add { EinkButton("重置本系列覆盖", onClick = controls.onReset) }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ScopeControls(controls: ReaderSettingControls) {
    FlowRow(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        ReaderFilterChip(
            selected = controls.perSeries,
            onClick = { if (!controls.perSeries) controls.onScope(true) },
            label = { Text("当前系列") },
        )
        ReaderFilterChip(
            selected = !controls.perSeries,
            onClick = { if (controls.perSeries) controls.onScope(false) },
            label = { Text("全局默认") },
        )
        if (controls.hasAnyOverride) {
            ReaderTextButton(onClick = controls.onReset) { Text("重置本系列覆盖") }
        }
    }
}

private fun SettingBlocks.readingModePage(
    config: ReaderConfigSnapshot,
    effectiveMode: ReadingMode,
    fallbackMode: ReadingMode,
    controls: ReaderSettingControls,
) {
    choices("阅读模式", "mode", config.mode, ReadingMode.entries, { modeLabel(it, fallbackMode) }, controls)
    choices("屏幕旋转", "orientation", config.orientation, ReaderOrientation.entries, { it.label }, controls)
    if (effectiveMode.isWebtoonType) {
        numberSetting("侧边留白", "webtoonSidePadding", config.webtoonSidePadding, 0..25, controls, suffix = "%")
        toggle("双击缩放", "webtoonDoubleTapZoom", config.webtoonDoubleTapZoom, controls)
        toggle("禁止缩小至原宽以下", "webtoonDisableZoomOut", config.webtoonDisableZoomOut, controls)
        toggle("自动裁切白边", "cropBordersWebtoon", config.cropBordersWebtoon, controls)
        toggle("宽幅双页自动拆分", "webtoonDualPageSplit", config.webtoonDualPageSplit, controls)
        if (config.webtoonDualPageSplit) {
            toggle("反转拆分顺序", "webtoonDualPageInvert", config.webtoonDualPageInvert, controls)
        } else {
            toggle("旋转宽幅双页适配屏幕", "webtoonDualPageRotate", config.webtoonDualPageRotate, controls)
            if (config.webtoonDualPageRotate) {
                toggle("反向旋转 180°", "webtoonDualPageRotateInvert", config.webtoonDualPageRotateInvert, controls)
            }
        }
        choices("点击区域方案", "webtoonTapLayout", config.webtoonTapLayout, TapLayout.entries, { it.label }, controls)
        choices("点击区翻转", "webtoonTapInvert", config.webtoonTapInvert, TapInvert.entries, { it.label }, controls)
    } else {
        choices("缩放类型", "scaleType", config.scaleType, ScaleType.entries, { it.label }, controls)
        choices("缩放起始位置", "zoomStart", config.zoomStart, ZoomStart.entries, { it.label }, controls)
        toggle("横屏自动缩放宽图", "landscapeZoom", config.landscapeZoom, controls)
        toggle("点击翻页优先平移宽图", "navigateToPan", config.navigateToPan, controls)
        toggle("自动裁切白边", "cropBordersPager", config.cropBordersPager, controls)
        toggle("宽幅双页自动拆分", "dualPageSplit", config.dualPageSplit, controls)
        if (config.dualPageSplit) {
            toggle("反转拆分顺序", "dualPageInvert", config.dualPageInvert, controls)
        } else {
            toggle("旋转宽幅双页适配屏幕", "dualPageRotateToFit", config.dualPageRotateToFit, controls)
            if (config.dualPageRotateToFit) {
                toggle("反向旋转 180°", "dualPageRotateToFitInvert", config.dualPageRotateToFitInvert, controls)
            }
            choices("单页并排合并双页", "spreadCombine", config.spreadCombine, SpreadCombineMode.entries, { it.label }, controls)
            if (config.spreadCombine != SpreadCombineMode.NONE) {
                toggle("双页首页单放偏移", "shiftDoublePages", config.shiftDoublePages, controls)
            }
        }
        choices("点击区域方案", "pagerTapLayout", config.pagerTapLayout, TapLayout.entries, { it.label }, controls)
        choices("点击区翻转", "pagerTapInvert", config.pagerTapInvert, TapInvert.entries, { it.label }, controls)
    }
}

private const val LowBandwidthScope = "账号级同步，适用于两种模式"

private fun SettingBlocks.lowBandwidthBlocks(
    state: LowBandwidthState?,
    saving: Boolean,
    onChange: (Boolean) -> Unit,
) {
    val detail = when {
        state?.policy == "force_on" -> "管理员已全服强制开启"
        state == null -> "当前服务器的省流设置不可用"
        else -> null
    }
    val inlineDescriptions = if (einkMode) emptyList() else listOfNotNull(LowBandwidthScope, detail)
    add { LowBandwidthToggle(state, saving, onChange, inlineDescriptions) }
    if (einkMode) {
        add { LowBandwidthDescription(LowBandwidthScope) }
        if (detail != null) add { LowBandwidthDescription(detail) }
    }
}

@Composable
private fun LowBandwidthToggle(
    state: LowBandwidthState?,
    saving: Boolean,
    onChange: (Boolean) -> Unit,
    descriptions: List<String>,
) {
    val forced = state?.policy == "force_on"
    val checked = forced || state?.effective == true
    val enabled = state != null && !forced && !saving
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(
            value = checked, enabled = enabled, role = Role.Switch, onValueChange = onChange,
        ),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text("省流模式（压缩至 1280px）", style = MaterialTheme.typography.bodyMedium)
            descriptions.forEach { LowBandwidthDescription(it) }
        }
        SettingSwitch(checked, enabled)
    }
}

@Composable
private fun LowBandwidthDescription(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

private fun SettingBlocks.generalSettingsPage(
    config: ReaderConfigSnapshot,
    controls: ReaderSettingControls,
    showWaterRipple: Boolean,
    onMarkEinkProbeBaseline: (() -> Unit)? = null,
    onReportEinkProbe: (() -> Unit)? = null,
    einkProbeBaselineMarked: Boolean = false,
    einkProbeBusy: Boolean = false,
) {
    if (!einkMode) choices("背景颜色", "background", config.background, ReaderBackground.entries, { it.label }, controls)
    choices("缩放采样", "downsampleFilter", config.downsampleFilter, DownsampleFilter.entries, { it.label }, controls)
    if (!einkMode) toggle("翻页平滑动画", "pageTransitions", config.pageTransitions, controls)
    if (showWaterRipple) {
        choices(
            "水波纹翻页", "waterRippleMode", config.waterRippleMode, WaterRippleMode.entries, { it.label },
            controls.copy(perSeries = false),
        )
    }
    toggle("显示底部页码", "showPageNumber", config.showPageNumber, controls)
    toggle("全屏沉浸模式", "fullscreen", config.fullscreen, controls)
    if (config.fullscreen) toggle("延伸至刘海/挖孔区域", "drawUnderCutout", config.drawUnderCutout, controls)
    toggle("保持屏幕常亮", "keepScreenOn", config.keepScreenOn, controls)
    toggle("始终显示切卷过渡页", "alwaysShowChapterTransition", config.alwaysShowChapterTransition, controls)
    toggle(if (einkMode) "显示点击区引导" else "显示点击区彩色引导", "showTapZonesOverlay", config.showTapZonesOverlay, controls)
    choices(if (einkMode) "页码按钮位置" else "进度滑块位置", "navBarMode", config.navBarMode, NavBarMode.entries, { it.label }, controls)
    if (config.navBarMode != NavBarMode.BOTTOM) {
        numberSetting(if (einkMode) "侧栏高度" else "侧面滑块高度", "verticalNavHeightPercent", config.verticalNavHeightPercent, 65..100, controls, suffix = "%")
        if (config.navBarMode == NavBarMode.PORTRAIT_VERTICAL || config.navBarMode == NavBarMode.LANDSCAPE_VERTICAL) {
            toggle(if (einkMode) "侧栏靠右" else "侧面滑块靠右", "verticalNavSideRight", config.verticalNavSideRight, controls)
        }
    }
    if (!einkMode) toggle("音量键翻页", "volumeKeys", config.volumeKeys, controls)
    if (einkMode || config.volumeKeys) toggle("反转音量键", "invertVolumeKeys", config.invertVolumeKeys, controls)
    toggle(if (einkMode) "自定义全刷间隔" else "墨水屏刷新消残影", "flashOnPageChange", config.flashOnPageChange, controls)
    if (config.flashOnPageChange) {
        if (!einkMode) {
            choices("闪屏颜色", "flashColor", config.flashColor, FlashColor.entries, { it.label }, controls)
            numberSetting("闪屏时长", "flashDurationMillis", config.flashDurationMillis, 100..1500, controls, step = 50, suffix = " ms")
        }
        numberSetting(if (einkMode) "全刷间隔" else "闪屏间隔", "flashEveryPages", config.flashEveryPages, 1..10, controls, suffix = " 页")
    } else if (einkMode) {
        add { Text("默认每 $EinkDefaultFlashInterval 次翻页全刷一次。", style = MaterialTheme.typography.bodySmall) }
    }
    if (einkMode && onMarkEinkProbeBaseline != null && onReportEinkProbe != null) {
        add { Text("墨水屏硬件探测（免 ADB）", style = MaterialTheme.typography.titleSmall) }
        add {
            Text(
                when {
                    einkProbeBusy -> "正在探测并上报硬件信息…"
                    einkProbeBaselineMarked -> "已记录基线，切换系统阅读器翻页后可切回上报"
                    else -> "先记录基线，切到系统阅读器翻页后再切回上报"
                },
                style = MaterialTheme.typography.bodySmall,
            )
        }
        add {
            EinkButton("记录基线（翻页前点）", Modifier.fillMaxWidth(), enabled = !einkProbeBusy) {
                onMarkEinkProbeBaseline()
            }
        }
        add {
            EinkButton("探测并上报硬件信息", Modifier.fillMaxWidth(), enabled = !einkProbeBusy) {
                onReportEinkProbe()
            }
        }
    }
    if (einkMode) return
    add { Text("默认阅读器", style = MaterialTheme.typography.titleSmall) }
    add { DefaultReaderChoices(config, controls) }
}

@Composable
private fun DefaultReaderChoices(config: ReaderConfigSnapshot, controls: ReaderSettingControls) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        ReaderFilterChip(
            !config.useWebReader,
            onClick = { controls.onChange("useWebReader", false, false) },
            label = { Text("原生 Mihon 阅读器") },
        )
        ReaderFilterChip(
            config.useWebReader,
            onClick = { controls.onChange("useWebReader", true, false) },
            label = { Text("网页内置阅读器") },
        )
    }
}

private fun SettingBlocks.colorFilterPage(config: ReaderConfigSnapshot, controls: ReaderSettingControls) {
    toggle("自定义亮度", "customBrightness", config.customBrightness, controls)
    if (config.customBrightness) {
        numberSetting("亮度", "customBrightnessValue", config.customBrightnessValue, -75..100, controls, suffix = "%", preview = true)
    }
    toggle("色彩滤镜叠加", "colorFilterEnabled", config.colorFilterEnabled, controls)
    if (config.colorFilterEnabled) {
        numberSetting("红色 R", "colorFilterR", config.colorFilterR, 0..255, controls, preview = true)
        numberSetting("绿色 G", "colorFilterG", config.colorFilterG, 0..255, controls, preview = true)
        numberSetting("蓝色 B", "colorFilterB", config.colorFilterB, 0..255, controls, preview = true)
        numberSetting("不透明度 A", "colorFilterA", config.colorFilterA, 0..255, controls, preview = true)
        choices("滤镜混合模式", "colorFilterBlendMode", config.colorFilterBlendMode, ColorFilterBlendMode.entries, { it.label }, controls)
    }
    toggle("灰度模式", "grayscale", config.grayscale, controls)
    toggle("反色模式", "invertedColors", config.invertedColors, controls)
}

private fun modeLabel(mode: ReadingMode, fallback: ReadingMode): String =
    if (mode == ReadingMode.DEFAULT) "默认（当前：${fallback.label}）" else mode.label

private class SettingBlocks(val einkMode: Boolean) {
    val items = mutableListOf<@Composable () -> Unit>()

    fun add(block: @Composable () -> Unit) {
        items += block
    }

    fun <T : Enum<T>> choices(
        title: String?,
        field: String,
        selected: T,
        options: List<T>,
        label: (T) -> String,
        controls: ReaderSettingControls,
        onSelect: () -> Unit = {},
    ) {
        if (!einkMode) {
            add { ChoiceGroup(title, field, selected, options, label, controls, onSelect) }
            return
        }
        if (title != null) add { FieldHeading(title, field, controls) }
        options.chunked(2).forEach { row ->
            add {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    row.forEach { item ->
                        EinkButton(label(item), Modifier.weight(1f), selected = item == selected) {
                            controls.change(field, item.name)
                            onSelect()
                        }
                    }
                }
            }
        }
        if (title == null && controls.perSeries && controls.hasOverride(field)) add { Inherit(field, controls) }
    }

    fun toggle(title: String, field: String, checked: Boolean, controls: ReaderSettingControls) {
        add { ToggleSetting(title, field, checked, controls) }
    }

    fun numberSetting(
        title: String,
        field: String,
        value: Int,
        range: IntRange,
        controls: ReaderSettingControls,
        step: Int = 1,
        suffix: String = "",
        preview: Boolean = false,
    ) {
        add {
            if (einkMode) EinkNumberSetting(title, field, value, range, controls, suffix)
            else SliderSetting(title, field, value, range, controls, step, suffix, preview)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun <T : Enum<T>> ChoiceGroup(
    title: String?,
    field: String,
    selected: T,
    options: List<T>,
    label: (T) -> String,
    controls: ReaderSettingControls,
    onSelect: () -> Unit = {},
) {
    Column {
        if (title != null) FieldHeading(title, field, controls)
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            options.forEach { item ->
                ReaderFilterChip(
                    item == selected,
                    onClick = {
                        controls.change(field, item.name)
                        onSelect()
                    },
                    label = { Text(label(item)) },
                )
            }
        }
        if (title == null) Inherit(field, controls)
    }
}

@Composable
private fun ToggleSetting(title: String, field: String, checked: Boolean, controls: ReaderSettingControls) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).heightIn(min = if (LocalReaderEinkMode.current) 36.dp else 48.dp).toggleable(
                value = checked,
                role = Role.Switch,
                onValueChange = { controls.change(field, it) },
            ),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(title, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            SettingSwitch(checked)
        }
        Inherit(field, controls)
    }
}

@Composable
private fun SettingSwitch(checked: Boolean, enabled: Boolean = true) {
    if (LocalReaderEinkMode.current) {
        Text(
            if (checked) "开" else "关",
            Modifier.background(if (checked) Color.Black else Color.White).border(1.dp, Color.Black)
                .clearAndSetSemantics {}.padding(horizontal = 12.dp, vertical = 4.dp),
            color = if (checked) Color.White else Color.Black,
        )
    } else {
        Switch(checked = checked, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
private fun EinkNumberSetting(
    title: String,
    field: String,
    value: Int,
    range: IntRange,
    controls: ReaderSettingControls,
    suffix: String,
) {
    val shown = value.coerceIn(range)
    val largeRange = range.last - range.first >= 100
    Column {
        FieldHeading(title, field, controls)
        Row(
            Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (largeRange) StepButton(-10, shown, range) { controls.change(field, it) }
            StepButton(-1, shown, range) { controls.change(field, it) }
            Text(
                "$shown$suffix", Modifier.weight(1f), textAlign = TextAlign.Center,
                style = MaterialTheme.typography.bodyMedium,
            )
            StepButton(1, shown, range) { controls.change(field, it) }
            if (largeRange) StepButton(10, shown, range) { controls.change(field, it) }
        }
    }
}

@Composable
private fun StepButton(delta: Int, value: Int, range: IntRange, onChange: (Int) -> Unit) {
    val next = (value + delta).coerceIn(range)
    EinkButton(if (delta > 0) "+$delta" else "$delta", enabled = next != value) { onChange(next) }
}

@Composable
private fun SliderSetting(
    title: String,
    field: String,
    value: Int,
    range: IntRange,
    controls: ReaderSettingControls,
    step: Int = 1,
    suffix: String = "",
    preview: Boolean = false,
) {
    var draft by remember { mutableStateOf<Int?>(null) }
    val shown = draft ?: value.coerceIn(range)
    val increments = (range.last - range.first) / step
    val interactions = rememberEinkControlInteractions()
    Column {
        FieldHeading("$title · $shown$suffix", field, controls)
        Slider(
            value = shown.toFloat(),
            onValueChange = {
                val next = (range.first + ((it - range.first) / step).roundToInt() * step).coerceIn(range)
                if (next != (draft ?: shown)) {
                    draft = next
                    if (preview) controls.onPreview(field, next)
                }
            },
            modifier = Modifier.fillMaxWidth().einkControlIndication(interactions).semantics { contentDescription = title },
            interactionSource = interactions ?: remember { MutableInteractionSource() },
            valueRange = range.first.toFloat()..range.last.toFloat(),
            steps = if (increments <= 40) increments - 1 else 0,
            onValueChangeFinished = {
                draft?.let { controls.change(field, it) }
                draft = null
            },
        )
    }
}

@Composable
private fun FieldHeading(title: String, field: String, controls: ReaderSettingControls) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
        Inherit(field, controls)
    }
}

@Composable
private fun Inherit(field: String, controls: ReaderSettingControls) {
    if (controls.perSeries && controls.hasOverride(field)) {
        if (LocalReaderEinkMode.current) EinkButton("沿用全局") { controls.onClear(field) }
        else ReaderTextButton(onClick = { controls.onClear(field) }) { Text("沿用全局") }
    }
}

@Composable
internal fun ReaderFilterChip(selected: Boolean, onClick: () -> Unit, label: @Composable () -> Unit) {
    val interactions = rememberEinkControlInteractions()
    FilterChip(selected, onClick, label, Modifier.einkControlIndication(interactions), interactionSource = interactions)
}

@Composable
private fun ReaderTextButton(onClick: () -> Unit, content: @Composable () -> Unit) {
    val interactions = rememberEinkControlInteractions()
    TextButton(onClick, Modifier.einkControlIndication(interactions), interactionSource = interactions) { content() }
}

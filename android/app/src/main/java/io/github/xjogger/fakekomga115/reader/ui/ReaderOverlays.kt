// SPDX-License-Identifier: Apache-2.0
// Reader effects and overlays adapted from Mihon v0.21.3 (Mihon Open Source Project).
package io.github.xjogger.fakekomga115.reader.ui

import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.os.Build
import android.view.View
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import io.github.xjogger.fakekomga115.R
import io.github.xjogger.fakekomga115.reader.data.LoadProgressDisplay
import io.github.xjogger.fakekomga115.reader.model.ColorFilterBlendMode
import io.github.xjogger.fakekomga115.reader.model.ReaderConfigSnapshot
import io.github.xjogger.fakekomga115.reader.model.TapAction
import io.github.xjogger.fakekomga115.reader.model.TapInvert
import io.github.xjogger.fakekomga115.reader.model.TapLayout
import kotlin.math.roundToInt

@Composable
internal fun ReaderColorOverlay(config: ReaderConfigSnapshot, modifier: Modifier = Modifier) {
    val dim = if (config.customBrightness) -config.customBrightnessValue.coerceIn(-75, 0) else 0
    if (dim == 0 && !config.colorFilterEnabled) return

    // Drawing alone leaves the viewport as the touch target.
    Canvas(modifier.fillMaxSize()) {
        if (config.colorFilterEnabled) {
            val alpha = config.colorFilterA.coerceIn(0, 255)
            val legacyMultiply = Build.VERSION.SDK_INT < 29 && config.colorFilterBlendMode == ColorFilterBlendMode.MULTIPLY
            fun component(value: Int): Int {
                val channel = value.coerceIn(0, 255)
                // Porter-Duff Modulate can multiply the opaque reader canvas by an opacity-adjusted color.
                return if (legacyMultiply) 255 - ((255 - channel) * alpha / 255f).roundToInt() else channel
            }
            drawRect(
                color = Color(
                    red = component(config.colorFilterR),
                    green = component(config.colorFilterG),
                    blue = component(config.colorFilterB),
                    alpha = if (legacyMultiply) 255 else alpha,
                ),
                blendMode = when (config.colorFilterBlendMode) {
                    ColorFilterBlendMode.DEFAULT -> BlendMode.SrcOver
                    ColorFilterBlendMode.MULTIPLY -> if (legacyMultiply) BlendMode.Modulate else BlendMode.Multiply
                    ColorFilterBlendMode.SCREEN -> BlendMode.Screen
                    ColorFilterBlendMode.OVERLAY -> BlendMode.Overlay
                    ColorFilterBlendMode.LIGHTEN -> BlendMode.Lighten
                    ColorFilterBlendMode.DARKEN -> BlendMode.Darken
                },
            )
        }
        if (dim > 0) drawRect(Color.Black.copy(alpha = dim / 100f))
    }
}

internal fun applyReaderColorMatrix(viewport: View, grayscale: Boolean, inverted: Boolean) {
    if (!grayscale && !inverted) {
        viewport.setLayerType(View.LAYER_TYPE_NONE, null)
        return
    }
    viewport.setLayerType(
        View.LAYER_TYPE_HARDWARE,
        Paint().apply { colorFilter = readerColorFilter(grayscale, inverted) },
    )
}

internal fun readerColorFilter(grayscale: Boolean, inverted: Boolean): ColorMatrixColorFilter {
    val matrix = ColorMatrix()
    if (grayscale) matrix.setSaturation(0f)
    if (inverted) {
        matrix.postConcat(
            ColorMatrix(
                floatArrayOf(
                    -1f, 0f, 0f, 0f, 255f,
                    0f, -1f, 0f, 0f, 255f,
                    0f, 0f, -1f, 0f, 255f,
                    0f, 0f, 0f, 1f, 0f,
                ),
            ),
        )
    }
    return ColorMatrixColorFilter(matrix)
}

@Composable
internal fun ReaderFlashOverlay(color: Color?) {
    if (color != null) Canvas(Modifier.fillMaxSize()) { drawRect(color) }
}

@Composable
internal fun ReaderTapZonesOverlay(
    visible: Boolean,
    layout: TapLayout,
    invert: TapInvert,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    rtl: Boolean = false,
) {
    val einkMode = LocalReaderEinkMode.current
    ReaderChromeVisibility(visible, modifier, enter = fadeIn(), exit = fadeOut()) {
        val regions = remember(layout, invert, rtl) { layout.normalizedRegions(invert, rtl) }
        val measurer = rememberTextMeasurer()
        Box(
            Modifier.fillMaxSize().clickable(
                onClickLabel = "关闭点击区示意",
                onClick = onDismiss,
            ),
        ) {
            Canvas(Modifier.fillMaxSize()) {
                regions.forEach { (rect, action) ->
                    val pageAction = when (action) {
                        TapAction.LEFT -> if (rtl) TapAction.NEXT else TapAction.PREVIOUS
                        TapAction.RIGHT -> if (rtl) TapAction.PREVIOUS else TapAction.NEXT
                        else -> action
                    }
                    val (label, color) = when (pageAction) {
                        TapAction.NEXT -> "下一页" to Color(0xFF167A5C)
                        TapAction.PREVIOUS -> "上一页" to Color(0xFFB45038)
                        else -> "菜单" to Color(0xFF292B32)
                    }
                    val left = rect.left * size.width
                    val top = rect.top * size.height
                    val width = rect.width() * size.width
                    val height = rect.height() * size.height
                    if (einkMode) {
                        drawRect(Color.White, Offset(left, top), Size(width, height))
                        drawRect(Color.Black, Offset(left, top), Size(width, height), style = Stroke(2.dp.toPx()))
                    } else {
                        drawRect(color.copy(alpha = 0.78f), Offset(left, top), Size(width, height))
                    }
                    val text = measurer.measure(
                        label,
                        TextStyle(color = if (einkMode) Color.Black else Color.White, fontSize = 14.sp, fontWeight = FontWeight.SemiBold),
                    )
                    if (text.size.width <= width && text.size.height <= height) {
                        drawText(
                            textLayoutResult = text,
                            topLeft = Offset(left + (width - text.size.width) / 2, top + (height - text.size.height) / 2),
                        )
                    }
                }
            }
            Button(
                onClick = onDismiss,
                modifier = Modifier.align(Alignment.TopCenter)
                    .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Top))
                    .padding(top = 12.dp),
            ) {
                Text("关闭点击区示意")
            }
        }
    }
}

internal data class ReaderStatus(
    val message: String,
    val loading: Boolean = false,
    val retry: (() -> Unit)? = null,
    val progress: LoadProgressDisplay? = null,
    val offerLowBandwidth: Boolean = false,
)

@Composable
internal fun ReaderStatusOverlay(
    status: ReaderStatus,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    onEnableLowBandwidth: (() -> Unit)? = null,
    onIgnoreLowBandwidth: (() -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    Card(
        modifier.padding(horizontal = 20.dp).widthIn(max = 360.dp).semantics {
            liveRegion = LiveRegionMode.Polite
        },
        colors = CardDefaults.cardColors(containerColor = colors.surfaceContainerHigh, contentColor = colors.onSurface),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val progress = status.progress
            if (progress == null) {
                if (status.loading) CircularProgressIndicator()
                Text(status.message, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium)
            } else {
                progress.provider?.let { provider ->
                    Surface(
                        shape = RoundedCornerShape(50),
                        color = MaterialTheme.colorScheme.secondaryContainer,
                        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                    ) {
                        Text(provider, Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
                    }
                }
                Text(progress.message, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium)
                val track = Modifier.widthIn(max = 260.dp).fillMaxWidth()
                if (progress.fraction != null) LinearProgressIndicator(progress = { progress.fraction }, modifier = track)
                else LinearProgressIndicator(modifier = track)
                progress.bytes?.let { Text(it, style = MaterialTheme.typography.labelMedium) }
                Text(progress.context, style = MaterialTheme.typography.labelMedium)
            }
            if (onEnableLowBandwidth != null) {
                FilledTonalButton(onClick = onEnableLowBandwidth) {
                    Text(stringResource(R.string.reader_try_low_bandwidth), textAlign = TextAlign.Center)
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (onIgnoreLowBandwidth != null) {
                    TextButton(onClick = onIgnoreLowBandwidth) { Text(stringResource(R.string.reader_ignore_low_bandwidth)) }
                }
                TextButton(onClick = onBack) { Text("返回书架") }
                if (status.retry != null) Button(onClick = status.retry) { Text("重试") }
            }
        }
    }
}

@Composable
internal fun ReaderUnlockDialog(
    error: String?,
    verifying: Boolean,
    onUnlock: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var password by remember { mutableStateOf("") }
    val submit = {
        if (!verifying && password.isNotEmpty()) {
            val value = password
            password = ""
            onUnlock(value)
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
        iconContentColor = MaterialTheme.colorScheme.onSurface,
        titleContentColor = MaterialTheme.colorScheme.onSurface,
        textContentColor = MaterialTheme.colorScheme.onSurface,
        properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
        icon = { Icon(ReaderIcons.Lock, contentDescription = null) },
        title = { Text("解锁加密归档") },
        text = {
            OutlinedTextField(
                value = password,
                onValueChange = { password = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("解压密码") },
                enabled = !verifying,
                isError = error != null,
                supportingText = error?.let { message -> { Text(message) } },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { submit() }),
            )
        },
        confirmButton = {
            TextButton(onClick = submit, enabled = !verifying && password.isNotEmpty()) {
                Text(if (verifying) "正在解锁…" else "解锁")
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

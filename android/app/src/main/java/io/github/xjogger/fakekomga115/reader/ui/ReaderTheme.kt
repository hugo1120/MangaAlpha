// SPDX-License-Identifier: Apache-2.0
// Reader chrome adapted from Mihon v0.21.3 (Mihon Open Source Project).
package io.github.xjogger.fakekomga115.reader.ui

import android.os.Build
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat

internal const val ReaderChromeAlpha = 0.91f

internal val ReaderDarkColors = darkColorScheme(
    primary = Color(0xFFBBC3FF),
    onPrimary = Color(0xFF202B61),
    primaryContainer = Color(0xFF374378),
    onPrimaryContainer = Color(0xFFDFE2FF),
    secondaryContainer = Color(0xFF41445B),
    onSecondaryContainer = Color(0xFFE0E2FC),
    surface = Color(0xFF141419),
    onSurface = Color(0xFFE5E2EB),
    onSurfaceVariant = Color(0xFFC7C5D3),
    surfaceContainer = Color(0xFF202027),
    surfaceContainerHigh = Color(0xFF2A2A32),
)

@Composable
internal fun ReaderTheme(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val colors = remember(context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) dynamicDarkColorScheme(context)
        else ReaderDarkColors
    }
    ReaderTheme(colors, content)
}

@Composable
internal fun ReaderTheme(colors: ColorScheme, content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = colors) {
        CompositionLocalProvider(LocalContentColor provides colors.onSurface, content = content)
    }
}

@Composable
internal fun ReaderSheetSystemBars(clearDim: Boolean = false) {
    val view = LocalView.current
    val window = (view.parent as? DialogWindowProvider)?.window
    SideEffect {
        if (window != null) {
            if (clearDim) window.setDimAmount(0f)
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightNavigationBars = false
                isAppearanceLightStatusBars = false
            }
        }
    }
}

@Composable
internal fun IncognitoBanner() {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = "无痕阅读模式",
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

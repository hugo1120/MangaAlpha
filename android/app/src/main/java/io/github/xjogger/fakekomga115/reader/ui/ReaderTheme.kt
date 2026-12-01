// SPDX-License-Identifier: Apache-2.0
// Reader chrome adapted from Mihon v0.21.3 (Mihon Open Source Project).
package io.github.xjogger.fakekomga115.reader.ui

import android.content.res.Configuration
import android.view.View
import android.view.Window
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.material3.surfaceColorAtElevation
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.compositionLocalWithComputedDefaultOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat

// Mihon's Default palette, from TachiyomiColorScheme (primary #2979FF, neutral #919094).
internal val ReaderMihonDarkColors = darkColorScheme(
    primary = Color(0xFFB0C6FF),
    onPrimary = Color(0xFF002D6E),
    primaryContainer = Color(0xFF00429B),
    onPrimaryContainer = Color(0xFFD9E2FF),
    inversePrimary = Color(0xFF0058CA),
    secondary = Color(0xFFB0C6FF),
    onSecondary = Color(0xFF002D6E),
    secondaryContainer = Color(0xFF00429B),
    onSecondaryContainer = Color(0xFFD9E2FF),
    tertiary = Color(0xFF7ADC77),
    onTertiary = Color(0xFF003909),
    tertiaryContainer = Color(0xFF005312),
    onTertiaryContainer = Color(0xFF95F990),
    background = Color(0xFF1B1B1F),
    onBackground = Color(0xFFE3E2E6),
    surface = Color(0xFF1B1B1F),
    onSurface = Color(0xFFE3E2E6),
    surfaceVariant = Color(0xFF211F26),
    onSurfaceVariant = Color(0xFFC5C6D0),
    surfaceTint = Color(0xFFB0C6FF),
    inverseSurface = Color(0xFFE3E2E6),
    inverseOnSurface = Color(0xFF1B1B1F),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
    outline = Color(0xFF8F9099),
    outlineVariant = Color(0xFF44464F),
    surfaceContainerLowest = Color(0xFF1A181D),
    surfaceContainerLow = Color(0xFF1E1C22),
    surfaceContainer = Color(0xFF211F26),
    surfaceContainerHigh = Color(0xFF292730),
    surfaceContainerHighest = Color(0xFF302E38),
)

internal val ReaderMihonLightColors = lightColorScheme(
    primary = Color(0xFF0058CA),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFD9E2FF),
    onPrimaryContainer = Color(0xFF001945),
    inversePrimary = Color(0xFFB0C6FF),
    secondary = Color(0xFF0058CA),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFD9E2FF),
    onSecondaryContainer = Color(0xFF001945),
    tertiary = Color(0xFF006E1B),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFF95F990),
    onTertiaryContainer = Color(0xFF002203),
    background = Color(0xFFFEFBFF),
    onBackground = Color(0xFF1B1B1F),
    surface = Color(0xFFFEFBFF),
    onSurface = Color(0xFF1B1B1F),
    surfaceVariant = Color(0xFFF3EDF7),
    onSurfaceVariant = Color(0xFF44464F),
    surfaceTint = Color(0xFF0058CA),
    inverseSurface = Color(0xFF303034),
    inverseOnSurface = Color(0xFFF2F0F4),
    error = Color(0xFFBA1A1A),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
    outline = Color(0xFF757780),
    outlineVariant = Color(0xFFC5C6D0),
    surfaceContainerLowest = Color(0xFFF5F1F8),
    surfaceContainerLow = Color(0xFFF7F2FA),
    surfaceContainer = Color(0xFFF3EDF7),
    surfaceContainerHigh = Color(0xFFFCF7FF),
    surfaceContainerHighest = Color(0xFFFCF7FF),
)

internal val ReaderEinkColors = lightColorScheme(
    primary = Color.Black, onPrimary = Color.White,
    primaryContainer = Color.Black, onPrimaryContainer = Color.White, inversePrimary = Color.White,
    secondary = Color.Black, onSecondary = Color.White,
    secondaryContainer = Color.Black, onSecondaryContainer = Color.White,
    tertiary = Color.Black, onTertiary = Color.White,
    tertiaryContainer = Color.Black, onTertiaryContainer = Color.White,
    background = Color.White, onBackground = Color.Black,
    surface = Color.White, onSurface = Color.Black,
    surfaceVariant = Color.White, onSurfaceVariant = Color.Black, surfaceTint = Color.White,
    surfaceBright = Color.White, surfaceDim = Color.White,
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color.White,
    surfaceContainer = Color.White, surfaceContainerHigh = Color.White, surfaceContainerHighest = Color.White,
    inverseSurface = Color.Black, inverseOnSurface = Color.White,
    outline = Color.Black, outlineVariant = Color.Black,
    error = Color.Black, onError = Color.White,
    errorContainer = Color.Black, onErrorContainer = Color.White, scrim = Color.Black,
)

internal val LocalReaderEinkMode = compositionLocalOf { false }

internal val LocalReaderDarkTheme = compositionLocalWithComputedDefaultOf {
    (LocalConfiguration.currentValue.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
}

internal fun readerBarBackgroundColor(colorScheme: ColorScheme, isDark: Boolean): Color =
    colorScheme.surfaceColorAtElevation(3.dp).copy(alpha = if (isDark) 0.90f else 0.95f)

@Composable
internal fun readerChromeBackgroundColor(): Color = if (LocalReaderEinkMode.current) Color.White
else readerBarBackgroundColor(MaterialTheme.colorScheme, LocalReaderDarkTheme.current)

@Composable
internal fun ReaderChromeVisibility(
    visible: Boolean,
    modifier: Modifier,
    enter: EnterTransition,
    exit: ExitTransition,
    content: @Composable () -> Unit,
) {
    if (LocalReaderEinkMode.current) {
        if (visible) Box(modifier) { content() }
    } else {
        AnimatedVisibility(visible, modifier, enter, exit) { content() }
    }
}

@Composable
internal fun ReaderTheme(einkMode: Boolean = false, content: @Composable () -> Unit) {
    val isDark = !einkMode && isSystemInDarkTheme()
    val colors = when {
        einkMode -> ReaderEinkColors
        isDark -> ReaderMihonDarkColors
        else -> ReaderMihonLightColors
    }
    CompositionLocalProvider(LocalReaderEinkMode provides einkMode) {
        ReaderTheme(colors, isDark, content)
    }
}

@Composable
internal fun ReaderTheme(colors: ColorScheme, isDark: Boolean, content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = colors) {
        CompositionLocalProvider(
            LocalReaderDarkTheme provides isDark,
            LocalContentColor provides colors.onSurface,
            content = content,
        )
    }
}

internal fun applyReaderSystemBarAppearance(window: Window, view: View, lightBars: Boolean) {
    WindowCompat.getInsetsController(window, view).apply {
        isAppearanceLightNavigationBars = lightBars
        isAppearanceLightStatusBars = lightBars
    }
}

@Composable
internal fun ReaderSheetSystemBars(clearDim: Boolean = false) {
    val view = LocalView.current
    val window = (view.parent as? DialogWindowProvider)?.window
    val einkMode = LocalReaderEinkMode.current
    val lightBars = einkMode || !LocalReaderDarkTheme.current
    SideEffect {
        if (window != null) {
            if (clearDim || einkMode) window.setDimAmount(0f)
            if (einkMode) window.setWindowAnimations(0)
            applyReaderSystemBarAppearance(window, view, lightBars)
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

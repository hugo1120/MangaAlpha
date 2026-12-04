// SPDX-License-Identifier: Apache-2.0
// Outlined page indicator adapted from Mihon v0.21.3 (Mihon Open Source Project).
package io.github.xjogger.fakekomga115.reader.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

internal fun readerPageLabel(page: Int, halfNumber: Int?): String = when (halfNumber) {
    1 -> "${page}①"
    2 -> "${page}②"
    else -> page.toString()
}

@Composable
internal fun ReaderPageIndicator(page: Int, totalPages: Int, modifier: Modifier = Modifier, halfNumber: Int? = null) {
    val label = "${readerPageLabel(page, halfNumber)} / $totalPages"
    val style = TextStyle(fontSize = 12.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.5.sp)
    Box(modifier) {
        Text(
            text = label,
            modifier = Modifier.clearAndSetSemantics {},
            color = Color(0xE6101010),
            style = style.copy(drawStyle = Stroke(width = 4f, join = StrokeJoin.Round)),
            maxLines = 1,
        )
        Text(label, color = Color(0xFFF5F5F5), style = style, maxLines = 1)
    }
}

package dev.chronoweave.wear.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.data.EmojiIcon

/**
 * Leading mark of an activity: its emoji when [icon] is a valid emoji, otherwise the classic [StatusGlyph]
 * (steady color dot / pause bars). A paused emoji is dimmed so state still reads at a glance.
 */
@Composable
fun ActivityMark(icon: String?, running: Boolean, color: Color, modifier: Modifier = Modifier, size: Dp = 20.dp) {
    val emoji = EmojiIcon.displayable(icon)
    if (emoji == null) {
        StatusGlyph(running = running, color = color, modifier = modifier.size(size))
        return
    }
    Box(modifier.size(size), contentAlignment = Alignment.Center) {
        Text(
            emoji,
            style = TextStyle(fontSize = (size.value * 0.8f).sp, lineHeight = (size.value * 0.9f).sp, textAlign = TextAlign.Center),
            maxLines = 1,
            color = Color.Unspecified,
        )
        if (!running) {
            // Small pause bars in the corner keep the paused state legible next to a colorful emoji.
            StatusGlyph(running = false, color = color, modifier = Modifier.align(Alignment.BottomEnd).size(size * 0.5f))
        }
    }
}

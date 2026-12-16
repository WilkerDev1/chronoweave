package dev.chronoweave.wear.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import dev.chronoweave.wear.data.OledAccent
import dev.chronoweave.wear.ui.theme.ChronoPalette
import java.util.concurrent.ConcurrentHashMap

private val SWATCHES = intArrayOf(0xFF9CC4D9.toInt(), 0xFFE3B98F.toInt(), 0xFFB9CC9A.toInt(), 0xFFE0A9A0.toInt())
private const val ACTIVITY_COLOR_CACHE_LIMIT = 64
private val activityColorCache = ConcurrentHashMap<String, Color>()
private val defaultActivityColor = Color(ChronoPalette.legibleOnDark(ChronoPalette.primary))

/** 20dp status glyph: steady dot (running) or pause bars (paused). Never animates per tick. */
@Composable
fun StatusGlyph(running: Boolean, color: Color, modifier: Modifier = Modifier) {
    Canvas(modifier.size(20.dp)) {
        if (running) {
            drawCircle(color, radius = size.minDimension * 0.28f)
        } else {
            val w = size.width * 0.2f
            val h = size.height * 0.6f
            val top = (size.height - h) / 2f
            val r = CornerRadius(w / 3f)
            drawRoundRect(color, topLeft = Offset(size.width * 0.22f, top), size = Size(w, h), cornerRadius = r)
            drawRoundRect(color, topLeft = Offset(size.width * 0.58f, top), size = Size(w, h), cornerRadius = r)
        }
    }
}

/** Activity color, lifted for legibility on the dark watch UI (see [ChronoPalette.legibleOnDark]). */
fun activityColor(hex: String?): Color {
    if (hex.isNullOrEmpty()) return defaultActivityColor
    activityColorCache[hex]?.let { return it }
    val lifted = ChronoPalette.legibleOnDark(ChronoPalette.parse(hex))
    // Violet never appears on the instrument: a stable permitted swatch stands in; the mark and the name stay.
    val resolved = Color(if (OledAccent.isViolet(lifted)) SWATCHES[(hex.hashCode() and 0x7FFFFFFF) % SWATCHES.size] else lifted)
    if (activityColorCache.size < ACTIVITY_COLOR_CACHE_LIMIT) {
        activityColorCache[hex] = resolved
    }
    return resolved
}

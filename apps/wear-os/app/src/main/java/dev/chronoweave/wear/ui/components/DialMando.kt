package dev.chronoweave.wear.ui.components

import androidx.annotation.DrawableRes
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.Icon
import dev.chronoweave.wear.ui.theme.ChronoMotion
import dev.chronoweave.wear.ui.theme.ChronoShapes

/** Resting corner of a control: a full circle, a running squircle (16 dp) or a paused one (8 dp). */
enum class MandoForm { CIRCLE, RUNNING, PAUSED }

/**
 * A control of the instrument: fixed touch box (never under 48 dp) around a body whose corners tighten on press and
 * with the state, with a spring read only while drawing. It confirms nothing by itself: haptics belong to the caller.
 */
@Composable
fun DialMando(
    @DrawableRes icon: Int,
    label: String,
    container: Color,
    content: Color,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    form: MandoForm = MandoForm.CIRCLE,
    touch: Dp = 48.dp,
    body: Dp = touch,
    iconSize: Dp = 24.dp,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val target = when {
        pressed && form == MandoForm.CIRCLE -> ChronoShapes.running
        pressed || form == MandoForm.PAUSED -> ChronoShapes.paused
        form == MandoForm.RUNNING -> ChronoShapes.running
        else -> body / 2
    }
    val corner = animateDpAsState(target, ChronoMotion.spatial(), label = "mando")
    Box(
        modifier
            .size(touch)
            .clickable(interactionSource = interaction, indication = null, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label }
            .drawBehind {
                val side = body.toPx()
                val r = corner.value.toPx().coerceIn(0f, side / 2f)
                drawRoundRect(
                    color = container,
                    topLeft = Offset((size.width - side) / 2f, (size.height - side) / 2f),
                    size = Size(side, side),
                    cornerRadius = CornerRadius(r, r),
                )
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(painterResource(icon), contentDescription = null, tint = content, modifier = Modifier.size(iconSize))
    }
}

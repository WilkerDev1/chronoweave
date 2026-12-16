package dev.chronoweave.wear.ui.detail

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.ui.components.DialInk
import dev.chronoweave.wear.ui.components.DialMando
import dev.chronoweave.wear.ui.components.DialType
import dev.chronoweave.wear.ui.theme.ChronoType

/** What a vertical swipe on the detail reveals, one at a time and in this order. */
enum class ClassifyDoor(@param:DrawableRes val icon: Int, @param:StringRes val label: Int) {
    PROJECT(R.drawable.ic_folder, R.string.classify_project),
    TAGS(R.drawable.ic_tag, R.string.classify_tags),
    TITLE(R.drawable.ic_title, R.string.classify_title),
    NOTE(R.drawable.ic_note, R.string.classify_note);

    companion object {
        /** Position 0 is the clock itself; null = the end of the track. */
        fun step(position: Int, steps: Int): Int? = (position + steps).coerceIn(0, entries.size).takeIf { it != position }

        fun at(position: Int): ClassifyDoor? = entries.getOrNull(position - 1)
    }
}

/** One door of the entry: what it is, what it holds now, and the control that opens it. */
@Composable
internal fun ClassifyFace(door: ClassifyDoor, state: WearState, timer: WearTimer, onStep: (Int) -> Unit, onOpen: () -> Unit) {
    val unit = LocalConfiguration.current.screenWidthDp / 192f
    val value = currentValue(door, state, timer)
    val label = stringResource(door.label)
    val nextLabel = stringResource(R.string.deck_next)
    val previousLabel = stringResource(R.string.deck_previous)
    DialType {
        Column(
            Modifier.widthIn(max = (140 * unit).dp).padding(bottom = 26.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(label, style = ChronoType.name, color = DialInk.ivory, maxLines = 1, modifier = Modifier.clearAndSetSemantics {})
            DialMando(
                icon = door.icon,
                label = label,
                container = DialInk.sage,
                content = DialInk.onSage,
                onClick = onOpen,
                modifier = Modifier.semantics {
                    stateDescription = value
                    liveRegion = LiveRegionMode.Polite
                    customActions = listOf(
                        CustomAccessibilityAction(nextLabel) { onStep(1); true },
                        CustomAccessibilityAction(previousLabel) { onStep(-1); true },
                    )
                },
                touch = 56.dp,
                iconSize = 26.dp,
            )
            Text(
                value, style = ChronoType.meta, color = DialInk.name, textAlign = TextAlign.Center,
                maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.clearAndSetSemantics {},
            )
        }
    }
}

/** What the entry holds now; an unknown scope is said, never guessed. */
@Composable
private fun currentValue(door: ClassifyDoor, state: WearState, timer: WearTimer): String = when (door) {
    ClassifyDoor.PROJECT -> when {
        !timer.isScopeKnown -> stringResource(R.string.classify_unknown)
        timer.projectId == null -> stringResource(R.string.classify_none)
        else -> state.project(timer.projectId)?.name ?: stringResource(R.string.classify_unknown)
    }
    ClassifyDoor.TAGS -> {
        val tags = timer.tagIds
        when {
            tags == null -> stringResource(R.string.classify_unknown)
            tags.isEmpty() -> stringResource(R.string.classify_no_tags)
            else -> tags.mapNotNull { state.tag(it)?.timerTitle }.joinToString(" ").ifEmpty { stringResource(R.string.classify_unknown) }
        }
    }
    ClassifyDoor.TITLE ->
        if (state.hasDraft(timer, DraftKind.TITLE)) stringResource(R.string.classify_draft)
        else timer.title.ifBlank { stringResource(R.string.free_timer) }
    ClassifyDoor.NOTE -> stringResource(if (state.hasDraft(timer, DraftKind.NOTE)) R.string.classify_draft else R.string.text_note_hint)
}

private fun WearState.hasDraft(timer: WearTimer, kind: DraftKind): Boolean = drafts.any { it.kind == kind && it.timerId == timer.id }

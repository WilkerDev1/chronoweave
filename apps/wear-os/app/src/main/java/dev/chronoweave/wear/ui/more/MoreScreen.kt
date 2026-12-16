package dev.chronoweave.wear.ui.more

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.wear.compose.foundation.lazy.items
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.data.WearDraft
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.goals.dialGoals
import dev.chronoweave.wear.ui.newentry.EntryList
import dev.chronoweave.wear.ui.newentry.TonalEntryPill

/**
 * «Más»: what does not belong on the dial. Goals, texts still to be delivered (with their original entry) and
 * settings, where the connection and the offline queue live.
 */
@Composable
fun MoreScreen(state: WearState, onOpenGoals: () -> Unit, onOpenDraft: (WearDraft) -> Unit, onOpenSettings: () -> Unit) {
    val haptic = rememberChronoHaptics()
    val goals = dialGoals(state).size
    val pending = state.pendingActions.size
    EntryList(header = stringResource(R.string.deck_more)) { spec ->
        item(key = "goals") {
            TonalEntryPill(
                iconRes = R.drawable.ic_goal,
                label = stringResource(R.string.goals),
                secondary = if (goals == 0) stringResource(R.string.goals_empty) else pluralStringResource(R.plurals.goal_count, goals, goals),
                spec = spec,
                onClick = { haptic.tick(); onOpenGoals() },
            )
        }
        items(state.drafts, key = { "d:" + it.id }) { draft ->
            TonalEntryPill(
                iconRes = if (draft.kind == DraftKind.TITLE) R.drawable.ic_title else R.drawable.ic_note,
                label = stringResource(R.string.classify_draft),
                secondary = draft.timerTitle.ifBlank { stringResource(R.string.free_timer) },
                spec = spec,
                onClick = { haptic.tick(); onOpenDraft(draft) },
            )
        }
        item(key = "settings") {
            TonalEntryPill(
                iconRes = R.drawable.ic_settings,
                label = stringResource(R.string.settings),
                secondary = when {
                    pending > 0 -> pluralStringResource(R.plurals.pending_count, pending, pending)
                    else -> stringResource(if (state.isPaired) R.string.paired else R.string.pair_title)
                },
                spec = spec,
                onClick = { haptic.tick(); onOpenSettings() },
            )
        }
    }
}

package dev.chronoweave.wear.ui.newentry

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.TransformingLazyColumn
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.foundation.lazy.rememberTransformingLazyColumnState
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.ListHeader
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.lazy.TransformationSpec
import androidx.wear.compose.material3.lazy.rememberTransformationSpec
import androidx.wear.compose.material3.lazy.transformedHeight
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.EmojiIcon
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.ui.components.ActivityMark
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.rememberBezelSnapBehavior
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.rememberSurfaceTransformation
import dev.chronoweave.wear.ui.theme.ChronoShapes
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent

private val FreeTitleStyle = ChronoType.name.copy(fontWeight = FontWeight.SemiBold)
private val TagMarkStyle = ChronoType.name.copy(fontSize = 18.sp, lineHeight = 22.sp, fontWeight = FontWeight.Bold)

/**
 * «+ Nuevo» from the deck: how to start the next clock.
 * 1. «▶ Tiempo libre · Sin filtro» (copper): one tap, nothing required, back to the deck.
 * 2. «Por proyecto» / «Por etiqueta»: dedicated pickers of the synced projects / tags.
 * 3. «Favoritos» (only with pinned favorites): the existing radial dial.
 */
@Composable
fun NewEntryScreen(
    state: WearState,
    onStartFree: () -> Unit,
    onOpenProjects: () -> Unit,
    onOpenTags: () -> Unit,
    onOpenFavorites: () -> Unit,
) {
    val haptic = rememberChronoHaptics()
    val accent = LocalChronoAccent.current
    val onAccent = LocalChronoOnAccent.current
    val projectsLabel = if (state.projects.isEmpty()) {
        stringResource(R.string.no_projects)
    } else {
        pluralStringResource(R.plurals.project_count, state.projects.size, state.projects.size)
    }
    val tagsLabel = if (state.tags.isEmpty()) {
        stringResource(R.string.no_tags)
    } else {
        pluralStringResource(R.plurals.tag_count, state.tags.size, state.tags.size)
    }
    val favoritesLabel = pluralStringResource(R.plurals.favorite_count, state.quickActivities.size, state.quickActivities.size)
    val freeA11y = stringResource(R.string.express_start_free_a11y)

    EntryList(header = stringResource(R.string.new_entry_title)) { spec ->
        item(key = "free") {
            Button(
                onClick = {
                    haptic.confirm()
                    onStartFree()
                },
                modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).transformedHeight(this, spec)
                    .semantics { contentDescription = freeA11y },
                transformation = rememberSurfaceTransformation(spec),
                shape = ChronoShapes.pill,
                colors = ButtonDefaults.buttonColors(
                    containerColor = accent,
                    contentColor = onAccent,
                    secondaryContentColor = onAccent,
                    iconColor = onAccent,
                ),
                icon = { Icon(painterResource(R.drawable.ic_play), contentDescription = null) },
                label = {
                    Text(
                        stringResource(R.string.free_timer),
                        style = FreeTitleStyle,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                secondaryLabel = { Text(stringResource(R.string.unfiltered), style = ChronoType.meta, maxLines = 1) },
            )
        }
        item(key = "projects") {
            TonalEntryPill(
                iconRes = R.drawable.ic_folder,
                label = stringResource(R.string.by_project),
                secondary = projectsLabel,
                spec = spec,
                onClick = {
                    haptic.tick()
                    onOpenProjects()
                },
            )
        }
        item(key = "tags") {
            TonalEntryPill(
                iconRes = R.drawable.ic_tag,
                label = stringResource(R.string.by_tag),
                secondary = tagsLabel,
                spec = spec,
                onClick = {
                    haptic.tick()
                    onOpenTags()
                },
            )
        }
        if (state.quickActivities.isNotEmpty()) {
            item(key = "favorites") {
                TonalEntryPill(
                    iconRes = R.drawable.ic_dial,
                    label = stringResource(R.string.favorites),
                    secondary = favoritesLabel,
                    spec = spec,
                    onClick = {
                        haptic.tick()
                        onOpenFavorites()
                    },
                )
            }
        }
    }
}

/**
 * «Proyectos»: every synced project as a 52dp pill; one tap starts a clock linked to it and returns to the deck. The
 * large-type form of the radial selector: with [currentId] / [onAssign] it classifies an existing entry instead.
 */
@Composable
fun ProjectPickerScreen(
    state: WearState,
    currentId: String? = null,
    onAssign: ((id: String, add: Boolean) -> Unit)? = null,
    onStartProject: (String) -> Unit,
) {
    val haptic = rememberChronoHaptics()
    EntryList(header = stringResource(R.string.projects_title)) { spec ->
        if (state.projects.isEmpty()) {
            item(key = "empty") { EmptyMessage(stringResource(R.string.projects_empty), spec) }
        } else {
            items(state.projects, key = { "p:" + it.id }) { project ->
                val held = onAssign != null && project.id == currentId
                val onPick = remember(project.id, held, onAssign, onStartProject, haptic) {
                    {
                        haptic.confirm()
                        if (onAssign != null) onAssign(project.id, !held) else onStartProject(project.id)
                    }
                }
                PickerPill(
                    title = project.name,
                    assign = if (onAssign == null) null else !held,
                    spec = spec,
                    onClick = onPick,
                    icon = { ActivityMark(icon = project.icon, running = true, color = activityColor(project.colorHex)) },
                )
            }
        }
    }
}

/** «Etiquetas»: every synced tag (emoji, or `#` in the tag color); same two uses as [ProjectPickerScreen]. */
@Composable
fun TagPickerScreen(
    state: WearState,
    currentIds: List<String> = emptyList(),
    onAssign: ((id: String, add: Boolean) -> Unit)? = null,
    onStartTag: (String) -> Unit,
) {
    val haptic = rememberChronoHaptics()
    EntryList(header = stringResource(R.string.tags_title)) { spec ->
        if (state.tags.isEmpty()) {
            item(key = "empty") { EmptyMessage(stringResource(R.string.tags_empty), spec) }
        } else {
            items(state.tags, key = { "g:" + it.id }) { tag ->
                val held = onAssign != null && tag.id in currentIds
                val onPick = remember(tag.id, held, onAssign, onStartTag, haptic) {
                    {
                        haptic.confirm()
                        if (onAssign != null) onAssign(tag.id, !held) else onStartTag(tag.id)
                    }
                }
                PickerPill(
                    title = tag.name,
                    assign = if (onAssign == null) null else !held,
                    spec = spec,
                    onClick = onPick,
                    icon = {
                        val emoji = remember(tag.icon) { EmojiIcon.displayable(tag.icon) }
                        Text(
                            emoji ?: "#",
                            style = TagMarkStyle,
                            color = if (emoji == null) activityColor(tag.colorHex) else androidx.compose.ui.graphics.Color.Unspecified,
                            textAlign = TextAlign.Center,
                            maxLines = 1,
                            modifier = Modifier.size(20.dp),
                        )
                    },
                )
            }
        }
    }
}

/**
 * Shared round-screen list: ScreenScaffold + TransformingLazyColumn with bezel snap, 5.2% side insets at the equator
 * and 3.5% pole padding (432×432 OLED), header first.
 */
@Composable
internal fun EntryList(
    header: String,
    content: TransformingLazyColumnScope.(TransformationSpec) -> Unit,
) {
    val listState = rememberTransformingLazyColumnState()
    val spec = rememberTransformationSpec()
    val snapBehavior = rememberBezelSnapBehavior(listState)
    val cfg = LocalConfiguration.current
    val sideInset = remember(cfg.screenWidthDp) { cfg.screenWidthDp.dp * 0.052f }
    val pole = remember(cfg.screenHeightDp) { cfg.screenHeightDp.dp * 0.035f }
    ScreenScaffold(scrollState = listState) { contentPadding ->
        TransformingLazyColumn(
            state = listState,
            contentPadding = PaddingValues(
                top = contentPadding.calculateTopPadding() + pole,
                bottom = contentPadding.calculateBottomPadding() + pole,
            ),
            rotaryScrollableBehavior = snapBehavior,
            modifier = Modifier.fillMaxSize().padding(horizontal = sideInset),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            item(key = "header") {
                ListHeader(modifier = Modifier.fillMaxWidth().transformedHeight(this, spec), transformation = rememberSurfaceTransformation(spec)) {
                    Text(header, style = ChronoType.name, color = MaterialTheme.colorScheme.onSurface)
                }
            }
            content(spec)
        }
    }
}

@Composable
internal fun androidx.wear.compose.foundation.lazy.TransformingLazyColumnItemScope.TonalEntryPill(
    iconRes: Int,
    label: String,
    secondary: String,
    spec: TransformationSpec,
    onClick: () -> Unit,
) {
    Button(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).transformedHeight(this, spec),
        transformation = rememberSurfaceTransformation(spec),
        shape = ChronoShapes.pill,
        colors = ButtonDefaults.filledTonalButtonColors(),
        icon = { Icon(painterResource(iconRes), contentDescription = null) },
        label = { Text(label, style = ChronoType.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        secondaryLabel = { Text(secondary, style = ChronoType.meta, maxLines = 1, overflow = TextOverflow.Ellipsis) },
    )
}

@Composable
private fun androidx.wear.compose.foundation.lazy.TransformingLazyColumnItemScope.PickerPill(
    title: String,
    spec: TransformationSpec,
    onClick: () -> Unit,
    /** Null starts a clock; true / false says whether the tap assigns or removes. */
    assign: Boolean? = null,
    icon: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val action = assign?.let { stringResource(if (it) R.string.action_assign else R.string.action_remove) }
    val a11y = if (action == null) stringResource(R.string.a11y_start_target, title) else "$action $title"
    Button(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).transformedHeight(this, spec)
            .semantics { contentDescription = a11y },
        transformation = rememberSurfaceTransformation(spec),
        shape = ChronoShapes.pill,
        colors = ButtonDefaults.buttonColors(
            containerColor = colors.secondaryContainer,
            contentColor = colors.onSecondaryContainer,
            secondaryContentColor = colors.secondary,
            iconColor = colors.secondary,
        ),
        icon = { icon() },
        secondaryLabel = action?.let { label -> { Text(label, style = ChronoType.meta, maxLines = 1) } },
        label = { Text(title, style = ChronoType.name, maxLines = 2, overflow = TextOverflow.Ellipsis) },
    )
}

@Composable
private fun androidx.wear.compose.foundation.lazy.TransformingLazyColumnItemScope.EmptyMessage(text: String, spec: TransformationSpec) {
    Text(
        text,
        style = ChronoType.meta,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp).transformedHeight(this, spec),
    )
}

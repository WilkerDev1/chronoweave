package dev.chronoweave.wear.ui.text

import android.app.Activity
import android.app.RemoteInput
import android.content.ActivityNotFoundException
import android.content.Intent
import android.speech.RecognizerIntent
import android.view.inputmethod.EditorInfo
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonColors
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.lazy.transformedHeight
import androidx.wear.input.RemoteInputIntentHelper
import androidx.wear.input.wearableExtender
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.data.EntryText
import dev.chronoweave.wear.data.TimerEngine
import dev.chronoweave.wear.data.WearDraft
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.rememberSurfaceTransformation
import dev.chronoweave.wear.ui.newentry.EntryList
import dev.chronoweave.wear.ui.theme.ChronoShapes
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
import kotlinx.serialization.json.Json
import java.util.Locale
import java.util.UUID

private const val KEY_TEXT = "entry_text"

/** System text input (keyboard, handwriting and whatever else the watch offers). */
private fun keyboardIntent(label: String): Intent {
    val input = RemoteInput.Builder(KEY_TEXT)
        .setLabel(label)
        .wearableExtender {
            setEmojisAllowed(true)
            setInputActionType(EditorInfo.IME_ACTION_DONE)
        }
        .build()
    return RemoteInputIntentHelper.createActionRemoteInputIntent().also {
        RemoteInputIntentHelper.putRemoteInputsExtra(it, listOf(input))
    }
}

/** System dictation. Only its text comes back: the app never touches audio. */
private fun dictationIntent(label: String): Intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
    .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
    .putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
    .putExtra(RecognizerIntent.EXTRA_PROMPT, label)
    .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)

/** Where a text written now belongs. Fixed when the screen opens: whatever happens to the clock, it never moves. */
private fun destination(state: WearState, timerId: String, kind: DraftKind): WearDraft {
    state.drafts.firstOrNull { it.kind == kind && it.timerId == timerId }?.let { return it.copy(text = "") }
    val timer = state.timer(timerId)
    return WearDraft(
        id = UUID.randomUUID().toString(),
        kind = kind,
        timerId = timerId,
        timerTitle = timer?.title.orEmpty(),
        text = "",
        entryRef = timer?.let(TimerEngine::localRef),
        ifRevision = timer?.revision,
        createdAtEpochMs = System.currentTimeMillis(),
    )
}

/**
 * «Título» and «Añadir nota»: dictate or type, review the words and their destination, then save. Whatever comes back
 * from the system input is kept as a local draft at once; leaving queues nothing. Excess is counted, never trimmed.
 */
@Composable
fun TextEntryScreen(
    state: WearState,
    timerId: String,
    kind: DraftKind,
    onKeep: (WearDraft) -> Unit,
    onDiscard: (String) -> Unit,
    onSave: (WearDraft, (Boolean) -> Unit) -> Unit,
    onDone: () -> Unit,
) {
    val haptic = rememberChronoHaptics()
    val colors = MaterialTheme.colorScheme
    val sealed = rememberSaveable { Json.encodeToString(WearDraft.serializer(), destination(state, timerId, kind)) }
    val target = remember(sealed) { Json.decodeFromString(WearDraft.serializer(), sealed) }
    val draft = state.drafts.firstOrNull { it.id == target.id }
    var problem by rememberSaveable { mutableIntStateOf(0) }
    var saving by remember { mutableStateOf(false) }

    val label = stringResource(if (kind == DraftKind.TITLE) R.string.classify_title else R.string.classify_note)
    val receive: (CharSequence?) -> Unit = { raw ->
        val text = raw?.let(EntryText::clean).orEmpty()
        if (text.isNotEmpty()) {
            problem = 0
            onKeep((draft ?: target).copy(text = text, rejected = false))
        }
    }
    val dictation = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val heard = result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()
        when {
            result.resultCode == Activity.RESULT_OK && !heard.isNullOrBlank() -> receive(heard)
            result.resultCode == Activity.RESULT_CANCELED -> Unit // the user closed it: nothing to say, nothing queued
            else -> problem = R.string.text_dictation_failed // no network, no match, no recognizer
        }
    }
    val keyboard = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            receive(result.data?.let { RemoteInput.getResultsFromIntent(it)?.getCharSequence(KEY_TEXT) })
        }
    }
    val dictate = {
        haptic.tick()
        try { dictation.launch(dictationIntent(label)) } catch (_: ActivityNotFoundException) { problem = R.string.text_dictation_failed }
    }
    val type = {
        haptic.tick()
        try { keyboard.launch(keyboardIntent(label)) } catch (_: ActivityNotFoundException) { problem = R.string.text_keyboard_failed }
    }
    LaunchedEffect(problem) { if (problem != 0) haptic.reject() }

    EntryList(header = label) { spec ->
        item(key = "to") {
            Line(
                stringResource(R.string.text_for, (draft ?: target).timerTitle.ifBlank { stringResource(R.string.free_timer) }),
                colors.onSurface, Modifier.transformedHeight(this, spec),
            )
        }
        if (draft != null) {
            val length = EntryText.length(draft.text)
            val max = EntryText.maxChars(kind)
            item(key = "text") {
                Text(
                    draft.text, style = ChronoType.name, color = colors.onSurface, textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp).transformedHeight(this, spec),
                )
            }
            item(key = "count") {
                val over = length - max
                Line(
                    if (over > 0) stringResource(R.string.text_too_long, over) else stringResource(R.string.text_count, length, max),
                    if (over > 0) colors.error else colors.onSurfaceVariant, Modifier.transformedHeight(this, spec),
                )
            }
            if (draft.rejected) {
                item(key = "refused") { Line(stringResource(R.string.text_rejected), colors.error, Modifier.transformedHeight(this, spec)) }
            }
            item(key = "save") {
                EntryButton(
                    icon = R.drawable.ic_check,
                    label = stringResource(R.string.text_save),
                    enabled = !saving && EntryText.isValid(kind, draft.text),
                    modifier = Modifier.transformedHeight(this, spec),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = LocalChronoAccent.current,
                        contentColor = LocalChronoOnAccent.current,
                        iconColor = LocalChronoOnAccent.current,
                    ),
                    transformation = rememberSurfaceTransformation(spec),
                ) {
                    saving = true
                    onSave(draft) { saved ->
                        saving = false
                        if (saved) { haptic.confirm(); onDone() } else haptic.reject()
                    }
                }
            }
        } else {
            item(key = "hint") {
                Line(
                    stringResource(if (kind == DraftKind.TITLE) R.string.text_title_hint else R.string.text_note_hint),
                    colors.onSurfaceVariant, Modifier.transformedHeight(this, spec),
                )
            }
        }
        if (problem != 0) item(key = "problem") { Line(stringResource(problem), colors.error, Modifier.transformedHeight(this, spec)) }
        item(key = "dictate") {
            EntryButton(
                R.drawable.ic_mic, stringResource(R.string.text_dictate), true, Modifier.transformedHeight(this, spec),
                ButtonDefaults.filledTonalButtonColors(), rememberSurfaceTransformation(spec), dictate,
            )
        }
        item(key = "type") {
            EntryButton(
                R.drawable.ic_keyboard, stringResource(R.string.text_type), true, Modifier.transformedHeight(this, spec),
                ButtonDefaults.filledTonalButtonColors(), rememberSurfaceTransformation(spec), type,
            )
        }
        if (draft != null) {
            item(key = "discard") {
                EntryButton(
                    R.drawable.ic_remove, stringResource(R.string.text_discard), !saving, Modifier.transformedHeight(this, spec),
                    ButtonDefaults.childButtonColors(), rememberSurfaceTransformation(spec),
                ) {
                    haptic.stop()
                    onDiscard(draft.id)
                    onDone()
                }
            }
        }
    }
}

@Composable
private fun Line(text: String, color: androidx.compose.ui.graphics.Color, modifier: Modifier) {
    Text(
        text, style = ChronoType.meta, color = color, textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 2.dp).then(modifier).semantics { liveRegion = LiveRegionMode.Polite },
    )
}

@Composable
private fun EntryButton(
    icon: Int,
    label: String,
    enabled: Boolean,
    modifier: Modifier,
    colors: ButtonColors,
    transformation: androidx.wear.compose.material3.SurfaceTransformation,
    onClick: () -> Unit,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).then(modifier),
        shape = ChronoShapes.pill,
        colors = colors,
        transformation = transformation,
        icon = { Icon(painterResource(icon), contentDescription = null) },
        label = { Text(label, style = ChronoType.name, maxLines = 1) },
    )
}

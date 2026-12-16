package dev.chronoweave.wear.ui.settings

import android.app.Activity
import android.app.RemoteInput
import android.content.Intent
import android.text.format.DateUtils
import android.view.inputmethod.EditorInfo
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.wear.compose.foundation.lazy.TransformingLazyColumn
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.foundation.lazy.rememberTransformingLazyColumnState
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.ListHeader
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.SurfaceTransformation
import androidx.wear.compose.material3.SwitchButton
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.lazy.rememberTransformationSpec
import androidx.wear.compose.material3.lazy.transformedHeight
import androidx.wear.input.RemoteInputIntentHelper
import androidx.wear.input.wearableExtender
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.ui.components.rememberBezelSnapBehavior
import dev.chronoweave.wear.ui.theme.ChronoType
import kotlinx.coroutines.launch

private const val KEY_CODE = "pair_code"
private const val KEY_URL = "server_url"

/** Keeps only digits; a valid pairing code has exactly six. */
fun sanitizePairCode(raw: CharSequence?): String = raw?.filter { it.isDigit() }?.toString().orEmpty()

private fun remoteInputIntent(key: String, label: String, digits: Boolean): Intent {
    val input = RemoteInput.Builder(key)
        .setLabel(label)
        .wearableExtender {
            setEmojisAllowed(false)
            setInputActionType(EditorInfo.IME_ACTION_DONE)
        }
        .build()
    return RemoteInputIntentHelper.createActionRemoteInputIntent().also {
        RemoteInputIntentHelper.putRemoteInputsExtra(it, listOf(input))
        if (digits) RemoteInputIntentHelper.putTitleExtra(it, label)
    }
}

/**
 * Pairing & settings: 6-digit code (masked after entry, expired-code route back to the companion), editable
 * server URL (default https://chrono.ishiroart.com), manual Sync, sync-mode indicator (phone / direct / offline queue),
 * privacy mode for glance surfaces.
 */
@Composable
fun PairingSettingsScreen(
    state: WearState,
    syncing: Boolean,
    onPair: suspend (code: String, url: String) -> SyncEngine.PairResult,
    onSetServerUrl: (String) -> Unit,
    onSyncNow: () -> Unit,
    onPrivacy: (Boolean) -> Unit,
    onUnpair: () -> Unit,
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val colors = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val listState = rememberTransformingLazyColumnState()
    val spec = rememberTransformationSpec()

    var code by rememberSaveable { mutableStateOf("") }
    var pairing by remember { mutableStateOf(false) }
    var feedback by rememberSaveable { mutableStateOf<String?>(null) }

    val codeLabel = stringResource(R.string.pair_code)
    val urlLabel = stringResource(R.string.server_url)
    val invalidFormat = stringResource(R.string.pair_invalid_format)

    val codeLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
        val text = result.data?.let { RemoteInput.getResultsFromIntent(it)?.getCharSequence(KEY_CODE) }
        val digits = sanitizePairCode(text)
        if (digits.length == 6) {
            code = digits
            feedback = null
        } else {
            haptic.performHapticFeedback(HapticFeedbackType.Reject)
            feedback = invalidFormat
        }
    }
    val urlLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
        result.data?.let { RemoteInput.getResultsFromIntent(it)?.getCharSequence(KEY_URL) }?.toString()?.takeIf { it.isNotBlank() }?.let(onSetServerUrl)
    }

    val okText = stringResource(R.string.pair_ok)
    val expiredText = stringResource(R.string.pair_expired)

    ScreenScaffold(scrollState = listState) { contentPadding ->
        BoxWithConstraints(Modifier.fillMaxSize()) {
            TransformingLazyColumn(
                state = listState,
                contentPadding = contentPadding,
                rotaryScrollableBehavior = rememberBezelSnapBehavior(listState),
                modifier = Modifier.fillMaxSize().padding(horizontal = maxWidth * 0.052f),
            ) {
                item("h") {
                    ListHeader(Modifier.fillMaxWidth().transformedHeight(this, spec), transformation = SurfaceTransformation(spec)) {
                        Text(stringResource(R.string.settings), style = ChronoType.name)
                    }
                }
                // Unpaired: the pairing controls come first, since that is why the user opened this screen.
                val pairingSection: TransformingLazyColumnScope.() -> Unit = {
                    item("pair_h") {
                        ListHeader(Modifier.fillMaxWidth().transformedHeight(this, spec), transformation = SurfaceTransformation(spec)) {
                            Text(
                                stringResource(if (state.isPaired) R.string.paired else R.string.pair_title),
                                style = ChronoType.meta,
                                color = if (state.isPaired) colors.secondary else colors.onSurfaceVariant,
                            )
                        }
                    }
                    item("code") {
                        Button(
                            onClick = { codeLauncher.launch(remoteInputIntent(KEY_CODE, codeLabel, digits = true)) },
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = SurfaceTransformation(spec),
                            colors = ButtonDefaults.filledTonalButtonColors(),
                            label = { Text(codeLabel, style = ChronoType.name) },
                            // Masked after entry.
                            secondaryLabel = { Text(if (code.isEmpty()) stringResource(R.string.pair_enter_code) else "• • • • • •", style = ChronoType.meta) },
                        )
                    }
                    item("pair") {
                        Button(
                            onClick = {
                                if (code.length != 6) {
                                    haptic.performHapticFeedback(HapticFeedbackType.Reject)
                                    feedback = invalidFormat
                                    return@Button
                                }
                                pairing = true
                                feedback = null
                                scope.launch {
                                    val result = onPair(code, state.serverUrl)
                                    pairing = false
                                    feedback = when (result) {
                                        SyncEngine.PairResult.Ok -> {
                                            code = ""
                                            haptic.performHapticFeedback(HapticFeedbackType.Confirm)
                                            okText
                                        }
                                        SyncEngine.PairResult.InvalidOrExpired -> {
                                            haptic.performHapticFeedback(HapticFeedbackType.Reject)
                                            code = ""
                                            expiredText
                                        }
                                        is SyncEngine.PairResult.Failed -> {
                                            haptic.performHapticFeedback(HapticFeedbackType.Reject)
                                            when {
                                                result.network -> context.getString(R.string.pair_error_network)
                                                result.httpCode != null -> context.getString(R.string.pair_failed, "HTTP ${result.httpCode}")
                                                else -> context.getString(R.string.pair_error_response)
                                            }
                                        }
                                    }
                                }
                            },
                            enabled = !pairing && code.length == 6,
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = SurfaceTransformation(spec),
                            label = { Text(stringResource(if (pairing) R.string.syncing else R.string.pair_button)) },
                        )
                    }
                    feedback?.let { msg ->
                        item("feedback") {
                            Text(
                                msg,
                                style = ChronoType.meta,
                                textAlign = TextAlign.Center,
                                color = if (msg == okText) colors.secondary else colors.error,
                                modifier = Modifier.fillMaxWidth().padding(4.dp),
                            )
                        }
                    }
                    item("hint") {
                        Text(
                            stringResource(R.string.pair_code_hint),
                            style = ChronoType.meta,
                            color = colors.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth().padding(4.dp),
                        )
                    }
                }
                val statusSection: TransformingLazyColumnScope.() -> Unit = {
                    item("mode") {
                        val pending = state.pendingActions.size
                        val (icon, mode) = when {
                            state.lastSyncError != null && pending > 0 -> R.drawable.ic_offline to stringResource(R.string.sync_offline)
                            state.lastSyncChannel == SyncChannel.PHONE -> R.drawable.ic_phone to stringResource(R.string.sync_phone)
                            state.lastSyncChannel == SyncChannel.DIRECT -> R.drawable.ic_wifi to stringResource(R.string.sync_direct)
                            else -> R.drawable.ic_offline to stringResource(R.string.sync_offline)
                        }
                        val last = if (state.lastSyncEpochMs > 0) {
                            stringResource(R.string.sync_last, DateUtils.getRelativeTimeSpanString(state.lastSyncEpochMs).toString())
                        } else {
                            stringResource(R.string.sync_never)
                        }
                        val detail = buildString {
                            append(last)
                            if (pending > 0) append(" · ").append(pluralStringResource(R.plurals.pending_count, pending, pending))
                            when (state.lastSyncError) {
                                SyncEngine.ERR_AUTH -> append(" · ").append(stringResource(R.string.sync_error_auth))
                                SyncEngine.ERR_OFFLINE -> append(" · ").append(stringResource(R.string.sync_error_offline))
                                SyncEngine.ERR_BOOKMARK_UNSUPPORTED -> append(" · ").append(stringResource(R.string.bookmark_unsupported))
                            }
                        }
                        Button(
                            onClick = onSyncNow,
                            enabled = !syncing,
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = SurfaceTransformation(spec),
                            colors = ButtonDefaults.filledTonalButtonColors(),
                            icon = { Icon(painterResource(icon), contentDescription = null) },
                            label = { Text(if (syncing) stringResource(R.string.syncing) else mode, style = ChronoType.name) },
                            secondaryLabel = { Text(detail, style = ChronoType.meta, maxLines = 3) },
                        )
                    }
                    item("sync") {
                        Button(
                            onClick = onSyncNow,
                            enabled = !syncing,
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = SurfaceTransformation(spec),
                            icon = { Icon(painterResource(R.drawable.ic_sync), contentDescription = null) },
                            label = { Text(stringResource(if (syncing) R.string.syncing else R.string.sync_now)) },
                        )
                    }
                }
                if (state.isPaired) {
                    statusSection()
                    pairingSection()
                } else {
                    pairingSection()
                    statusSection()
                }
                item("url") {
                    Button(
                        onClick = { urlLauncher.launch(remoteInputIntent(KEY_URL, urlLabel, digits = false)) },
                        modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                        transformation = SurfaceTransformation(spec),
                        colors = ButtonDefaults.filledTonalButtonColors(),
                        label = { Text(urlLabel, style = ChronoType.name) },
                        secondaryLabel = { Text(state.serverUrl, style = ChronoType.meta, maxLines = 2) },
                    )
                }
                item("privacy") {
                    SwitchButton(
                        checked = state.privacyMode,
                        onCheckedChange = onPrivacy,
                        modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                        transformation = SurfaceTransformation(spec),
                        label = { Text(stringResource(R.string.privacy_mode), style = ChronoType.name) },
                        secondaryLabel = { Text(stringResource(R.string.privacy_mode_hint), style = ChronoType.meta) },
                    )
                }
                if (state.isPaired) {
                    item("unpair") {
                        Button(
                            onClick = onUnpair,
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = SurfaceTransformation(spec),
                            colors = ButtonDefaults.outlinedButtonColors(),
                            border = ButtonDefaults.outlinedButtonBorder(enabled = true),
                            label = { Text(stringResource(R.string.unpair)) },
                        )
                    }
                }
            }
        }
    }
}

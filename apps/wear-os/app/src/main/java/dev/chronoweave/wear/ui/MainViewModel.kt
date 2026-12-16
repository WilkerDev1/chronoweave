package dev.chronoweave.wear.ui

import android.app.Application
import android.os.SystemClock
import android.text.format.DateFormat
import androidx.compose.runtime.Immutable
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.data.PomodoroPreset
import dev.chronoweave.wear.data.StartGrace
import dev.chronoweave.wear.data.TimerMutation
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearDraft
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.PomodoroController
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.sync.SyncNotice
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import java.util.Date

@Immutable
data class UndoInfo(val mutation: TimerMutation, val title: String)

/** Where the UI should go after handling a deep link from Tile / complication / Ongoing chip. */
sealed interface NavTarget {
    data object Deck : NavTarget
    data object Goals : NavTarget
    data class Detail(val timerId: String) : NavTarget
}

class MainViewModel(app: Application) : AndroidViewModel(app) {

    private val graph = app.graph
    private val repo = graph.repository

    val state: StateFlow<WearState?> = repo.state.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    private val _undo = MutableStateFlow<UndoInfo?>(null)
    val undo: StateFlow<UndoInfo?> = _undo.asStateFlow()
    private var undoJob: Job? = null

    private val _syncing = MutableStateFlow(false)
    val syncing: StateFlow<Boolean> = _syncing.asStateFlow()

    private val _message = MutableStateFlow<String?>(null)
    val message: StateFlow<String?> = _message.asStateFlow()

    /** «Empecé hace…»: the latest real local start, adjustable with the bezel for 5 s (monotonic clock). */
    private val _startGrace = MutableStateFlow<StartGrace?>(null)
    val startGrace: StateFlow<StartGrace?> = _startGrace.asStateFlow()

    init {
        // What an old server / phone bridge cannot take or refuses: say so once, never vibrate (it is a sync, not a gesture).
        viewModelScope.launch {
            graph.sync.notices.collect { notice ->
                val ctx = getApplication<Application>()
                _message.value = ctx.getString(
                    when (notice) {
                        SyncNotice.BOOKMARK_UNSUPPORTED -> R.string.bookmark_unsupported
                        SyncNotice.BOOKMARK_REJECTED -> R.string.bookmark_rejected
                        SyncNotice.EDIT_CONFLICT -> R.string.edit_conflict
                        SyncNotice.EDIT_TASK_CONFLICT -> R.string.edit_task_conflict
                        SyncNotice.EDIT_REJECTED -> R.string.edit_rejected
                    },
                )
            }
        }
    }

    /** Only a real local creation opens the window (latest start wins); failures, focus and resumes never do. */
    private fun offerStartGrace(m: TimerMutation?) {
        StartGrace.fromMutation(m, SystemClock.elapsedRealtime())?.let { _startGrace.value = it }
    }

    /** Ends the window (expiry, pause, stop, page/screen left, ambient). Only the given window, if one is passed. */
    fun clearStartGrace(grace: StartGrace? = null) {
        if (grace == null || _startGrace.value == grace) _startGrace.value = null
    }

    fun start(activityId: String, focusTargetMs: Long? = null, onStarted: (String?) -> Unit = {}) = viewModelScope.launch {
        val m = repo.start(activityId, focusTargetMs)
        offerStartGrace(m)
        onStarted(m?.selectedTimerId)
    }

    /** 1-tap unfiltered free timer: no favorite, project or tag («Tiempo libre»). */
    fun startFree(onStarted: (String?) -> Unit = {}) = viewModelScope.launch {
        val m = repo.startFree(getApplication<Application>().getString(R.string.free_timer))
        offerStartGrace(m)
        onStarted(m?.selectedTimerId)
    }

    /** «Por proyecto»: a new clock linked to a synced project. */
    fun startProject(projectId: String, focusTargetMs: Long? = null) = viewModelScope.launch {
        val m = repo.startProject(projectId, focusTargetMs)
        if (m == null) _message.value = getApplication<Application>().getString(R.string.start_target_gone) else offerStartGrace(m)
    }

    /** «Por etiqueta»: a new clock tagged with a synced tag. */
    fun startTag(tagId: String, focusTargetMs: Long? = null) = viewModelScope.launch {
        val m = repo.startTag(tagId, focusTargetMs)
        if (m == null) _message.value = getApplication<Application>().getString(R.string.start_target_gone) else offerStartGrace(m)
    }

    /** «▶ Iniciar» on a goal: one clock that carries the filters of the goal, or of both combined goals. */
    fun startFiltered(projectId: String?, tagId: String?) = viewModelScope.launch {
        val ctx = getApplication<Application>()
        val m = repo.startFiltered(projectId, tagId, ctx.getString(R.string.free_timer))
        if (m == null) _message.value = ctx.getString(R.string.start_target_gone) else offerStartGrace(m)
    }

    fun linkGoals(goalId: String, otherGoalId: String?) = viewModelScope.launch { repo.linkGoals(goalId, otherGoalId) }

    /** Moves the entry to [projectId], or out of its project (null). The same entry: never a new clock. */
    fun assignProject(timerId: String, projectId: String?) = edit {
        repo.assignProject(timerId, projectId) ?: return@edit null
        val ctx = getApplication<Application>()
        repo.current().project(projectId)?.let { ctx.getString(R.string.assign_project_done, it.name) }
            ?: ctx.getString(R.string.assign_project_removed)
    }

    /** Adds or removes one tag of the entry. */
    fun assignTag(timerId: String, tagId: String, add: Boolean) = edit {
        repo.assignTag(timerId, tagId, add) ?: return@edit null
        val name = repo.current().tag(tagId)?.name.orEmpty()
        getApplication<Application>().getString(if (add) R.string.assign_tag_added else R.string.assign_tag_removed, name)
    }

    /** Runs an edit whose outcome is a banner; a server or phone that cannot take edits queues nothing. */
    private fun edit(change: suspend () -> String?) = viewModelScope.launch {
        val ctx = getApplication<Application>()
        _message.value = if (repo.current().canEditEntries) {
            change() ?: ctx.getString(R.string.edit_rejected_plain)
        } else {
            ctx.getString(R.string.edit_unsupported)
        }
    }

    /** Keeps what was dictated or typed for its original entry, before any review. One draft per entry and kind. */
    fun keepDraft(draft: WearDraft) = viewModelScope.launch { repo.keepDraft(draft) }

    fun discardDraft(draftId: String) = viewModelScope.launch { repo.discardDraft(draftId) }

    /** Guardar: queues the reviewed text once; without a transport that takes it, it stays as a draft. */
    fun saveDraft(draft: WearDraft, onResult: (Boolean) -> Unit) = viewModelScope.launch {
        val ctx = getApplication<Application>()
        if (!repo.current().canEditEntries) {
            _message.value = ctx.getString(R.string.edit_unsupported)
            onResult(false)
            return@launch
        }
        val saved = runCatching { repo.saveDraft(draft) }.getOrNull() != null
        _message.value = ctx.getString(
            when {
                !saved -> R.string.text_kept
                draft.kind == DraftKind.TITLE -> R.string.text_saved_title
                else -> R.string.text_saved_note
            },
        )
        onResult(saved)
    }

    /**
     * «Marca este momento». [onResult] runs on the main thread AFTER the BOOKMARK is persisted in the offline queue
     * (true: confirm with the double tick + banner) or after it could not be (false: reject, error banner, no
     * confirmation). The clock itself never changes.
     */
    fun bookmark(timerId: String, onResult: (Boolean) -> Unit = {}) = viewModelScope.launch {
        val ctx = getApplication<Application>()
        val mark = runCatching { repo.bookmark(timerId)?.bookmark }.getOrNull()
        if (mark == null) {
            _message.value = ctx.getString(R.string.bookmark_failed)
            onResult(false)
            return@launch
        }
        val at = DateFormat.getTimeFormat(ctx).format(Date(mark.atEpochMs))
        _message.value = ctx.getString(R.string.bookmark_banner, at, (mark.elapsedMs / 60_000L).toInt())
        onResult(true)
    }

    fun toggle(timerId: String) = viewModelScope.launch { repo.toggle(timerId) }

    // Pomodoro companion (server-mirrored, or local fallback on older servers / phone-only pairing).
    // A null activity starts an unfiltered block (no favorite needed).
    fun pomodoroStart(activityId: String?, preset: PomodoroPreset) = viewModelScope.launch {
        if (graph.pomodoro.start(activityId, preset) == PomodoroController.StartResult.NO_ACTIVITY) {
            _message.value = getApplication<Application>().getString(R.string.pomo_no_favorites)
        }
    }
    fun pomodoroTogglePause() = viewModelScope.launch { graph.pomodoro.togglePause() }
    fun pomodoroStartBreak() = viewModelScope.launch { graph.pomodoro.startBreak() }
    fun pomodoroSkip() = viewModelScope.launch { graph.pomodoro.skipBreak() }
    fun pomodoroStop() = viewModelScope.launch { graph.pomodoro.stop() }
    fun pomodoroReset() = viewModelScope.launch { graph.pomodoro.reset() }
    fun pomodoroCheckDue() = viewModelScope.launch { graph.pomodoro.checkDue() }
    fun pomodoroRefresh() = viewModelScope.launch { graph.pomodoro.refresh() }
    fun select(timerId: String?) = viewModelScope.launch { repo.select(timerId) }
    fun adjust(timerId: String, deltaMs: Long) = viewModelScope.launch { repo.adjust(timerId, deltaMs) }

    /** Stops only [timerId]; the STOP is held for [SyncEngine.UNDO_WINDOW_MS] so Undo is free. */
    fun stop(timerId: String) = viewModelScope.launch {
        val m = repo.stop(timerId) ?: return@launch
        val removed = m.removed ?: return@launch
        _undo.value = UndoInfo(m, removed.title.ifBlank { getApplication<Application>().getString(R.string.free_timer) })
        undoJob?.cancel()
        undoJob = viewModelScope.launch {
            delay(SyncEngine.UNDO_WINDOW_MS)
            _undo.value = null
        }
    }

    fun undoStop() = viewModelScope.launch {
        val info = _undo.value ?: return@launch
        _undo.value = null
        undoJob?.cancel()
        repo.undoStop(info.mutation)
    }

    fun syncNow() = viewModelScope.launch {
        _syncing.value = true
        try {
            graph.sync.syncNow(force = true)
        } finally {
            _syncing.value = false
        }
    }

    suspend fun pair(code: String, serverUrl: String): SyncEngine.PairResult = graph.sync.pair(code, serverUrl)

    fun setServerUrl(url: String) = viewModelScope.launch {
        val normalized = DirectSyncClient.normalizeBaseUrl(url)
        if (normalized.isNotEmpty()) graph.store.update { it.copy(serverUrl = normalized, pomodoroServer = null) }
    }

    fun setPrivacy(enabled: Boolean) = viewModelScope.launch {
        val next = graph.store.update { it.copy(privacyMode = enabled) }
        graph.surfaces.refresh(next)
    }

    fun unpair() = viewModelScope.launch {
        val next = graph.store.update { it.signedOut() }
        graph.surfaces.refresh(next) // drop the Ongoing Activity, Tile and complications of the old account
    }

    fun clearMessage() {
        _message.value = null
    }

    /**
     * Executes a Tile action after revalidating it against current state (the Tile may be stale):
     * Pause only if that timer is still running, Resume only if still paused, Start only if the favorite exists.
     */
    suspend fun handleDeepLink(req: DeepLinks.Request): NavTarget {
        val s = repo.current()
        val timer = s.timer(req.timerId)
        val ctx = getApplication<Application>()
        return when (req.action) {
            DeepLinks.ACTION_PAUSE, DeepLinks.ACTION_RESUME -> {
                val wantRunning = req.action == DeepLinks.ACTION_PAUSE
                if (timer == null || (req.expectedState != null && timer.state != TimerState.valueOf(req.expectedState))) {
                    _message.value = ctx.getString(R.string.tile_stale)
                    timer?.let { NavTarget.Detail(it.id) } ?: NavTarget.Deck
                } else {
                    if (timer.isRunning == wantRunning) {
                        if (wantRunning) repo.pause(timer.id) else repo.resume(timer.id)
                    }
                    repo.select(timer.id)
                    NavTarget.Detail(timer.id)
                }
            }
            DeepLinks.ACTION_START -> {
                val m = req.activityId?.let { repo.start(it) }
                offerStartGrace(m)
                NavTarget.Deck // the dial brings the new clock to the centre, with its «Empecé hace…» window
            }
            DeepLinks.ACTION_START_FREE -> {
                // A stale Tile may still offer a free start: what already runs is shown instead of doubled.
                if (s.hasRunning) {
                    _message.value = ctx.getString(R.string.tile_stale_running)
                } else {
                    offerStartGrace(repo.startFree(ctx.getString(R.string.free_timer)))
                }
                NavTarget.Deck
            }
            DeepLinks.ACTION_OPEN_DECK -> {
                timer?.let { repo.select(it.id) }
                NavTarget.Deck
            }
            DeepLinks.ACTION_OPEN_DETAIL -> timer?.let { repo.select(it.id); NavTarget.Detail(it.id) } ?: NavTarget.Deck
            DeepLinks.ACTION_OPEN_GOALS -> NavTarget.Goals
            else -> NavTarget.Deck
        }
    }
}

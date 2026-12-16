package dev.chronoweave.wear.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.PomodoroPreset
import dev.chronoweave.wear.data.TimerMutation
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.PomodoroController
import dev.chronoweave.wear.sync.SyncEngine
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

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

    fun start(activityId: String, focusTargetMs: Long? = null, onStarted: (String?) -> Unit = {}) = viewModelScope.launch {
        val m = repo.start(activityId, focusTargetMs)
        onStarted(m?.selectedTimerId)
    }

    /** 1-tap unfiltered free timer: no favorite, project or tag («Tiempo libre»). */
    fun startFree(onStarted: (String?) -> Unit = {}) = viewModelScope.launch {
        val m = repo.startFree(getApplication<Application>().getString(R.string.free_timer))
        onStarted(m?.selectedTimerId)
    }

    /** «Por proyecto»: a new clock linked to a synced project. */
    fun startProject(projectId: String) = viewModelScope.launch {
        if (repo.startProject(projectId) == null) _message.value = getApplication<Application>().getString(R.string.start_target_gone)
    }

    /** «Por etiqueta»: a new clock tagged with a synced tag. */
    fun startTag(tagId: String) = viewModelScope.launch {
        if (repo.startTag(tagId) == null) _message.value = getApplication<Application>().getString(R.string.start_target_gone)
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
                m?.selectedTimerId?.let { NavTarget.Detail(it) } ?: NavTarget.Deck
            }
            DeepLinks.ACTION_OPEN_DETAIL -> timer?.let { repo.select(it.id); NavTarget.Detail(it.id) } ?: NavTarget.Deck
            DeepLinks.ACTION_OPEN_GOALS -> NavTarget.Goals
            else -> NavTarget.Deck
        }
    }
}

package dev.chronoweave.wear.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** Persistence seam: production uses DataStore, unit tests use [InMemoryStateStore]. */
interface WearStateStore {
    val state: Flow<WearState>
    suspend fun current(): WearState = state.first()
    /** Atomically read-modify-write; returns the persisted state. */
    suspend fun update(transform: (WearState) -> WearState): WearState
}

private val Context.chronoDataStore: DataStore<Preferences> by preferencesDataStore(name = "chronoweave")

/**
 * Tiny Preferences DataStore with JSON-encoded lists (kotlinx.serialization). No Room/SQLite on the watch:
 * the whole state is a few KB and every write is a single atomic `edit {}`.
 */
class ChronoStore(context: Context, private val defaultServerUrl: String) : WearStateStore {

    private val store = context.applicationContext.chronoDataStore
    @Volatile private var lastWritten: WearState? = null
    @Volatile private var latestSnapshot: WearState? = null

    override val state: Flow<WearState> = store.data
        .map { prefs ->
            val decoded = prefs.toState()
            latestSnapshot = decoded
            decoded
        }
        .distinctUntilChanged()
        .flowOn(Dispatchers.Default)

    override suspend fun current(): WearState =
        lastWritten ?: latestSnapshot ?: withContext(Dispatchers.IO) { state.first() }

    override suspend fun update(transform: (WearState) -> WearState): WearState = withContext(Dispatchers.IO) {
        var result: WearState? = null
        store.edit { prefs ->
            val prev = lastWritten ?: prefs.toState()
            val next = transform(prev)
            if (lastWritten == null || next != prev) {
                prefs.writeDiff(prev = lastWritten, s = next)
                lastWritten = next
                latestSnapshot = next
            }
            result = next
        }
        result!!
    }

    private fun Preferences.toState(): WearState = WearState(
        serverUrl = this[K.serverUrl] ?: defaultServerUrl,
        accessToken = this[K.accessToken],
        refreshToken = this[K.refreshToken],
        activeTimers = decode(this[K.timers], timersSer),
        quickActivities = decode(this[K.quick], quickSer),
        projects = decode(this[K.projects], projectsSer),
        tags = decode(this[K.tags], tagsSer),
        goals = decode(this[K.goals], goalsSer),
        pendingActions = decode(this[K.pending], pendingSer),
        lastSyncEpochMs = this[K.lastSync] ?: 0L,
        selectedTimerId = this[K.selected],
        todayTotalMs = this[K.todayTotal] ?: 0L,
        todayTotalAtEpochMs = this[K.todayTotalAt] ?: 0L,
        dailyGoalMs = this[K.dailyGoal],
        privacyMode = this[K.privacy] ?: false,
        lastSyncChannel = this[K.channel]?.let { runCatching { SyncChannel.valueOf(it) }.getOrNull() } ?: SyncChannel.NONE,
        lastSyncError = this[K.syncError],
        pomodoro = this[K.pomodoro]?.let { raw -> runCatching { StoreJson.decodeFromString(WearPomodoro.serializer(), raw) }.getOrNull() },
        accentDarkHex = this[K.accent],
        pomodoroServer = this[K.pomodoroServer],
        capsPhone = this[K.capsPhone] ?: 0,
        capsDirect = this[K.capsDirect] ?: 0,
        hilo = this[K.hilo]?.let { raw -> runCatching { StoreJson.decodeFromString(WearDay.serializer(), raw) }.getOrNull() },
        goalLinks = decode(this[K.goalLinks], linksSer),
        drafts = decode(this[K.drafts], draftsSer),
    )

    private fun MutablePreferences.writeDiff(prev: WearState?, s: WearState) {
        if (prev == null || prev.serverUrl != s.serverUrl) this[K.serverUrl] = s.serverUrl
        if (prev == null || prev.accessToken != s.accessToken) setOrRemove(K.accessToken, s.accessToken)
        if (prev == null || prev.refreshToken != s.refreshToken) setOrRemove(K.refreshToken, s.refreshToken)
        if (prev == null || (prev.activeTimers !== s.activeTimers && prev.activeTimers != s.activeTimers)) {
            this[K.timers] = StoreJson.encodeToString(timersSer, s.activeTimers)
        }
        if (prev == null || (prev.quickActivities !== s.quickActivities && prev.quickActivities != s.quickActivities)) {
            this[K.quick] = StoreJson.encodeToString(quickSer, s.quickActivities)
        }
        if (prev == null || (prev.projects !== s.projects && prev.projects != s.projects)) {
            this[K.projects] = StoreJson.encodeToString(projectsSer, s.projects)
        }
        if (prev == null || (prev.tags !== s.tags && prev.tags != s.tags)) {
            this[K.tags] = StoreJson.encodeToString(tagsSer, s.tags)
        }
        if (prev == null || (prev.goals !== s.goals && prev.goals != s.goals)) {
            this[K.goals] = StoreJson.encodeToString(goalsSer, s.goals)
        }
        if (prev == null || (prev.pendingActions !== s.pendingActions && prev.pendingActions != s.pendingActions)) {
            this[K.pending] = StoreJson.encodeToString(pendingSer, s.pendingActions)
        }
        if (prev == null || prev.lastSyncEpochMs != s.lastSyncEpochMs) this[K.lastSync] = s.lastSyncEpochMs
        if (prev == null || prev.selectedTimerId != s.selectedTimerId) setOrRemove(K.selected, s.selectedTimerId)
        if (prev == null || prev.todayTotalMs != s.todayTotalMs) this[K.todayTotal] = s.todayTotalMs
        if (prev == null || prev.todayTotalAtEpochMs != s.todayTotalAtEpochMs) this[K.todayTotalAt] = s.todayTotalAtEpochMs
        if (prev == null || prev.dailyGoalMs != s.dailyGoalMs) setOrRemove(K.dailyGoal, s.dailyGoalMs)
        if (prev == null || prev.privacyMode != s.privacyMode) this[K.privacy] = s.privacyMode
        if (prev == null || prev.lastSyncChannel != s.lastSyncChannel) this[K.channel] = s.lastSyncChannel.name
        if (prev == null || prev.lastSyncError != s.lastSyncError) setOrRemove(K.syncError, s.lastSyncError)
        if (prev == null || prev.pomodoro != s.pomodoro) {
            setOrRemove(K.pomodoro, s.pomodoro?.let { StoreJson.encodeToString(WearPomodoro.serializer(), it) })
        }
        if (prev == null || prev.accentDarkHex != s.accentDarkHex) setOrRemove(K.accent, s.accentDarkHex)
        if (prev == null || prev.pomodoroServer != s.pomodoroServer) setOrRemove(K.pomodoroServer, s.pomodoroServer)
        if (prev == null || prev.capsPhone != s.capsPhone) this[K.capsPhone] = s.capsPhone
        if (prev == null || prev.capsDirect != s.capsDirect) this[K.capsDirect] = s.capsDirect
        if (prev == null || (prev.hilo !== s.hilo && prev.hilo != s.hilo)) {
            setOrRemove(K.hilo, s.hilo?.let { StoreJson.encodeToString(WearDay.serializer(), it) })
        }
        if (prev == null || prev.goalLinks != s.goalLinks) this[K.goalLinks] = StoreJson.encodeToString(linksSer, s.goalLinks)
        if (prev == null || prev.drafts != s.drafts) this[K.drafts] = StoreJson.encodeToString(draftsSer, s.drafts)
    }

    private fun <T> MutablePreferences.setOrRemove(key: Preferences.Key<T>, value: T?) {
        if (value == null) remove(key) else this[key] = value
    }

    private object K {
        val serverUrl = stringPreferencesKey("server_url")
        val accessToken = stringPreferencesKey("access_token")
        val refreshToken = stringPreferencesKey("refresh_token")
        val timers = stringPreferencesKey("active_timers")
        val quick = stringPreferencesKey("quick_activities")
        val projects = stringPreferencesKey("projects")
        val tags = stringPreferencesKey("tags")
        val goals = stringPreferencesKey("goals")
        val pending = stringPreferencesKey("pending_actions")
        val lastSync = longPreferencesKey("last_sync_epoch_ms")
        val selected = stringPreferencesKey("selected_timer_id")
        val todayTotal = longPreferencesKey("today_total_ms")
        val todayTotalAt = longPreferencesKey("today_total_at_ms")
        val dailyGoal = longPreferencesKey("daily_goal_ms")
        val privacy = booleanPreferencesKey("privacy_mode")
        val channel = stringPreferencesKey("last_sync_channel")
        val syncError = stringPreferencesKey("last_sync_error")
        val pomodoro = stringPreferencesKey("pomodoro")
        val accent = stringPreferencesKey("accent_dark_hex")
        val pomodoroServer = booleanPreferencesKey("pomodoro_server")
        val capsPhone = intPreferencesKey("wear_caps_phone")
        val capsDirect = intPreferencesKey("wear_caps_direct")
        val hilo = stringPreferencesKey("hilo")
        val goalLinks = stringPreferencesKey("goal_links")
        val drafts = stringPreferencesKey("drafts")
    }

    companion object {
        internal val StoreJson = Json { ignoreUnknownKeys = true; encodeDefaults = false; explicitNulls = false }
        private val timersSer = ListSerializer(WearTimer.serializer())
        private val quickSer = ListSerializer(WearQuickActivity.serializer())
        private val projectsSer = ListSerializer(WearProject.serializer())
        private val tagsSer = ListSerializer(WearTag.serializer())
        private val goalsSer = ListSerializer(WearGoalSummary.serializer())
        private val linksSer = ListSerializer(WearGoalLink.serializer())
        private val draftsSer = ListSerializer(WearDraft.serializer())
        private val pendingSer = ListSerializer(PendingWearAction.serializer())

        private fun <T> decode(raw: String?, ser: kotlinx.serialization.KSerializer<List<T>>): List<T> =
            if (raw.isNullOrEmpty()) emptyList() else runCatching { StoreJson.decodeFromString(ser, raw) }.getOrDefault(emptyList())
    }
}

/** Test/preview store. */
class InMemoryStateStore(initial: WearState) : WearStateStore {
    private val flow = MutableStateFlow(initial)
    override val state: StateFlow<WearState> = flow
    override suspend fun update(transform: (WearState) -> WearState): WearState {
        flow.update(transform)
        return flow.value
    }
}

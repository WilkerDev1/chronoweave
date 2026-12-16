package dev.chronoweave.wear.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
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

    override val state: Flow<WearState> = store.data.map { it.toState() }.distinctUntilChanged()

    override suspend fun update(transform: (WearState) -> WearState): WearState {
        var result: WearState? = null
        store.edit { prefs ->
            val next = transform(prefs.toState())
            prefs.write(next)
            result = next
        }
        return result!!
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
    )

    private fun MutablePreferences.write(s: WearState) {
        this[K.serverUrl] = s.serverUrl
        setOrRemove(K.accessToken, s.accessToken)
        setOrRemove(K.refreshToken, s.refreshToken)
        this[K.timers] = StoreJson.encodeToString(timersSer, s.activeTimers)
        this[K.quick] = StoreJson.encodeToString(quickSer, s.quickActivities)
        this[K.projects] = StoreJson.encodeToString(projectsSer, s.projects)
        this[K.tags] = StoreJson.encodeToString(tagsSer, s.tags)
        this[K.goals] = StoreJson.encodeToString(goalsSer, s.goals)
        this[K.pending] = StoreJson.encodeToString(pendingSer, s.pendingActions)
        this[K.lastSync] = s.lastSyncEpochMs
        setOrRemove(K.selected, s.selectedTimerId)
        this[K.todayTotal] = s.todayTotalMs
        this[K.todayTotalAt] = s.todayTotalAtEpochMs
        setOrRemove(K.dailyGoal, s.dailyGoalMs)
        this[K.privacy] = s.privacyMode
        this[K.channel] = s.lastSyncChannel.name
        setOrRemove(K.syncError, s.lastSyncError)
        setOrRemove(K.pomodoro, s.pomodoro?.let { StoreJson.encodeToString(WearPomodoro.serializer(), it) })
        setOrRemove(K.accent, s.accentDarkHex)
        setOrRemove(K.pomodoroServer, s.pomodoroServer)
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
    }

    companion object {
        internal val StoreJson = Json { ignoreUnknownKeys = true; encodeDefaults = false; explicitNulls = false }
        private val timersSer = ListSerializer(WearTimer.serializer())
        private val quickSer = ListSerializer(WearQuickActivity.serializer())
        private val projectsSer = ListSerializer(WearProject.serializer())
        private val tagsSer = ListSerializer(WearTag.serializer())
        private val goalsSer = ListSerializer(WearGoalSummary.serializer())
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

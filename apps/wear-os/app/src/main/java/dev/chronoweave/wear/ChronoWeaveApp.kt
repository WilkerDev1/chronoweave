package dev.chronoweave.wear

import android.app.Application
import android.content.Context
import dev.chronoweave.wear.data.ChronoStore
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.RepositoryEffects
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.services.SurfaceRefresher
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.sync.WearableDataLayerBridge
import dev.chronoweave.wear.sync.WorkManagerSyncScheduler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

class ChronoWeaveApp : Application() {
    val graph: AppGraph by lazy { AppGraph(this) }
}

/** Hand-rolled DI: a handful of singletons, no reflection, no annotation processing. */
class AppGraph(app: Application) {
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val store = ChronoStore(app, BuildConfig.DEFAULT_SERVER_URL)
    val surfaces = SurfaceRefresher(app)

    val sync: SyncEngine = SyncEngine(
        scope = appScope,
        store = store,
        bridge = WearableDataLayerBridge(app),
        direct = DirectSyncClient(),
        scheduler = WorkManagerSyncScheduler(app),
        onStateChanged = surfaces::refresh,
    )

    val repository = TimerRepository(
        store = store,
        effects = object : RepositoryEffects {
            override fun onStateChanged(state: WearState) = surfaces.refresh(state)
            override fun onActionQueued(state: WearState, action: PendingWearAction) = sync.scheduleFlush(action)
        },
    )
}

val Context.graph: AppGraph get() = (applicationContext as ChronoWeaveApp).graph

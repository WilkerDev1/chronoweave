package dev.chronoweave.wear.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import dev.chronoweave.wear.graph
import java.util.concurrent.TimeUnit

/**
 * The only background sync on the watch: a one-shot, network-constrained job that exists only while
 * `pendingActions` is non-empty (e.g. an action taken in airplane mode). No periodic work, ever.
 */
class PendingActionsWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val graph = applicationContext.graph
        if (graph.store.current().pendingActions.isEmpty()) return Result.success()
        graph.sync.syncNow(force = true)
        return if (graph.store.current().pendingActions.isEmpty()) Result.success() else Result.retry()
    }
}

class WorkManagerSyncScheduler(private val context: Context) : SyncScheduler {
    override fun scheduleCatchUp() {
        val request = OneTimeWorkRequestBuilder<PendingActionsWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setInitialDelay(2, TimeUnit.MINUTES)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 2, TimeUnit.MINUTES)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(UNIQUE, ExistingWorkPolicy.KEEP, request)
    }

    override fun cancelCatchUp() {
        WorkManager.getInstance(context).cancelUniqueWork(UNIQUE)
    }

    private companion object { const val UNIQUE = "chronoweave-pending-catchup" }
}

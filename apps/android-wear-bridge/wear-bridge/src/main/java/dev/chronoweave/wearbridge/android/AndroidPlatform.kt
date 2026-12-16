package dev.chronoweave.wearbridge.android

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import dev.chronoweave.wearbridge.WearBridgeManager
import dev.chronoweave.wearbridge.protocol.WearSyncProtocol
import dev.chronoweave.wearbridge.sync.BlockReason
import dev.chronoweave.wearbridge.sync.BridgeLogger
import dev.chronoweave.wearbridge.sync.KeyValueStore
import dev.chronoweave.wearbridge.sync.PhoneSyncCredentials
import dev.chronoweave.wearbridge.sync.RetryScheduler
import dev.chronoweave.wearbridge.sync.ServerUrlPolicy
import dev.chronoweave.wearbridge.sync.SnapshotPublisher
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal const val TAG = "ChronoWearBridge"

internal val androidLogger = BridgeLogger { message, error ->
    if (error == null) Log.i(TAG, message) else Log.w(TAG, message, error)
}

/**
 * [KeyValueStore] over a private [SharedPreferences] file. Uses commit() on purpose: queue and
 * dedup state must be on disk before the watch is acked. Always called off the main thread.
 */
@SuppressLint("ApplySharedPref")
internal class SharedPreferencesKeyValueStore(private val prefs: SharedPreferences) : KeyValueStore {
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun putString(key: String, value: String) { prefs.edit().putString(key, value).commit() }
    override fun remove(key: String) { prefs.edit().remove(key).commit() }

    companion object {
        const val STATE_PREFS = "chronoweave_wear_bridge_state"

        fun state(context: Context) = SharedPreferencesKeyValueStore(
            context.applicationContext.getSharedPreferences(STATE_PREFS, Context.MODE_PRIVATE),
        )
    }
}

/**
 * Bearer token storage: AES-256-GCM with a non-exportable Android Keystore key; only the
 * ciphertext touches disk. (Replaces the deprecated `EncryptedSharedPreferences`.) If the key is
 * gone (backup restored onto a new device, keystore wiped) the credentials read as absent and
 * the app simply re-saves them after sign-in.
 */
@SuppressLint("ApplySharedPref")
internal class SecureCredentialStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun save(serverUrl: String, accessToken: String) {
        val url = ServerUrlPolicy.normalize(serverUrl)
        require(accessToken.isNotBlank()) { "access token is empty" }
        val sealed = encrypt(accessToken.toByteArray(Charsets.UTF_8))
        prefs.edit()
            .putString(KEY_URL, url)
            .putString(KEY_TOKEN, Base64.encodeToString(sealed, Base64.NO_WRAP))
            .commit()
    }

    @Synchronized
    fun load(): PhoneSyncCredentials? {
        val url = prefs.getString(KEY_URL, null) ?: return null
        val sealed = prefs.getString(KEY_TOKEN, null) ?: return null
        return try {
            val token = String(decrypt(Base64.decode(sealed, Base64.NO_WRAP)), Charsets.UTF_8)
            PhoneSyncCredentials(url, token)
        } catch (e: Exception) {
            Log.w(TAG, "stored credentials unreadable; clearing", e)
            clear()
            null
        }
    }

    @Synchronized
    fun clear() {
        prefs.edit().clear().commit()
    }

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return gen.generateKey()
    }

    /** Output: 12-byte IV || ciphertext+tag. */
    private fun encrypt(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(AAD)
        val ct = cipher.doFinal(plain)
        val iv = cipher.iv
        check(iv.size == IV_BYTES) { "unexpected IV length ${iv.size}" }
        return iv + ct
    }

    private fun decrypt(sealed: ByteArray): ByteArray {
        if (sealed.size <= IV_BYTES) throw GeneralSecurityException("ciphertext too short")
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, IV_BYTES))
        cipher.updateAAD(AAD)
        return cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
    }

    companion object {
        private const val PREFS = "chronoweave_wear_bridge_secure"
        private const val KEY_URL = "server_url"
        private const val KEY_TOKEN = "access_token_gcm"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "chronoweave_wear_bridge_token_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_BYTES = 12
        private val AAD = "chronoweave.wear.token.v1".toByteArray(Charsets.UTF_8)
    }
}

/** Writes `/chronoweave/snapshot` as a DataItem; the Data Layer syncs it over Bluetooth. */
internal class DataLayerSnapshotPublisher(context: Context) : SnapshotPublisher {
    private val dataClient = Wearable.getDataClient(context.applicationContext)

    override fun publish(snapshotBytes: ByteArray, urgent: Boolean) {
        val request = PutDataMapRequest.create(WearSyncProtocol.PATH_SNAPSHOT).apply {
            dataMap.putByteArray(WearSyncProtocol.DATA_KEY_SNAPSHOT_JSON, snapshotBytes)
            dataMap.putLong(WearSyncProtocol.DATA_KEY_PUSHED_AT_MS, System.currentTimeMillis())
        }.asPutDataRequest()
        // Urgent only for user-initiated round trips; background refreshes ride the next batch.
        if (urgent) request.setUrgent()
        Tasks.await(dataClient.putDataItem(request), 10, TimeUnit.SECONDS)
    }
}

/** Retries the offline queue with WorkManager once any network is available. */
internal class WorkManagerRetryScheduler(private val context: Context) : RetryScheduler {
    override fun scheduleFlush() = scheduleFlush(replace = false)

    /** [replace]: restart now instead of keeping a flush that may be parked in a long backoff. */
    fun scheduleFlush(replace: Boolean) {
        val request = OneTimeWorkRequestBuilder<FlushPendingActionsWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .addTag(WORK_NAME)
            .build()
        WorkManager.getInstance(context.applicationContext)
            .enqueueUniqueWork(WORK_NAME, if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, request)
    }

    companion object {
        const val WORK_NAME = "chronoweave-wear-flush"
    }
}

class FlushPendingActionsWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        val result = WearBridgeManager.engine(applicationContext).flushPending()
        Log.i(TAG, "flush: delivered=${result.delivered} remaining=${result.remaining} blocked=${result.blockedBy}")
        return when (result.blockedBy) {
            BlockReason.NETWORK, BlockReason.SERVER -> if (runAttemptCount < 12) Result.retry() else Result.failure()
            // AUTH / NO_CREDENTIALS: wait for savePhoneSyncCredentials() to reschedule.
            // PHONE_PENDING: the phone app's next snapshot push (with the server id) resumes the flush.
            else -> Result.success()
        }
    }
}


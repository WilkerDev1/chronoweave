# Instantiated reflectively by WorkManager / Play Services.
-keep class dev.chronoweave.wearbridge.ChronoWearPhoneListenerService { <init>(); }
-keep class dev.chronoweave.wearbridge.android.FlushPendingActionsWorker {
    <init>(android.content.Context, androidx.work.WorkerParameters);
}

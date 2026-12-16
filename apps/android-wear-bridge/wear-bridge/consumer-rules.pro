# Instantiated reflectively by WorkManager / Play Services.
-keep class dev.chronoweave.wearbridge.ChronoWearPhoneListenerService { <init>(); }
-keep class dev.chronoweave.wearbridge.android.FlushPendingActionsWorker {
    <init>(android.content.Context, androidx.work.WorkerParameters);
}
-keep class * extends androidx.room.RoomDatabase { <init>(); }
-keep class androidx.work.impl.WorkDatabase_Impl { <init>(); }
-keep class * extends androidx.work.InputMerger { <init>(); }

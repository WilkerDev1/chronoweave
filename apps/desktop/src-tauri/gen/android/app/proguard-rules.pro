# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# ChronoWeave Wear bridge plugin: Tauri resolves the class and its @InvokeArg classes by reflection.
-keep class dev.chronoweave.tracker.WearBridgePlugin { *; }
-keep class dev.chronoweave.tracker.HapticsPlugin { *; }
-keep class dev.chronoweave.tracker.TimerNotificationPlugin { *; }
-keep class dev.chronoweave.tracker.ChronoTimerNotificationService { *; }
-keep class dev.chronoweave.tracker.TimerNotificationActionReceiver { *; }
-keep class dev.chronoweave.tracker.*Args { *; }

# Keep Room / WorkManager generated implementations (required by notification & wear-bridge workers in R8 release builds).
-keep class * extends androidx.room.RoomDatabase { <init>(); }
-keep class androidx.work.impl.WorkDatabase_Impl { <init>(); }
-keep class * extends androidx.work.ListenableWorker { <init>(android.content.Context, androidx.work.WorkerParameters); }
-keep class * extends androidx.work.InputMerger { <init>(); }
-keep class androidx.work.OverwritingInputMerger { <init>(); }

# Keep Android WebView JavascriptInterface used to launch system browser for OAuth.
-keepclassmembers class dev.chronoweave.tracker.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}

// Plugins are applied WITHOUT versions so this module can be included verbatim into the
// Tauri-generated Android build (apps/desktop/src-tauri/gen/android), which puts AGP and the
// Kotlin Gradle plugin on the buildscript classpath. Versions for the standalone build live
// in ../settings.gradle.kts.
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.chronoweave.wearbridge"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

// Works on Kotlin 1.9 (Tauri's template) and 2.x alike.
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}

dependencies {
    // api: WearBridgeManager returns com.google.android.gms.tasks.Task to callers.
    api("com.google.android.gms:play-services-wearable:19.0.0")
    implementation("androidx.work:work-runtime:2.9.1")

    testImplementation("junit:junit:4.13.2")
    // Real org.json on the JVM test classpath (android.jar only ships stubs).
    testImplementation("org.json:json:20240303")
}

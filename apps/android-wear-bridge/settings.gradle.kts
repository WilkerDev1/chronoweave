// Standalone build for developing and unit-testing the bridge:
//   ./gradlew :wear-bridge:testDebugUnitTest
// The Tauri Android project includes only the ./wear-bridge module (see INTEGRATION.md).
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    plugins {
        id("com.android.library") version "8.11.1"
        id("org.jetbrains.kotlin.android") version "2.1.21"
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "chronoweave-android-wear-bridge"
include(":wear-bridge")

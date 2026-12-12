// AGP 9 compiles Kotlin itself ("built-in Kotlin"), so the separate
// org.jetbrains.kotlin.android plugin is no longer applied. AGP 9.5 would use
// Kotlin Gradle plugin 2.2.10 by default; pin a newer one that runs on the
// current JDKs (Android Studio bundles JDK 25).
buildscript {
    dependencies {
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
}

plugins {
    id("com.android.application") version "9.5.3" apply false
}

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "com.maigent.host"
    compileSdk = 34
    defaultConfig {
        applicationId = "com.maigent.host"
        minSdk = 26
        targetSdk = 34
        versionCode = 241
        versionName = "0.2.4.1"
        // Runtime components are downloaded on first launch (arm64).
        ndk { abiFilters += "arm64-v8a" }
    }
    buildTypes {
        release { isMinifyEnabled = false }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}
dependencies {}

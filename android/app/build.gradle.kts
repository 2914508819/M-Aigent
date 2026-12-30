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
        testInstrumentationRunner = "com.maigent.host.NodeLibrariesInstrumentation"
        versionCode = 368
        versionName = "3.6.8"
        // Runtime components are downloaded on first launch (arm64).
        ndk { abiFilters += "arm64-v8a" }
    }
    buildTypes {
        release { isMinifyEnabled = false }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}
// No ML Kit dependency (3.5.6): OCR ships as a downloadable
// component (mlkit-ocr-arm64.zip, see Components.kt) loaded via
// DexClassLoader + reflection in OcrEngine.kt, keeping the APK
// at its small-package size like Node/Magpie.

plugins {
    id("com.android.application")
    kotlin("android")
}

android {
    namespace = "com.benli.trialvault"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.benli.trialvault"
        minSdk = 23
        targetSdk = 34
        versionCode = 1
        versionName = "1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("com.paypal.android:paypal-web-payments:2.3.0")
    implementation("com.paypal.android:fraud-protection:2.3.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core-ktx:1.13.1")
}

import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

// AdMob units. Debug builds use Google's published TEST ids. Release builds use FabriC++'s
// own app and banner (already in this repo); an interstitial unit is added from outside the
// repo (-PfabricAdmobInterstitialId / FABRIC_ADMOB_INTERSTITIAL_ID) and is off without one.
val admobTestAppId = "ca-app-pub-3940256099942544~3347511713"
val admobTestBannerId = "ca-app-pub-3940256099942544/6300978111"
val admobTestInterstitialId = "ca-app-pub-3940256099942544/1033173712"
val admobReleaseAppId = "ca-app-pub-7308175971826620~8705746591"
val admobReleaseBannerId = "ca-app-pub-7308175971826620/9581724893"
val admobReleaseInterstitialId: String = ((project.findProperty("fabricAdmobInterstitialId") as String?)
    ?: System.getenv("FABRIC_ADMOB_INTERSTITIAL_ID") ?: "").trim()
require(admobReleaseInterstitialId.isEmpty() || Regex("^ca-app-pub-\\d{16}/\\d{10}$").matches(admobReleaseInterstitialId)) {
    "fabricAdmobInterstitialId must look like ca-app-pub-<16 digits>/<10 digits>"
}
require(!admobReleaseInterstitialId.startsWith("ca-app-pub-3940256099942544/")) {
    "fabricAdmobInterstitialId is Google's sample unit; release builds need FabriC++'s own unit"
}
val adsEnabled = (project.findProperty("fabricAds") as String?)?.lowercase() != "false"

android {
    namespace = "app.infinitumfabric.client"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.infinitumfabric.client"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        vectorDrawables { useSupportLibrary = true }
        // AdMob (Status and public channels only). -PfabricAds=false builds without ads.
        buildConfigField("boolean", "ADS_ENABLED", adsEnabled.toString())
        buildConfigField("String", "ADMOB_BANNER_ID", "\"$admobTestBannerId\"")
        buildConfigField("String", "ADMOB_INTERSTITIAL_ID", "\"$admobTestInterstitialId\"")
        manifestPlaceholders["admobAppId"] = admobTestAppId
        // Cumulus ID. Override with -PcidIssuer=https://<mirror> for a Russia-reachable issuer.
        val cidIssuer = (project.findProperty("cidIssuer") as String?) ?: "https://id.cumuluscloud.app"
        require(cidIssuer.startsWith("https://")) { "cidIssuer must be HTTPS" }
        buildConfigField("String", "CID_ISSUER", "\"$cidIssuer\"")
        buildConfigField("String", "CID_CLIENT", "\"fabric\"")
        buildConfigField("String", "CID_REDIRECT", "\"https://infinitumfabric.app/cid/return\"")
        // Infinitum revenue API (plans and Stripe billing). Override with -PrevenueUrl=https://<host>.
        val revenueUrl = (project.findProperty("revenueUrl") as String?) ?: "https://infinitum-revenue.infinitumcorp.workers.dev"
        require(revenueUrl.startsWith("https://")) { "revenueUrl must be HTTPS" }
        buildConfigField("String", "REVENUE_URL", "\"$revenueUrl\"")
        // Plans and billing are hidden on MIL/defense builds: -Pedition=mil.
        val edition = ((project.findProperty("edition") as String?) ?: "commercial").lowercase()
        buildConfigField("boolean", "BILLING_ENABLED", (!edition.startsWith("mil") && edition != "defense").toString())
    }

    // Release signing: keystore and password files stay outside the repo.
    // -PfabricKeystore=<path to .jks> -PfabricStorePassFile=<path to password file> (key password = store password).
    val releaseKeystore = (project.findProperty("fabricKeystore") as String?)?.let { file(it) }
    val releasePassFile = (project.findProperty("fabricStorePassFile") as String?)?.let { file(it) }
    if (releaseKeystore != null && releasePassFile != null && releaseKeystore.exists() && releasePassFile.exists()) {
        signingConfigs {
            create("release") {
                val pass = releasePassFile.readText().trim()
                storeFile = releaseKeystore
                storePassword = pass
                keyAlias = (project.findProperty("fabricKeyAlias") as String?) ?: "fabric"
                keyPassword = pass
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            isDebuggable = true
            // Installs next to the release app (app.infinitumfabric.client) even when it was signed with another key.
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            // Google's TEST units only: never real impressions from debug builds.
            buildConfigField("String", "ADMOB_BANNER_ID", "\"$admobTestBannerId\"")
            buildConfigField("String", "ADMOB_INTERSTITIAL_ID", "\"$admobTestInterstitialId\"")
            manifestPlaceholders["admobAppId"] = admobTestAppId
        }
        release {
            signingConfigs.findByName("release")?.let { signingConfig = it }
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            // FabriC++'s own AdMob app and banner. The interstitial is off until a FabriC++
            // interstitial unit is created and passed in (-PfabricAdmobInterstitialId=...).
            buildConfigField("String", "ADMOB_BANNER_ID", "\"$admobReleaseBannerId\"")
            buildConfigField("String", "ADMOB_INTERSTITIAL_ID", "\"$admobReleaseInterstitialId\"")
            manifestPlaceholders["admobAppId"] = admobReleaseAppId
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = true
    }

    // One universal debug APK, including arm64-v8a. No ABI splits.
    splits {
        abi { isEnable = false }
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2025.02.00")
    implementation(composeBom)
    androidTestImplementation(composeBom)

    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.2")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.2")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.2")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.google.android.gms:play-services-ads:24.7.0")
    implementation("com.google.android.ump:user-messaging-platform:3.2.0")
    // Amplitude analytics (official SDK). Page views/sessions only; see FabricApplication.
    implementation("com.amplitude:analytics-android:1.37.1")
    implementation("androidx.fragment:fragment-ktx:1.8.8")

    debugImplementation("androidx.compose.ui:ui-tooling")
    debugImplementation("androidx.compose.ui:ui-test-manifest")

    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.json:json:20250517")

    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.6.1")
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
}

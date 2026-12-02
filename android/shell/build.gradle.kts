import java.util.Properties

plugins {
    id("com.android.application")
}

// Google's published TEST units (they serve only test ads). A release build refuses them unless
// -PfabricAllowTestAds=true. Real units for this shell's package come from -PfabricAdmobAppId /
// -PfabricAdmobBannerId / -PfabricAdmobInterstitialId or FABRIC_ADMOB_APP_ID / FABRIC_ADMOB_BANNER_ID /
// FABRIC_ADMOB_INTERSTITIAL_ID. Other apps' units are not reused.
val admobTestAppId = "ca-app-pub-3940256099942544~3347511713"
val admobTestBannerId = "ca-app-pub-3940256099942544/6300978111" // fixed 320x50, as Ads.java asks for
val admobTestInterstitialId = "ca-app-pub-3940256099942544/1033173712"
fun fromEnv(property: String, env: String): String? =
    (findProperty(property) as String?)?.takeIf { it.isNotBlank() } ?: System.getenv(env)?.takeIf { it.isNotBlank() }
val admobAppId = fromEnv("fabricAdmobAppId", "FABRIC_ADMOB_APP_ID") ?: admobTestAppId
val admobBannerId = fromEnv("fabricAdmobBannerId", "FABRIC_ADMOB_BANNER_ID") ?: admobTestBannerId
val release = findProperty("fabricRelease") == "true"
val allowTestAds = findProperty("fabricAllowTestAds") == "true"
// The interstitial is optional: a release build without its own unit has none (no test ads in release).
val admobInterstitialId = fromEnv("fabricAdmobInterstitialId", "FABRIC_ADMOB_INTERSTITIAL_ID")
    ?: if (release && !allowTestAds) "" else admobTestInterstitialId
val relay = (findProperty("fabricRelay") as String?)?.takeIf { it.isNotBlank() }
    ?: if (release) "https://relay.infinitumfabric.app/" else "http://localhost:8788/"

val signing = Properties().apply {
    val ks = System.getenv("FABRIC_KEYSTORE")
    val passFile = System.getenv("FABRIC_KS_PASS_FILE")
    if (!ks.isNullOrBlank() && !passFile.isNullOrBlank()) {
        val pass = rootProject.file(passFile).takeIf { it.exists() }?.readText()?.trim()
        if (!pass.isNullOrBlank()) {
            setProperty("storeFile", ks)
            setProperty("storePassword", pass)
            setProperty("keyAlias", System.getenv("FABRIC_KEY_ALIAS") ?: "fabric")
            setProperty("keyPassword", pass)
        }
    }
}
val canSign = listOf("storeFile", "storePassword", "keyAlias", "keyPassword").all { !signing.getProperty(it).isNullOrBlank() }

android {
    namespace = "com.infinitum.fabric"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.infinitum.fabric"
        minSdk = 26
        targetSdk = 36
        versionCode = 25
        versionName = "0.22.0"
        buildConfigField("String", "ADMOB_BANNER_ID", "\"$admobBannerId\"")
        buildConfigField("String", "ADMOB_INTERSTITIAL_ID", "\"$admobInterstitialId\"")
        buildConfigField("boolean", "RELEASE", release.toString())
        buildConfigField("String", "DEFAULT_RELAY", "\"$relay\"")
        manifestPlaceholders["admobAppId"] = admobAppId
    }

    buildFeatures { buildConfig = true }

    signingConfigs {
        if (canSign) create("release") {
            storeFile = file(signing.getProperty("storeFile"))
            storePassword = signing.getProperty("storePassword")
            keyAlias = signing.getProperty("keyAlias")
            keyPassword = signing.getProperty("keyPassword")
        }
    }

    buildTypes {
        debug {
            isDebuggable = true
            // Installs next to the release app (com.infinitum.fabric) even when it was signed with another key.
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "${rootDir}/proguard-rules.pro")
            if (canSign) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets.getByName("main") {
        manifest.srcFile("${rootDir}/AndroidManifest.xml")
        java.setSrcDirs(listOf("${rootDir}/src"))
        res.setSrcDirs(listOf("${rootDir}/res"))
    }
    sourceSets.getByName("test") {
        java.setSrcDirs(listOf("${rootDir}/test"))
    }
}

tasks.matching { it.name == "assembleRelease" }.configureEach {
    doFirst {
        check(canSign) { "Release builds need an existing FABRIC_KEYSTORE and FABRIC_KS_PASS_FILE. This script does not create a key." }
        check(allowTestAds || (admobAppId != admobTestAppId && admobBannerId != admobTestBannerId && admobInterstitialId != admobTestInterstitialId)) {
            "Release builds need FabriC++ AdMob IDs: -PfabricAdmobAppId=... -PfabricAdmobBannerId=... (or FABRIC_ADMOB_APP_ID / FABRIC_ADMOB_BANNER_ID)"
        }
    }
}

dependencies {
    implementation("androidx.annotation:annotation:1.9.1")
    implementation("androidx.fragment:fragment:1.8.8")
    implementation("com.google.android.gms:play-services-ads:24.4.0")
    implementation("com.google.android.ump:user-messaging-platform:3.2.0")
    testImplementation("junit:junit:4.13.2")
}

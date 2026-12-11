import java.util.Properties

plugins {
    id("com.android.application")
}

// Google sample units. A release build refuses them unless -PfabricAllowTestAds=true.
// Real FabriC++ units, when Infinitum creates them, come from -PfabricAdmobAppId / -PfabricAdmobBannerId
// or FABRIC_ADMOB_APP_ID / FABRIC_ADMOB_BANNER_ID. Other apps' units are not reused.
val admobTestAppId = "ca-app-pub-3940256099942544~3347511713"
val admobTestBannerId = "ca-app-pub-3940256099942544/9214589741"
fun fromEnv(property: String, env: String): String? =
    (findProperty(property) as String?)?.takeIf { it.isNotBlank() } ?: System.getenv(env)?.takeIf { it.isNotBlank() }
val admobAppId = fromEnv("fabricAdmobAppId", "FABRIC_ADMOB_APP_ID") ?: admobTestAppId
val admobBannerId = fromEnv("fabricAdmobBannerId", "FABRIC_ADMOB_BANNER_ID") ?: admobTestBannerId
val release = findProperty("fabricRelease") == "true"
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
    compileSdk = 35

    defaultConfig {
        applicationId = "com.infinitum.fabric"
        minSdk = 26
        targetSdk = 35
        versionCode = 23
        versionName = "0.20.2"
        buildConfigField("String", "ADMOB_BANNER_ID", "\"$admobBannerId\"")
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
            // Installs beside a release build (com.infinitum.fabric) instead of failing as a downgrade
            // or overwriting its keys; -PfabricDebugSameId=true keeps the release id.
            if (findProperty("fabricDebugSameId") != "true") applicationIdSuffix = ".debug"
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
}

// The same checks for an App Bundle (bundleRelease, what Play takes) as for the APK: without them an
// AAB could carry Google's sample ad units, no release key, or the localhost relay of a non-release run.
tasks.matching { it.name == "assembleRelease" || it.name == "bundleRelease" }.configureEach {
    doFirst {
        check(release) { "Release builds need -PfabricRelease=true (FABRIC_RELEASE=1 bash android/build.sh sets it); without it BuildConfig.RELEASE is false" }
        check(canSign) { "Release builds need an existing FABRIC_KEYSTORE and FABRIC_KS_PASS_FILE. This script does not create a key." }
        check(findProperty("fabricAllowTestAds") == "true" || (admobAppId != admobTestAppId && admobBannerId != admobTestBannerId)) {
            "Release builds need FabriC++ AdMob IDs: -PfabricAdmobAppId=... -PfabricAdmobBannerId=... (or FABRIC_ADMOB_APP_ID / FABRIC_ADMOB_BANNER_ID)"
        }
    }
}

dependencies {
    implementation("androidx.annotation:annotation:1.9.1")
    implementation("androidx.fragment:fragment:1.8.8")
    implementation("com.google.android.gms:play-services-ads:24.4.0")
    implementation("com.google.android.ump:user-messaging-platform:3.2.0")
}

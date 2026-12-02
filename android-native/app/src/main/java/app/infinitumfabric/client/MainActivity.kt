package app.infinitumfabric.client

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.telephony.TelephonyManager
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.runtime.LaunchedEffect
import app.infinitumfabric.client.data.HrvstExits
import app.infinitumfabric.client.data.HrvstUsage
import app.infinitumfabric.client.data.PrefsSessionStore
import app.infinitumfabric.client.domain.GeoLists
import app.infinitumfabric.client.domain.GeoRoutingSettings
import app.infinitumfabric.client.domain.SharedPrefsStore
import app.infinitumfabric.client.ui.FabricApp
import app.infinitumfabric.client.ui.FabricTheme
import java.io.File

class MainActivity : ComponentActivity() {
    private val model: FabricViewModel by viewModels {
        val geoDir = File(filesDir, "geo")
        FabricViewModelFactory(
            store = PrefsSessionStore(applicationContext),
            geoSettings = GeoRoutingSettings(SharedPrefsStore(getSharedPreferences("fabric_settings", MODE_PRIVATE))),
            geoLoader = { GeoLists.loadDirectory(geoDir) },
            pastExits = { HrvstExits.pending(applicationContext, BuildConfig.VERSION_NAME) },
            installSource = { HrvstUsage.installSourceOf(installer()) },
            hrvstQueue = HrvstQueuePrefs(getSharedPreferences("hrvst_usage", MODE_PRIVATE)),
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        enableEdgeToEdge()
        if (savedInstanceState == null) {
            model.chooseCidIssuer(throttledNetwork = throttledCountry())
            handleReturn(intent)
        }
        setContent {
            FabricTheme {
                // Stripe Checkout and the billing portal open in a Custom Tab, never inside the app.
                val billingUrl = model.browserUrl
                LaunchedEffect(billingUrl) {
                    if (billingUrl != null) {
                        model.browserOpened()
                        openBilling(billingUrl)
                    }
                }
                FabricApp(model, openCumulusId = ::openCumulusId)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        model.onResume()
    }

    /** Opens a Stripe page from the revenue API in a Custom Tab (falls back to the default browser). */
    private fun openBilling(url: String) {
        val uri = Uri.parse(url)
        try {
            CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, uri)
        } catch (_: ActivityNotFoundException) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, uri))
            } catch (_: ActivityNotFoundException) {
                model.reportBrowserFailed()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleReturn(intent)
    }

    private fun handleReturn(intent: Intent?) {
        val data = intent?.data ?: return
        if (intent.action == Intent.ACTION_VIEW) {
            if (!model.handleBillingReturn(data.toString())) model.handleCidReturn(data.toString())
            // Do not process the same code twice after a configuration change.
            setIntent(Intent(this, MainActivity::class.java))
        }
    }

    /** True when the mobile network or the SIM is Russian or Belarusian (Cloudflare is throttled there). */
    /** The package that installed this app, or null (a sideload, or unknown). */
    private fun installer(): String? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            packageManager.getInstallSourceInfo(packageName).installingPackageName
        } else {
            @Suppress("DEPRECATION")
            packageManager.getInstallerPackageName(packageName)
        }
    }.getOrNull()

    private fun throttledCountry(): Boolean = try {
        val tm = getSystemService(TELEPHONY_SERVICE) as? TelephonyManager
        listOfNotNull(tm?.networkCountryIso, tm?.simCountryIso).any { it.equals("ru", true) || it.equals("by", true) }
    } catch (_: Exception) {
        false
    }

    /** Opens Cumulus ID in a Custom Tab (falls back to the default browser). */
    private fun openCumulusId(create: Boolean) {
        val uri = Uri.parse(model.beginCidSignIn(create))
        try {
            CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, uri)
        } catch (_: ActivityNotFoundException) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, uri))
            } catch (_: ActivityNotFoundException) {
                model.reportNoBrowser()
            }
        }
    }
}

/** The HRVST queue in this app's private preferences (excluded from backup with the rest of the app's data). */
private class HrvstQueuePrefs(private val prefs: android.content.SharedPreferences) : HrvstUsage.QueueStore {
    override fun load(): String? = prefs.getString("q", null)
    override fun save(value: String?) {
        prefs.edit().apply { if (value == null) remove("q") else putString("q", value) }.apply()
    }
}

package app.infinitumfabric.client

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.telephony.TelephonyManager
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import app.infinitumfabric.client.ads.Ads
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
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f)) {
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
                // Collapses to zero height when ads are off or a banner does not load.
                AndroidView(
                    modifier = Modifier.fillMaxWidth(),
                    factory = { ctx ->
                        FrameLayout(ctx).apply {
                            visibility = View.GONE
                            Ads.attach(this@MainActivity, this)
                        }
                    },
                )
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

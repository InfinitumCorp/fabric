package app.infinitumfabric.client.domain

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

/** Store-review rules (STORE-LAUNCH-RULES.md): links, and the Google/Apple names on the sign-in screen. */
object StoreRules {
    const val PRIVACY_POLICY_URL = "https://infinitumcorporation.ai/privacy-policy"
    const val ACCOUNT_DELETE_URL = "https://infinitumfabric.app/account/delete"

    /** Where Cumulus ID lists the social sign-in options it really has switched on. */
    fun providersUrl(issuer: String): String {
        val uri = URI(issuer)
        return "${uri.scheme}://${uri.authority}/api/auth/providers"
    }

    /** "google" and "apple" from the issuer's answer (a list of strings or of {id, label}); nothing else. */
    fun parseProviders(body: String): List<String> {
        val names = mutableListOf<String>()
        runCatching {
            val root = body.trim()
            val list = if (root.startsWith("{")) JSONObject(root).optJSONArray("providers") else JSONArray(root)
            for (i in 0 until (list?.length() ?: 0)) {
                val item = list!!.get(i)
                names += when (item) {
                    is String -> item
                    is JSONObject -> item.optString("id", item.optString("name", ""))
                    else -> ""
                }
            }
        }
        return names.map { it.lowercase() }.filter { it == "google" || it == "apple" }.distinct()
    }

    /** "Use your Cumulus ID, Google or Apple account", from what is offered. */
    fun signInHint(providers: List<String>): String {
        val names = listOf("Cumulus ID") + providers.map { if (it == "google") "Google" else "Apple" }
        val head = names.dropLast(1)
        val last = names.last()
        return "Use your ${if (head.isEmpty()) last else head.joinToString(", ") + " or " + last} account"
    }
}

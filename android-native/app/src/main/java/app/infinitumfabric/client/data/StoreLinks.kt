package app.infinitumfabric.client.data

/**
 * Public pages the store listing and the app point at. Both are https and live on the product host,
 * so Google Play's account-deletion URL and the in-app links are the same pages.
 */
object StoreLinks {
    const val PRIVACY_POLICY = "https://infinitumcorporation.ai/privacy-policy"
    const val DELETE_ACCOUNT = "https://infinitumfabric.app/account/delete"

    fun isHttps(url: String): Boolean = url.startsWith("https://")
}

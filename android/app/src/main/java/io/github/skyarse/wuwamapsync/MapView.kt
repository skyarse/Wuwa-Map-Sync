package io.github.skyarse.wuwamapsync

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.SystemClock
import android.view.MotionEvent
import android.webkit.*
import androidx.compose.runtime.*
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.serialization.json.JsonPrimitive
import java.io.ByteArrayInputStream

private val blockers = setOf("doubleclick.net", "googlesyndication.com", "googletagmanager.com",
    "google-analytics.com", "googleadservices.com", "ezoic.net", "ezojs.com", "adnxs.com")

internal fun blocked(host: String) = blockers.any { host == it || host.endsWith(".$it") }
internal fun idle(now: Long, last: Long, touching: Boolean) = !touching && now - last >= 8000

@SuppressLint("SetJavaScriptEnabled")
class MapView(context: Context, private val model: MapModel) : WebView(context) {
    private val map = model.profile
    private val host = Uri.parse(map.mapUrl).host!!
    private val origin = "https://$host"
    private val install = context.assets.open("map.js").bufferedReader().use { it.readText() } +
        "(${JsonPrimitive(map.storageKey)},${JsonPrimitive(origin)})"
    @Volatile var filter = true
    var error by mutableIntStateOf(0)
    private var lastTouch = -8000L
    private var touching = false
    private var applying = false
    private var started = false

    private fun trusted(uri: Uri) = uri.scheme == "https" && uri.host == host &&
        uri.port in listOf(-1, 443) && uri.userInfo == null
    private fun onMap(url: String?): Boolean {
        val uri = Uri.parse(url ?: return false)
        return trusted(uri) && (uri.path == "/map" || uri.path.orEmpty().startsWith("/map/"))
    }

    init {
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            safeBrowsingEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                if (filter && blocked(uri.host.orEmpty())) return true
                if (onMap(uri.toString())) return false
                if (request.isForMainFrame && request.hasGesture() && uri.scheme == "https") {
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, uri)) }.getOrElse { error = R.string.page_error }
                }
                return request.isForMainFrame || uri.scheme != "https"
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if ((filter && blocked(request.url.host.orEmpty())) ||
                    (request.isForMainFrame && !onMap(request.url.toString()))) {
                    return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
                }
                return null
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                model.resetPage()
                error = 0
                applying = false
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, failure: WebResourceError) {
                if (request.isForMainFrame) error = R.string.page_error
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (request.isForMainFrame) error = R.string.page_error
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (error == 0 && onMap(url) && onMap(view.url)) view.evaluateJavascript(install, null)
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(this, "MapChannel", setOf(origin)) { view, msg, source, main, _ ->
                if (main && trusted(source) && onMap(view.url) && msg.type == WebMessageCompat.TYPE_STRING) {
                    msg.data?.let { model.observe(it) }
                }
            }
        } else error = R.string.webview_error
    }

    fun start() {
        if (!started && error == 0) {
            started = true
            loadUrl(map.mapUrl)
        }
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        lastTouch = SystemClock.elapsedRealtime()
        touching = event.actionMasked != MotionEvent.ACTION_UP && event.actionMasked != MotionEvent.ACTION_CANCEL
        return super.dispatchTouchEvent(event)
    }

    fun capture(onCaptured: () -> Unit) {
        if (!onMap(url) || applying || touching) {
            model.notice = R.string.page_error
            return
        }
        evaluateJavascript("window.companionRead ? window.companionRead() : false") { value ->
            if (value == null || value == "false" || !onMap(url)) model.notice = R.string.page_error
            else model.observe(value, onCaptured)
        }
    }

    fun applyProgress(force: Boolean) {
        val repair = model.repairRaw
        if (repair == null && !model.observed) return
        if (applying || !onMap(url) || touching) {
            if (repair != null) model.repairFailed()
            return
        }
        if (!force && !idle(SystemClock.elapsedRealtime(), lastTouch, touching)) return
        val ids = model.journal?.progress?.found ?: return
        val expected = JsonPrimitive(repair ?: model.raw)
        val next = JsonPrimitive(ids.json().toString())
        applying = true
        evaluateJavascript("window.companionApply && window.companionApply($expected,$next)") { result ->
            applying = false
            if (result == "true" && onMap(url)) reload()
            else if (repair != null) model.repairFailed()
            else if (result != "false") error = R.string.page_error
        }
    }
}

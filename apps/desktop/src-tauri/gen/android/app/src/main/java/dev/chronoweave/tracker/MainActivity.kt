package dev.chronoweave.tracker

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  /** Supabase sign-in return still waiting for the page (`chronoweave://auth/callback?…`). */
  private var pendingOAuthUrl: String? = null
  private var deliveryAttempts = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val content: View = findViewById(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)

    // Cold start from the deep link (the process died while the browser was open).
    // A relaunch from Recents replays the old intent: never hand that code over again.
    if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0) captureOAuthCallback(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    captureOAuthCallback(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    scheduleDelivery(0)
  }

  override fun onDestroy() {
    mainHandler.removeCallbacksAndMessages(null)
    webView = null
    super.onDestroy()
  }

  private fun captureOAuthCallback(intent: Intent?) {
    if (intent == null) return
    val uri: Uri = intent.data ?: return
    if (!uri.scheme.equals(OAUTH_SCHEME, ignoreCase = true) || !uri.host.equals(OAUTH_HOST, ignoreCase = true)) return
    val url = uri.toString()
    // Consumed: a recreated activity must not deliver the same one-time code twice.
    intent.data = null
    if (url.length > MAX_URL_LENGTH) return
    pendingOAuthUrl = url
    deliveryAttempts = 0
    scheduleDelivery(0)
  }

  private fun scheduleDelivery(delayMs: Long) {
    mainHandler.removeCallbacks(deliverRunnable)
    mainHandler.postDelayed(deliverRunnable, delayMs)
  }

  private val deliverRunnable = Runnable { deliverOAuthCallback() }

  /**
   * Hands the URL to the page once its listener is installed (`window.__cwOAuthReady`):
   * sets `window.__cwPendingOAuthUrl` and dispatches `cw-oauth-callback`. The URL is
   * embedded as a JSON string literal, never concatenated raw into the script.
   */
  private fun deliverOAuthCallback() {
    val url = pendingOAuthUrl ?: return
    val view = webView
    if (view == null) {
      retryLater()
      return
    }
    val literal = JSONObject.quote(url).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    val script =
      "(function(){if(!window.__cwOAuthReady)return 'wait';" +
        "var u=$literal;window.__cwPendingOAuthUrl=u;" +
        "window.dispatchEvent(new CustomEvent('cw-oauth-callback',{detail:u}));return 'ok';})()"
    view.evaluateJavascript(script) { result ->
      if (result == "\"ok\"") {
        if (pendingOAuthUrl == url) pendingOAuthUrl = null
      } else {
        retryLater()
      }
    }
  }

  private fun retryLater() {
    if (++deliveryAttempts > MAX_DELIVERY_ATTEMPTS) {
      pendingOAuthUrl = null
      return
    }
    scheduleDelivery(RETRY_DELAY_MS)
  }

  private companion object {
    const val OAUTH_SCHEME = "chronoweave"
    const val OAUTH_HOST = "auth"
    const val MAX_URL_LENGTH = 8192
    const val RETRY_DELAY_MS = 250L
    /** ~30 s for a cold start to load the page. */
    const val MAX_DELIVERY_ATTEMPTS = 120
  }
}

package expo.modules.spotifywebview

import android.annotation.SuppressLint
import android.media.MediaDrm
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Hidden 1x1 Android WebView host for Spotify's official Web Playback SDK with
 * Android Widevine EME DRM (`PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID`).
 *
 * Keeps standard WebView behavior: no User-Agent/client spoofing, no ad-manager
 * tampering, and no DRM circumvention. Requires a valid Spotify OAuth token with
 * `streaming` scope (Spotify Premium).
 */
class SpotifyWebViewModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var hostParent: ViewGroup? = null
  private var initialized = false
  private var latestToken: String = ""
  private var latestDeviceName: String = "ZYX Player"
  private val oauthHelper by lazy {
    SpotifyOAuthHelper(mainHandler) { url, error ->
      val payload = mutableMapOf<String, Any>()
      if (url != null) payload["url"] = url
      if (error != null) payload["error"] = error
      sendEvent("onSpotifyOAuthCallback", payload)
    }
  }

  override fun definition() = ModuleDefinition {
    Name("SpotifyWebViewPlayer")

    Events("onSpotifyReady", "onSpotifyNotReady", "onSpotifyState", "onSpotifyError", "onSpotifyOAuthCallback")

    AsyncFunction("isAvailable") {
      val widevine = runCatching {
        MediaDrm.isCryptoSchemeSupported(WIDEVINE_UUID)
      }.getOrDefault(false)
      mapOf(
        "supported" to true,
        "widevine" to widevine
      )
    }

    AsyncFunction("initialize") { token: String, deviceName: String ->
      val activity = appContext.currentActivity
        ?: throw CodedException("ERR_NO_ACTIVITY", "Current activity is unavailable", null)
      runOnMainSync {
        latestToken = token
        latestDeviceName = deviceName.ifBlank { "ZYX Player" }
        val view = ensureWebView(activity)
        if (initialized) {
          val quotedToken = JSONObject.quote(latestToken)
          view.evaluateJavascript("window.__zyxControl && window.__zyxControl.setToken($quotedToken);", null)
        } else {
          initialized = true
          view.loadDataWithBaseURL(
            "https://open.spotify.com/",
            buildPlayerHtml(latestToken, latestDeviceName),
            "text/html",
            "UTF-8",
            null
          )
        }
      }
      true
    }

    AsyncFunction("updateToken") { token: String ->
      latestToken = token
      val view = webView ?: return@AsyncFunction false
      runOnMainSync {
        val quotedToken = JSONObject.quote(token)
        view.evaluateJavascript("window.__zyxControl && window.__zyxControl.setToken($quotedToken);", null)
      }
      true
    }

    AsyncFunction("activate") {
      val view = webView ?: return@AsyncFunction false
      runOnMainSync {
        view.evaluateJavascript("window.__zyxControl && window.__zyxControl.activate();", null)
      }
      true
    }

    AsyncFunction("pause") {
      val view = webView ?: return@AsyncFunction false
      runOnMainSync {
        view.evaluateJavascript("window.__zyxControl && window.__zyxControl.pause();", null)
      }
      true
    }

    AsyncFunction("resume") {
      val view = webView ?: return@AsyncFunction false
      runOnMainSync {
        view.evaluateJavascript("window.__zyxControl && window.__zyxControl.resume();", null)
      }
      true
    }

    AsyncFunction("seek") { positionMs: Double ->
      val view = webView ?: return@AsyncFunction false
      val ms = positionMs.coerceAtLeast(0.0).toLong()
      runOnMainSync {
        view.evaluateJavascript("window.__zyxControl && window.__zyxControl.seek($ms);", null)
      }
      true
    }

    AsyncFunction("setVolume") { volume: Double ->
      val view = webView ?: return@AsyncFunction false
      val clamped = volume.coerceIn(0.0, 1.0)
      runOnMainSync {
        view.evaluateJavascript("window.__zyxControl && window.__zyxControl.setVolume($clamped);", null)
      }
      true
    }

    AsyncFunction("pollState") {
      val view = webView ?: return@AsyncFunction false
      runOnMainSync {
        view.evaluateJavascript("window.__zyxControl && window.__zyxControl.pollState();", null)
      }
      true
    }

    AsyncFunction("startLoopbackOAuth") { host: String, port: Int, expectedPath: String, appRedirectUri: String ->
      oauthHelper.startLoopback(host, port, expectedPath, appRedirectUri)
      true
    }

    AsyncFunction("stopLoopbackOAuth") {
      oauthHelper.stopLoopback()
      true
    }

    AsyncFunction("openOAuthModal") { authUrl: String, redirectUri: String, appRedirectUri: String ->
      val activity = appContext.currentActivity
        ?: throw CodedException("ERR_NO_ACTIVITY", "Current activity is unavailable", null)
      runOnMainSync {
        oauthHelper.openWebViewDialog(activity, authUrl, redirectUri, appRedirectUri)
      }
      true
    }

    AsyncFunction("closeOAuthModal") {
      runOnMainSync { oauthHelper.closeWebViewDialog(silent = true) }
      true
    }

    AsyncFunction("destroy") {
      runOnMainSync { destroyWebView() }
      true
    }

    OnDestroy {
      oauthHelper.stopLoopback()
      mainHandler.post {
        oauthHelper.closeWebViewDialog(silent = true)
        destroyWebView()
      }
    }
  }

  private fun runOnMainSync(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block()
      return
    }
    val latch = CountDownLatch(1)
    var err: Throwable? = null
    mainHandler.post {
      try {
        block()
      } catch (t: Throwable) {
        err = t
      } finally {
        latch.countDown()
      }
    }
    latch.await(5, TimeUnit.SECONDS)
    err?.let { throw it }
  }

  @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
  private fun ensureWebView(activity: android.app.Activity): WebView {
    webView?.let { existing ->
      attachToActivity(activity, existing)
      return existing
    }

    val created = WebView(activity.applicationContext).apply {
      settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        mediaPlaybackRequiresUserGesture = false
        cacheMode = WebSettings.LOAD_DEFAULT
      }
      val cookies = CookieManager.getInstance()
      cookies.setAcceptCookie(true)
      cookies.setAcceptThirdPartyCookies(this, true)

      setOnTouchListener { _, _ -> true }
      addJavascriptInterface(Bridge(), "ZyxSpotifyBridge")

      webChromeClient = object : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
          val origin = request.origin?.toString().orEmpty()
          val trustedOrigin = origin.startsWith("https://open.spotify.com") ||
            origin.startsWith("https://sdk.scdn.co")
          if (trustedOrigin && request.resources.contains(PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID)) {
            request.grant(arrayOf(PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID))
          } else {
            request.deny()
          }
        }
      }

      webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
          val host = request.url?.host?.lowercase().orEmpty()
          val allowed = host == "open.spotify.com" ||
            host == "sdk.scdn.co" ||
            host == "accounts.spotify.com" ||
            host.endsWith(".scdn.co") ||
            host.endsWith(".spotify.com")
          return !allowed
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
          if (webView === view) {
            destroyWebView()
            sendEvent(
              "onSpotifyError",
              mapOf(
                "code" to "renderer_gone",
                "message" to "Android WebView renderer process terminated (crashed=${detail.didCrash()})"
              )
            )
          } else {
            runCatching { view.destroy() }
          }
          return true
        }
      }
    }

    webView = created
    attachToActivity(activity, created)
    return created
  }

  private fun attachToActivity(activity: android.app.Activity, view: WebView) {
    val root = activity.window?.decorView as? ViewGroup ?: return
    if (view.parent === root) return
    (view.parent as? ViewGroup)?.removeView(view)
    hostParent = root
    // 1x1 invisible view attached to the window so Chromium keeps media and EME active
    root.addView(view, ViewGroup.LayoutParams(1, 1))
    view.visibility = View.INVISIBLE
    view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    view.isFocusable = false
    view.isFocusableInTouchMode = false
  }

  private fun destroyWebView() {
    initialized = false
    val current = webView ?: return
    webView = null
    runCatching {
      current.evaluateJavascript("window.__zyxControl && window.__zyxControl.destroy();", null)
    }
    (current.parent as? ViewGroup)?.removeView(current)
    hostParent = null
    runCatching {
      current.stopLoading()
      current.removeJavascriptInterface("ZyxSpotifyBridge")
      current.destroy()
    }
  }

  private inner class Bridge {
    @JavascriptInterface
    fun postMessage(raw: String) {
      val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return
      mainHandler.post {
        when (obj.optString("type")) {
          "ready" -> sendEvent("onSpotifyReady", mapOf("deviceId" to obj.optString("deviceId")))
          "not_ready" -> sendEvent("onSpotifyNotReady", mapOf("deviceId" to obj.optString("deviceId")))
          "error" -> sendEvent(
            "onSpotifyError",
            mapOf(
              "code" to obj.optString("code"),
              "message" to obj.optString("message")
            )
          )
          "state" -> sendEvent(
            "onSpotifyState",
            mapOf(
              "paused" to obj.optBoolean("paused", true),
              "loading" to obj.optBoolean("loading", false),
              "positionMs" to obj.optDouble("positionMs", 0.0),
              "durationMs" to obj.optDouble("durationMs", 0.0),
              "trackUri" to obj.optString("trackUri"),
              "trackName" to obj.optString("trackName"),
              "artistName" to obj.optString("artistName"),
              "trackEnded" to obj.optBoolean("trackEnded", false)
            )
          )
        }
      }
    }
  }

  private fun buildPlayerHtml(token: String, deviceName: String): String {
    val quotedToken = JSONObject.quote(token)
    val quotedName = JSONObject.quote(deviceName)
    return """
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body>
<script>
  window.__zyxToken = $quotedToken;
  window.__zyxDeviceName = $quotedName;
  window.__zyxVolume = 1.0;
  window.__zyxPlayer = null;
  window.__zyxTicker = null;
  window.__zyxLastUri = '';
  window.__zyxLastPos = 0;

  function post(payload) {
    try {
      if (window.ZyxSpotifyBridge && typeof window.ZyxSpotifyBridge.postMessage === 'function') {
        window.ZyxSpotifyBridge.postMessage(JSON.stringify(payload));
      }
    } catch (_) {}
  }

  function emitState(s) {
    if (!s) return;
    var track = s.track_window && s.track_window.current_track ? s.track_window.current_track : null;
    var prev = s.track_window && s.track_window.previous_tracks ? s.track_window.previous_tracks : [];
    var uri = track && track.uri ? track.uri : '';
    var artists = track && track.artists ? track.artists.map(function(a) { return a.name; }).join(', ') : '';
    var ended = !!(s.paused && s.position === 0 && window.__zyxLastPos > 2000 && prev.length > 0);
    window.__zyxLastUri = uri;
    window.__zyxLastPos = s.position || 0;
    post({
      type: 'state',
      paused: !!s.paused,
      loading: !!s.loading,
      positionMs: s.position || 0,
      durationMs: s.duration || (track && track.duration_ms) || 0,
      trackUri: uri,
      trackName: track && track.name ? track.name : '',
      artistName: artists,
      trackEnded: ended
    });
  }

  function stopTicker() {
    if (window.__zyxTicker) {
      clearInterval(window.__zyxTicker);
      window.__zyxTicker = null;
    }
  }

  function startTicker() {
    stopTicker();
    window.__zyxTicker = setInterval(function() {
      if (!window.__zyxPlayer) return;
      window.__zyxPlayer.getCurrentState().then(function(s) {
        if (s) emitState(s);
      }).catch(function() {});
    }, 500);
  }

  window.onSpotifyWebPlaybackSDKReady = function() {
    var player = new Spotify.Player({
      name: window.__zyxDeviceName,
      getOAuthToken: function(cb) { cb(window.__zyxToken || ''); },
      volume: window.__zyxVolume
    });
    window.__zyxPlayer = player;

    player.addListener('ready', function(e) {
      post({ type: 'ready', deviceId: e.device_id || '' });
    });
    player.addListener('not_ready', function(e) {
      stopTicker();
      post({ type: 'not_ready', deviceId: e.device_id || '' });
    });
    player.addListener('initialization_error', function(e) {
      post({ type: 'error', code: 'initialization_error', message: (e && e.message) || 'Web Playback SDK init failed' });
    });
    player.addListener('authentication_error', function(e) {
      post({ type: 'error', code: 'authentication_error', message: (e && e.message) || 'Spotify authentication error' });
    });
    player.addListener('account_error', function(e) {
      post({ type: 'error', code: 'account_error', message: (e && e.message) || 'Spotify Premium required for Web Playback SDK' });
    });
    player.addListener('playback_error', function(e) {
      post({ type: 'error', code: 'playback_error', message: (e && e.message) || 'Spotify playback error' });
    });
    player.addListener('autoplay_failed', function() {
      post({ type: 'error', code: 'autoplay_failed', message: 'Playback blocked by autoplay policy' });
    });
    player.addListener('player_state_changed', function(s) {
      if (!s) return;
      if (s.paused) stopTicker();
      else startTicker();
      emitState(s);
    });

    player.connect().then(function(ok) {
      if (!ok) {
        post({ type: 'error', code: 'connect_failed', message: 'Spotify Player failed to connect' });
      }
    });
  };

  window.__zyxControl = {
    setToken: function(t) { window.__zyxToken = t || ''; },
    activate: function() {
      if (window.__zyxPlayer && typeof window.__zyxPlayer.activateElement === 'function') {
        window.__zyxPlayer.activateElement().catch(function() {});
      }
    },
    pause: function() {
      if (window.__zyxPlayer) window.__zyxPlayer.pause().catch(function() {});
    },
    resume: function() {
      if (window.__zyxPlayer) {
        if (typeof window.__zyxPlayer.activateElement === 'function') {
          window.__zyxPlayer.activateElement().catch(function() {});
        }
        window.__zyxPlayer.resume().catch(function() {});
      }
    },
    seek: function(ms) {
      if (window.__zyxPlayer) window.__zyxPlayer.seek(ms).catch(function() {});
    },
    setVolume: function(v) {
      window.__zyxVolume = Math.max(0, Math.min(1, v));
      if (window.__zyxPlayer) window.__zyxPlayer.setVolume(window.__zyxVolume).catch(function() {});
    },
    pollState: function() {
      if (window.__zyxPlayer) {
        window.__zyxPlayer.getCurrentState().then(function(s) { if (s) emitState(s); }).catch(function() {});
      }
    },
    destroy: function() {
      stopTicker();
      if (window.__zyxPlayer) {
        try { window.__zyxPlayer.disconnect(); } catch (_) {}
        window.__zyxPlayer = null;
      }
    }
  };
</script>
<script src="https://sdk.scdn.co/spotify-player.js"></script>
</body>
</html>
""".trimIndent()
  }

  companion object {
    private val WIDEVINE_UUID: UUID = UUID.fromString("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")
  }
}

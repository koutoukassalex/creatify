package expo.modules.spotifywebview

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.graphics.Color
import android.graphics.Typeface
import android.os.Handler
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

internal class SpotifyOAuthHelper(
  private val mainHandler: Handler,
  private val emitCallback: (url: String?, error: String?) -> Unit,
) {
  @Volatile private var loopbackSocket: ServerSocket? = null
  @Volatile private var loopbackThread: Thread? = null
  private val loopbackStopped = AtomicBoolean(true)

  private var authDialog: Dialog? = null
  private var authWebView: WebView? = null

  fun startLoopback(host: String, port: Int, expectedPath: String, appRedirectUri: String) {
    stopLoopback()
    val bindHost = if (host == "::1" || host == "[::1]") "::1" else "127.0.0.1"
    val displayHost = if (bindHost == "::1") "[::1]" else "127.0.0.1"
    val normPath = expectedPath.trim().ifEmpty { "/" }.let { if (it.startsWith("/")) it else "/$it" }

    val server = ServerSocket(port, 4, InetAddress.getByName(bindHost)).apply {
      reuseAddress = true
      soTimeout = 180_000
    }
    loopbackSocket = server
    loopbackStopped.set(false)

    val worker = Thread({
      try {
        while (!loopbackStopped.get() && !server.isClosed) {
          val client = try {
            server.accept()
          } catch (_: SocketTimeoutException) {
            break
          } catch (_: Throwable) {
            break
          }
          client.use { sock ->
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
            val requestLine = reader.readLine().orEmpty()
            while (true) {
              val line = reader.readLine() ?: break
              if (line.isEmpty()) break
            }
            val parts = requestLine.split(' ')
            val target = if (parts.size >= 2) parts[1] else "/"
            val pathOnly = target.substringBefore('?')

            if (pathOnly == "/favicon.ico") {
              val out = sock.getOutputStream()
              out.write("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
              out.flush()
              return@use
            }

            val pathMatches = normPath == "/" || pathOnly == normPath || pathOnly == normPath.trimEnd('/')
            if (!pathMatches && !target.contains("code=") && !target.contains("error=")) {
              val out = sock.getOutputStream()
              out.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
              out.flush()
              return@use
            }

            val fullUrl = "http://$displayHost:$port$target"
            val qIdx = target.indexOf('?')
            val query = if (qIdx >= 0) target.substring(qIdx + 1) else ""
            val bounceUrl = if (appRedirectUri.isNotBlank() && query.isNotBlank()) {
              val sep = if (appRedirectUri.contains("?")) "&" else "?"
              "$appRedirectUri$sep$query"
            } else {
              ""
            }

            val out = sock.getOutputStream()
            if (bounceUrl.isNotBlank()) {
              val resp = "HTTP/1.1 302 Found\r\nLocation: $bounceUrl\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
              out.write(resp.toByteArray(StandardCharsets.UTF_8))
            } else {
              val html = "<!doctype html><html><body style='font-family:sans-serif;background:#111;color:#fff;padding:32px;text-align:center'><h3>Spotify linked</h3><p>You can return to ZYX now.</p></body></html>"
              val bytes = html.toByteArray(StandardCharsets.UTF_8)
              val headers = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
              out.write(headers.toByteArray(StandardCharsets.UTF_8))
              out.write(bytes)
            }
            out.flush()

            loopbackStopped.set(true)
            mainHandler.post { emitCallback(fullUrl, null) }
            runCatching { server.close() }
          }
        }
      } finally {
        runCatching { server.close() }
      }
    }, "ZyxSpotifyLoopback")
    worker.isDaemon = true
    loopbackThread = worker
    worker.start()
  }

  fun stopLoopback() {
    loopbackStopped.set(true)
    val s = loopbackSocket
    loopbackSocket = null
    runCatching { s?.close() }
    val t = loopbackThread
    loopbackThread = null
    if (t != null && t !== Thread.currentThread()) {
      runCatching { t.interrupt() }
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  fun openWebViewDialog(
    activity: Activity,
    authUrl: String,
    redirectUri: String,
    appRedirectUri: String,
  ) {
    closeWebViewDialog(silent = true)

    val settled = AtomicBoolean(false)
    val complete: (String?, String?) -> Unit = { url, err ->
      if (settled.compareAndSet(false, true)) {
        mainHandler.post {
          emitCallback(url, err)
          closeWebViewDialog(silent = true)
        }
      }
    }

    val dp: (Int) -> Int = { v ->
      TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), activity.resources.displayMetrics).toInt()
    }

    val root = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(Color.parseColor("#121212"))
      layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    }

    val header = LinearLayout(activity).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setBackgroundColor(Color.parseColor("#181818"))
      setPadding(dp(12), dp(10), dp(12), dp(10))
    }

    val closeBtn = TextView(activity).apply {
      text = "\u2715"
      setTextColor(Color.WHITE)
      textSize = 18f
      setPadding(dp(10), dp(6), dp(14), dp(6))
      setOnClickListener { complete(null, "cancelled") }
    }

    val titleView = TextView(activity).apply {
      text = "accounts.spotify.com"
      setTextColor(Color.parseColor("#E5E5E5"))
      textSize = 14f
      typeface = Typeface.DEFAULT_BOLD
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
    }

    header.addView(closeBtn)
    header.addView(titleView)

    val progress = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
      isIndeterminate = true
      visibility = android.view.View.VISIBLE
      layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3))
    }

    val wv = WebView(activity).apply {
      layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
      settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        cacheMode = WebSettings.LOAD_DEFAULT
      }
      val cm = CookieManager.getInstance()
      cm.setAcceptCookie(true)
      cm.setAcceptThirdPartyCookies(this, true)

      webChromeClient = object : WebChromeClient() {
        override fun onProgressChanged(view: WebView?, newProgress: Int) {
          progress.visibility = if (newProgress in 1..99) android.view.View.VISIBLE else android.view.View.GONE
        }
      }

      webViewClient = object : WebViewClient() {
        private fun checkIntercept(url: String): Boolean {
          if (matchesRedirect(url, redirectUri) || (appRedirectUri.isNotBlank() && matchesRedirect(url, appRedirectUri))) {
            complete(url, null)
            return true
          }
          return false
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
          val url = request.url?.toString().orEmpty()
          return checkIntercept(url)
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
          val current = url.orEmpty()
          if (checkIntercept(current)) {
            view.stopLoading()
            return
          }
          val host = requestHost(current)
          if (host.isNotBlank()) titleView.text = host
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
          if (request.isForMainFrame) {
            val failing = request.url?.toString().orEmpty()
            if (checkIntercept(failing)) return
          }
        }
      }
    }

    root.addView(header)
    root.addView(progress)
    root.addView(wv)

    val dialog = Dialog(activity, android.R.style.Theme_DeviceDefault_NoActionBar).apply {
      setContentView(root)
      @Suppress("DEPRECATION")
      window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
      setOnKeyListener { _, keyCode, event ->
        if (keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
          if (wv.canGoBack()) {
            wv.goBack()
            true
          } else {
            complete(null, "cancelled")
            true
          }
        } else {
          false
        }
      }
      setOnDismissListener {
        authWebView = null
        authDialog = null
        runCatching {
          wv.stopLoading()
          wv.destroy()
        }
        if (settled.compareAndSet(false, true)) {
          emitCallback(null, "cancelled")
        }
      }
    }

    authWebView = wv
    authDialog = dialog
    dialog.show()
    wv.loadUrl(authUrl)
  }

  fun closeWebViewDialog(silent: Boolean = false) {
    val d = authDialog
    val w = authWebView
    authDialog = null
    authWebView = null
    if (d != null) {
      if (silent) runCatching { d.setOnDismissListener(null) }
      runCatching { if (d.isShowing) d.dismiss() }
    }
    if (w != null) {
      runCatching {
        w.stopLoading()
        (w.parent as? ViewGroup)?.removeView(w)
        w.destroy()
      }
    }
  }

  private fun matchesRedirect(candidate: String, target: String): Boolean {
    if (target.isBlank() || candidate.isBlank()) return false
    if (!candidate.startsWith(target)) return false
    if (candidate.length == target.length) return true
    val next = candidate[target.length]
    return next == '?' || next == '#' || (target.endsWith("/") || next == '/')
  }

  private fun requestHost(url: String): String =
    runCatching { android.net.Uri.parse(url).host.orEmpty() }.getOrDefault("")
}

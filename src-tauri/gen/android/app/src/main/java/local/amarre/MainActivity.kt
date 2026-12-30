package local.amarre

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.system.Os
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  /** Used by src/touch.ts. The web view only ever shows the pages built into the app. */
  private inner class Bridge {
    private var asked = false

    /** `text`: what is open, for the notification; empty when nothing is. `busy`: a transfer is running. */
    @JavascriptInterface
    fun keepAlive(text: String, busy: Boolean) = runOnUiThread {
      // Refused, the sessions are kept all the same: only the notification is missing.
      if (text.isNotEmpty() && !asked && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
      ) {
        asked = true
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) { }
      }
      SessionService.update(this@MainActivity, text, busy)
    }

    @JavascriptInterface
    fun clipboard(): String =
      getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(this@MainActivity)?.toString() ?: ""

    @JavascriptInterface
    fun copy(text: String) = getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Amarre", text))

    /** The page of the latest version, in the browser: Android only installs an app that the user opened. */
    @JavascriptInterface
    fun openRelease() = runOnUiThread {
      try {
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/ArthurAugis/Amarre/releases/latest")))
      } catch (_: ActivityNotFoundException) {
        // No browser on this phone.
      }
    }

    @JavascriptInterface
    fun leave() = runOnUiThread { moveTaskToBack(true) }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.addJavascriptInterface(Bridge(), "AmarreAndroid")
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // Android sets neither to a folder the app may write to. The Rust side keeps its files under HOME
    // (.config/amarre, .ssh/known_hosts), as on Linux. Set before any of its threads starts.
    Os.setenv("HOME", filesDir.path, true)
    Os.setenv("TMPDIR", cacheDir.path, true)
    // Limitation: the system bars stay dark whatever the theme chosen in Settings.
    enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
    super.onCreate(savedInstanceState)
    // Android draws apps under the system bars and the keyboard: the page keeps clear of them.
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.parseColor("#141729"))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val covered = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(covered.left, covered.top, covered.right, covered.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }
}

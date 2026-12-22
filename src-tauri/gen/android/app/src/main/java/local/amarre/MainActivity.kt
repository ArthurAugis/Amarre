package local.amarre

import android.content.ClipboardManager
import android.graphics.Color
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
    @JavascriptInterface
    fun clipboard(): String =
      getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(this@MainActivity)?.toString() ?: ""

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

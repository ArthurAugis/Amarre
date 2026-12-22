package local.amarre

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * Does nothing by itself: while it runs, with its notification, Android does not kill the app in the background,
 * and the sessions, tunnels and transfers of the Rust side go on. MainActivity starts and stops it.
 */
class SessionService : Service() {
  private lateinit var awake: PowerManager.WakeLock

  override fun onCreate() {
    super.onCreate()
    awake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "amarre:transfer")
    awake.setReferenceCounted(false)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL, getString(R.string.sessions_channel), NotificationManager.IMPORTANCE_LOW)
      channel.setShowBadge(false)
      getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // A tap brings back the app as it was left.
    val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
    val notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_notification)
      .setContentTitle(getString(R.string.app_name))
      .setContentText(intent?.getStringExtra(TEXT))
      .setContentIntent(open)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
    ServiceCompat.startForeground(this, 1, notification, type)
    // The processor sleeps with the screen: an idle session does not mind, a transfer would stop.
    if (intent?.getBooleanExtra(BUSY, false) == true) awake.acquire() else awake.release()
    // Killed all the same: the sessions are gone, a notification alone would lie.
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    awake.release()
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  companion object {
    private const val CHANNEL = "sessions"
    private const val TEXT = "text"
    private const val BUSY = "busy"

    /** `text`: what is open, empty when nothing is. `busy`: a transfer is running. */
    fun update(context: Context, text: String, busy: Boolean) {
      val intent = Intent(context, SessionService::class.java)
      if (text.isEmpty()) {
        context.stopService(intent)
        return
      }
      try {
        context.startService(intent.putExtra(TEXT, text).putExtra(BUSY, busy))
      } catch (error: IllegalStateException) {
        // Android refuses a start from the background (a session reconnecting there): the next change tries again.
        Logger.warn("Session service not started: $error")
      }
    }
  }
}

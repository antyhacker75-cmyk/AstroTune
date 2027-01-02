package com.music.astrotune.data.listentogether

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.music.astrotune.MainActivity
import com.music.astrotune.R
import org.json.JSONArray
import org.json.JSONObject
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

private const val CHANNEL_ID = "party_chat"
private const val KEY_REPLY = "party_chat_reply"
private const val ACTION_REPLY = "com.music.astrotune.action.PARTY_CHAT_REPLY"

class PartyChatMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        getSharedPreferences("party_chat_push", Context.MODE_PRIVATE)
            .edit().putString("fcm_token", token).apply()
        PartyChatPush.registerIfInParty(token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        val type = data["type"]
        val code = data["partyCode"].orEmpty()
        if (type == "party_activity") {
            val title = data["title"].orEmpty().ifBlank { "AstroTune · $code" }
            val body = data["body"].orEmpty().ifBlank { "A party activity occurred." }
            if (code.isNotBlank()) PartyChatPush.showActivity(this, code, title, body)
            return
        }
        if (type != "party_chat") return
        val sender = data["sender"].orEmpty().ifBlank { "Party member" }
        val text = data["text"].orEmpty().ifBlank { "Sent a message" }
        if (code.isBlank()) return
        PartyChatPush.show(this, code, sender, text)
    }
}

object PartyChatPush {
    fun refreshRegistration(context: Context) {
        com.google.firebase.messaging.FirebaseMessaging.getInstance().token
            .addOnSuccessListener { token ->
                context.applicationContext.getSharedPreferences("party_chat_push", Context.MODE_PRIVATE)
                    .edit().putString("fcm_token", token).apply()
                registerIfInParty(token)
            }
    }

    fun registerIfInParty(token: String) {
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            runCatching { ListenTogether.registerPushToken(token) }
        }
    }

    internal fun showActivity(context: Context, code: String, title: String, text: String) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(
                NotificationChannel("party_activity", "Party activity", NotificationManager.IMPORTANCE_HIGH)
            )
        }
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("party_code", code)
        }
        val openPending = PendingIntent.getActivity(
            context, (code + title + text).hashCode(), openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(context, "party_activity")
            .setSmallIcon(R.drawable.ic_notification_logo)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setCategory(NotificationCompat.CATEGORY_EVENT)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openPending)
            .build()
        manager.notify((code + title + text + System.currentTimeMillis()).hashCode(), notification)
    }

    internal fun show(context: Context, code: String, sender: String, text: String) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Party chat", NotificationManager.IMPORTANCE_HIGH)
            )
        }
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("party_code", code)
        }
        val openPending = PendingIntent.getActivity(
            context, code.hashCode(), openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val replyIntent = Intent(context, PartyChatReplyReceiver::class.java).apply {
            action = ACTION_REPLY
            putExtra("party_code", code)
        }
        val replyPending = PendingIntent.getBroadcast(
            context, code.hashCode(), replyIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        )
        val remoteInput = RemoteInput.Builder(KEY_REPLY).setLabel("Reply to party…").build()
        val replyAction = NotificationCompat.Action.Builder(
            android.R.drawable.ic_menu_send, "Reply", replyPending
        ).addRemoteInput(remoteInput).setAllowGeneratedReplies(true).build()
        // Keep the latest five messages for this party so updating the same
        // notification does not erase the earlier chat lines.
        val historyKey = "history_$code"
        val history = synchronized(this) {
            val prefs = context.getSharedPreferences("party_chat_notifications", Context.MODE_PRIVATE)
            val stored = runCatching { JSONArray(prefs.getString(historyKey, "[]")) }.getOrDefault(JSONArray())
            stored.put(JSONObject().put("sender", sender).put("text", text))
            while (stored.length() > 5) stored.remove(0)
            prefs.edit().putString(historyKey, stored.toString()).apply()
            stored
        }
        val inboxStyle = NotificationCompat.InboxStyle()
            .setBigContentTitle("Party chat · $code")
            .setSummaryText("Recent messages")
        for (index in 0 until history.length()) {
            val item = history.optJSONObject(index) ?: continue
            val lineSender = item.optString("sender", "Party member")
            val lineText = item.optString("text", "")
            inboxStyle.addLine("$lineSender: $lineText")
        }
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification_logo)
            .setContentTitle("Party chat · $code")
            .setContentText("$sender: $text")
            .setStyle(inboxStyle)
            .setNumber(history.length())
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openPending)
            .addAction(replyAction)
            .build()
        manager.notify(code.hashCode(), notification)
    }
}

class PartyChatReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val reply = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(KEY_REPLY)
            ?.toString()?.trim().orEmpty()
        val code = intent.getStringExtra("party_code").orEmpty()
        if (reply.isBlank() || code.isBlank()) return
        val pending = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                ListenTogether.sendNotificationReply(code, reply)
            } finally {
                pending.finish()
            }
        }
    }
}

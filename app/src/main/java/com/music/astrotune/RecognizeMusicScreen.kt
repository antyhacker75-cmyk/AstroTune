package com.music.astrotune

import android.Manifest
import android.content.Intent
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import android.content.pm.PackageManager
import coil3.compose.AsyncImage
import androidx.compose.ui.layout.ContentScale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.DataOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

private data class RecognizedTrack(
    val title: String,
    val artist: String,
    val album: String?,
    val artworkUrl: String?,
    val songLink: String?,
)

private sealed interface RecognitionUiState {
    data object Ready : RecognitionUiState
    data object Listening : RecognitionUiState
    data object Processing : RecognitionUiState
    data object NotFound : RecognitionUiState
    data class Found(val track: RecognizedTrack) : RecognitionUiState
    data class Failed(val message: String) : RecognitionUiState
}

@Composable
fun RecognizeMusicScreen(contentPadding: PaddingValues) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var state by remember { mutableStateOf<RecognitionUiState>(RecognitionUiState.Ready) }
    var recorder by remember { mutableStateOf<MediaRecorder?>(null) }
    var captureFile by remember { mutableStateOf<File?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            recorder?.let { active ->
                runCatching { active.stop() }
                active.release()
            }
            captureFile?.delete()
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        state = if (granted) RecognitionUiState.Ready
        else RecognitionUiState.Failed("Microphone permission is needed to identify a song.")
    }

    fun startCapture() {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        val file = File(context.cacheDir, "astrotune-recognition-${System.currentTimeMillis()}.m4a")
        val activeRecorder = try {
            @Suppress("DEPRECATION")
            val created = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else MediaRecorder()
            created.setAudioSource(MediaRecorder.AudioSource.MIC)
            created.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            created.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            created.setAudioChannels(1)
            created.setAudioSamplingRate(44_100)
            created.setAudioEncodingBitRate(96_000)
            created.setOutputFile(file.absolutePath)
            created.prepare()
            created.start()
            created
        } catch (error: Exception) {
            file.delete()
            state = RecognitionUiState.Failed(error.message ?: "Could not start microphone recording.")
            return
        }
        recorder = activeRecorder
        captureFile = file
        state = RecognitionUiState.Listening

        scope.launch {
            delay(9_000)
            val currentRecorder = recorder
            val currentFile = captureFile
            recorder = null
            captureFile = null
            try {
                currentRecorder?.stop()
            } catch (_: Exception) {
                currentFile?.delete()
                currentRecorder?.release()
                state = RecognitionUiState.Failed("The audio sample was too short. Please try again.")
                return@launch
            }
            currentRecorder?.release()
            if (currentFile == null || !currentFile.exists() || currentFile.length() == 0L) {
                state = RecognitionUiState.Failed("No audio was captured. Please try again.")
                return@launch
            }
            state = RecognitionUiState.Processing
            try {
                val track = withContext(Dispatchers.IO) {
                    uploadRecognitionClip(currentFile)
                }
                state = if (track == null) RecognitionUiState.NotFound else RecognitionUiState.Found(track)
            } catch (error: Exception) {
                state = RecognitionUiState.Failed(error.message ?: "Music recognition failed.")
            } finally {
                currentFile.delete()
            }
        }
    }

    Column(
        modifier = Modifier.fillMaxSize().padding(contentPadding).padding(horizontal = 24.dp, vertical = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        when (val current = state) {
            RecognitionUiState.Ready -> {
                Icon(
                    imageVector = Icons.Rounded.Mic,
                    contentDescription = null,
                    modifier = Modifier.size(112.dp).clip(CircleShape).padding(22.dp),
                    tint = MaterialTheme.colorScheme.primary,
                )
                Spacer(Modifier.height(20.dp))
                Text("Recognize a song", style = MaterialTheme.typography.headlineSmall)
                Spacer(Modifier.height(8.dp))
                Text(
                    "Hold your phone near the music. AstroTune listens for a short sample and checks it against the music catalogue.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(24.dp))
                Button(onClick = ::startCapture) { Text("Start listening") }
            }
            RecognitionUiState.Listening -> {
                Icon(Icons.Rounded.Mic, contentDescription = null, modifier = Modifier.size(84.dp), tint = MaterialTheme.colorScheme.primary)
                Spacer(Modifier.height(18.dp))
                Text("Listening…", style = MaterialTheme.typography.headlineSmall)
                Text("Capturing a short sample from your microphone.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            RecognitionUiState.Processing -> {
                CircularProgressIndicator()
                Spacer(Modifier.height(18.dp))
                Text("Identifying music…", style = MaterialTheme.typography.titleLarge)
            }
            RecognitionUiState.NotFound -> {
                Text("No match found", style = MaterialTheme.typography.headlineSmall)
                Spacer(Modifier.height(8.dp))
                Text("Try again with the music playing more clearly.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.height(20.dp))
                Button(onClick = ::startCapture) { Text("Try again") }
            }
            is RecognitionUiState.Failed -> {
                Text("Couldn't recognize this song", style = MaterialTheme.typography.headlineSmall)
                Spacer(Modifier.height(8.dp))
                Text(current.message, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.height(20.dp))
                Button(onClick = ::startCapture) { Text("Try again") }
            }
            is RecognitionUiState.Found -> {
                current.track.artworkUrl?.let { artwork ->
                    AsyncImage(
                        model = artwork,
                        contentDescription = "Recognized song artwork",
                        modifier = Modifier.size(208.dp).clip(MaterialTheme.shapes.large),
                        contentScale = ContentScale.Crop,
                    )
                    Spacer(Modifier.height(18.dp))
                }
                Text(current.track.title, style = MaterialTheme.typography.headlineSmall)
                Spacer(Modifier.height(4.dp))
                Text(current.track.artist, style = MaterialTheme.typography.titleMedium)
                current.track.album?.let {
                    Spacer(Modifier.height(4.dp))
                    Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Spacer(Modifier.height(22.dp))
                Button(onClick = ::startCapture) { Text("Recognize another song") }
                current.track.songLink?.let { link ->
                    Spacer(Modifier.height(8.dp))
                    Button(onClick = {
                        runCatching {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)))
                        }
                    }) { Text("Open song") }
                }
            }
        }
    }
}

private fun uploadRecognitionClip(file: File): RecognizedTrack? {
    val base = BuildConfig.LISTEN_TOGETHER_SERVER.trimEnd('/')
    require(base.startsWith("https://") || base.startsWith("http://")) {
        "The AstroTune recognition server is not configured."
    }
    val boundary = "AstroTune-${UUID.randomUUID()}"
    val connection = (URL("$base/api/music/recognize").openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = 15_000
        readTimeout = 20_000
        doOutput = true
        useCaches = false
        setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
    }
    try {
        DataOutputStream(connection.outputStream).use { output ->
            output.writeBytes("--$boundary\r\n")
            output.writeBytes("Content-Disposition: form-data; name=\"audio\"; filename=\"sample.m4a\"\r\n")
            output.writeBytes("Content-Type: audio/mp4\r\n\r\n")
            file.inputStream().use { it.copyTo(output) }
            output.writeBytes("\r\n--$boundary--\r\n")
            output.flush()
        }
        val code = connection.responseCode
        val stream = if (code in 200..299) connection.inputStream else connection.errorStream
        val body = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        val json = JSONObject(body.ifBlank { "{}" })
        if (code !in 200..299) {
            throw IllegalStateException(json.optString("message").ifBlank { "Recognition server error ($code)." })
        }
        if (json.optString("status") == "not_found") return null
        val result = json.optJSONObject("result")
            ?: throw IllegalStateException(json.optString("message").ifBlank { "The recognition server returned no result." })
        val title = result.optString("title").takeUnless { it.isBlank() || it == "null" }
            ?: throw IllegalStateException("The recognition response did not include a song title.")
        val artist = result.optString("artist").takeUnless { it.isBlank() || it == "null" }
            ?: "Unknown artist"
        return RecognizedTrack(
            title = title,
            artist = artist,
            album = result.optString("album").takeUnless { it.isBlank() || it == "null" },
            artworkUrl = result.optString("artworkUrl").takeUnless { it.isBlank() || it == "null" },
            songLink = result.optString("songLink").takeUnless { it.isBlank() || it == "null" },
        )
    } finally {
        connection.disconnect()
    }
}

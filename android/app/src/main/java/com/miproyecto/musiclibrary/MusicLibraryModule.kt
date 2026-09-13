package com.miproyecto.musiclibrary

import android.content.ContentUris
import android.content.ContentValues
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.security.MessageDigest

/** Reads Android's MediaStore directly: files stay where the user put them. */
class MusicLibraryModule(
  private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
  override fun getName(): String = "MusicLibrary"

  @ReactMethod
  fun getDeviceTracks(promise: Promise) {
    try {
      val collection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
      } else {
        MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
      }
      val projection = arrayOf(
        MediaStore.Audio.Media._ID,
        MediaStore.Audio.Media.TITLE,
        MediaStore.Audio.Media.ARTIST,
        MediaStore.Audio.Media.ALBUM,
        MediaStore.Audio.Media.DURATION,
        MediaStore.Audio.Media.MIME_TYPE,
        MediaStore.Audio.Media.ALBUM_ID,
        MediaStore.Audio.Media.DATE_ADDED,
      )
      val selection = "${MediaStore.Audio.Media.IS_MUSIC} != 0 AND ${MediaStore.Audio.Media.DURATION} > ?"
      val selectionArgs = arrayOf("30000")
      val result = Arguments.createArray()

      reactContext.contentResolver.query(
        collection,
        projection,
        selection,
        selectionArgs,
        "${MediaStore.Audio.Media.TITLE} COLLATE NOCASE ASC",
      )?.use { cursor ->
        val idColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
        val titleColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.TITLE)
        val artistColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ARTIST)
        val albumColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ALBUM)
        val durationColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
        val mimeColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.MIME_TYPE)
        val albumIdColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ALBUM_ID)
        val addedColumn = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_ADDED)

        while (cursor.moveToNext()) {
          val mediaId = cursor.getLong(idColumn)
          val track = Arguments.createMap()
          track.putString("id", "media-$mediaId")
          track.putString("uri", ContentUris.withAppendedId(collection, mediaId).toString())
          track.putString("title", cursor.getString(titleColumn))
          track.putString("artist", cursor.getString(artistColumn))
          track.putString("album", cursor.getString(albumColumn))
          track.putDouble("duration", cursor.getLong(durationColumn).toDouble() / 1000.0)
          track.putString("mimeType", cursor.getString(mimeColumn))
          val albumId = cursor.getLong(albumIdColumn)
          track.putString("artworkUri", "content://media/external/audio/albumart/$albumId")
          track.putDouble("addedAt", cursor.getLong(addedColumn).toDouble() * 1000.0)
          result.pushMap(track)
        }
      }
      promise.resolve(result)
    } catch (exception: Exception) {
      promise.reject("MUSIC_LIBRARY_ERROR", "No se pudo leer la biblioteca de música.", exception)
    }
  }

  /** Copies a selected content:// or file:// audio URI into private app storage and hashes it. */
  @ReactMethod
  fun stageSongForSharing(uri: String, artworkUri: String?, promise: Promise) {
    try {
      val folder = File(reactContext.filesDir, "romance-outbox").apply { mkdirs() }
      val temporary = File.createTempFile("audio-", ".part", folder)
      val digest = MessageDigest.getInstance("SHA-256")
      var byteSize = 0L
      openInput(uri)?.use { input ->
        temporary.outputStream().use { output ->
          val buffer = ByteArray(32 * 1024)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            byteSize += read
            if (byteSize > 52_428_800L) throw IllegalArgumentException("El audio supera el límite de 50 MB.")
            digest.update(buffer, 0, read)
            output.write(buffer, 0, read)
          }
        }
      } ?: throw IllegalArgumentException("No se pudo leer la canción elegida.")
      val checksum = digest.digest().joinToString("") { "%02x".format(it) }
      val staged = File(folder, "$checksum.audio")
      if (staged.exists()) temporary.delete() else temporary.renameTo(staged)

      val result = Arguments.createMap()
      result.putString("filePath", staged.absolutePath)
      result.putString("checksum", checksum)
      result.putDouble("byteSize", byteSize.toDouble())
      val image = artworkUri?.let { stageArtwork(it, checksum, folder) }
      if (image != null) {
        result.putString("artworkPath", image.first)
        result.putString("artworkMimeType", image.second)
      }
      promise.resolve(result)
    } catch (exception: Exception) {
      promise.reject("MUSIC_SHARE_STAGE_ERROR", "No se pudo preparar la canción para compartir.", exception)
    }
  }

  /** Imports a downloaded file through MediaStore so the existing library scanner finds it. */
  @ReactMethod
  fun importDownloadedAudio(
    filePath: String,
    displayName: String,
    title: String,
    artist: String,
    album: String?,
    duration: Double,
    mimeType: String,
    promise: Promise,
  ) {
    try {
      val source = File(filePath)
      if (!source.exists()) throw IllegalArgumentException("La descarga ya no está disponible.")
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        importLegacy(source, displayName, title, artist, album, duration, mimeType, promise)
        return
      }
      val values = audioValues(displayName, title, artist, album, duration, mimeType).apply {
        put(MediaStore.Audio.Media.RELATIVE_PATH, "${Environment.DIRECTORY_MUSIC}/Nuestras Canciones")
        put(MediaStore.Audio.Media.IS_PENDING, 1)
      }
      val collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
      val outputUri = reactContext.contentResolver.insert(collection, values)
        ?: throw IllegalStateException("No se pudo crear el archivo de música.")
      try {
        FileInputStream(source).use { input ->
          reactContext.contentResolver.openOutputStream(outputUri)?.use { output -> input.copyTo(output) }
            ?: throw IllegalStateException("No se pudo escribir el audio.")
        }
        values.clear()
        values.put(MediaStore.Audio.Media.IS_PENDING, 0)
        reactContext.contentResolver.update(outputUri, values, null, null)
        resolveImportedSong(outputUri, title, artist, album, duration, mimeType, promise)
      } catch (error: Exception) {
        reactContext.contentResolver.delete(outputUri, null, null)
        throw error
      }
    } catch (exception: Exception) {
      promise.reject("MUSIC_IMPORT_ERROR", "No se pudo añadir la recomendación a tu música.", exception)
    }
  }

  private fun openInput(uri: String): InputStream? = when {
    uri.startsWith("content://") -> reactContext.contentResolver.openInputStream(Uri.parse(uri))
    uri.startsWith("asset:/") -> reactContext.assets.open(uri.removePrefix("asset:/"))
    else -> {
      val path = if (uri.startsWith("file://")) Uri.parse(uri).path else uri
      path?.let { FileInputStream(File(it)) }
    }
  }

  private fun stageArtwork(uri: String, checksum: String, folder: File): Pair<String, String>? {
    return try {
      val temporary = File.createTempFile("cover-", ".part", folder)
      var size = 0L
      openInput(uri)?.use { input ->
        temporary.outputStream().use { output ->
          val buffer = ByteArray(16 * 1024)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            size += read
            if (size > 5_242_880L) throw IllegalArgumentException("La portada supera el límite de 5 MB.")
            output.write(buffer, 0, read)
          }
        }
      } ?: return null
      val staged = File(folder, "$checksum.cover")
      if (staged.exists()) temporary.delete() else temporary.renameTo(staged)
      Pair(staged.absolutePath, reactContext.contentResolver.getType(Uri.parse(uri)) ?: "image/jpeg")
    } catch (_: Exception) {
      null // Album art is optional; sharing the music must still work without it.
    }
  }

  private fun audioValues(
    displayName: String,
    title: String,
    artist: String,
    album: String?,
    duration: Double,
    mimeType: String,
  ) = ContentValues().apply {
    put(MediaStore.Audio.Media.DISPLAY_NAME, displayName.replace(Regex("[\\\\/:*?\\\"<>|]"), "_"))
    put(MediaStore.Audio.Media.TITLE, title)
    put(MediaStore.Audio.Media.ARTIST, artist)
    if (!album.isNullOrBlank()) put(MediaStore.Audio.Media.ALBUM, album)
    put(MediaStore.Audio.Media.DURATION, (duration * 1000).toLong())
    put(MediaStore.Audio.Media.MIME_TYPE, mimeType)
    put(MediaStore.Audio.Media.IS_MUSIC, 1)
  }

  private fun resolveImportedSong(
    uri: Uri,
    title: String,
    artist: String,
    album: String?,
    duration: Double,
    mimeType: String,
    promise: Promise,
  ) {
    val result = Arguments.createMap()
    result.putString("id", "media-${ContentUris.parseId(uri)}")
    result.putString("uri", uri.toString())
    result.putString("title", title)
    result.putString("artist", artist)
    result.putString("album", album)
    result.putDouble("duration", duration)
    result.putString("mimeType", mimeType)
    result.putDouble("addedAt", System.currentTimeMillis().toDouble())
    promise.resolve(result)
  }

  @Suppress("DEPRECATION")
  private fun importLegacy(
    source: File,
    displayName: String,
    title: String,
    artist: String,
    album: String?,
    duration: Double,
    mimeType: String,
    promise: Promise,
  ) {
    val folder = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC), "Nuestras Canciones")
    folder.mkdirs()
    val output = File(folder, displayName.replace(Regex("[\\\\/:*?\\\"<>|]"), "_"))
    FileInputStream(source).use { input -> output.outputStream().use { input.copyTo(it) } }
    MediaScannerConnection.scanFile(reactContext, arrayOf(output.absolutePath), arrayOf(mimeType)) { path, scannedUri ->
      if (scannedUri == null) promise.reject("MUSIC_IMPORT_ERROR", "No se pudo indexar la canción descargada.")
      else resolveImportedSong(scannedUri, title, artist, album, duration, mimeType, promise)
    }
  }
}

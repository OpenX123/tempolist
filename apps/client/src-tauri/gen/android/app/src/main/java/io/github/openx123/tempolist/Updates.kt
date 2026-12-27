package io.github.openx123.tempolist

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.util.zip.ZipFile
import javax.net.ssl.HttpsURLConnection

private const val BASE = "https://todo.hk.artai.top/download/"
private const val ABI = "arm64-v8a"

internal data class ApkIdentity(val pkg: String, val code: Long, val version: String, val signers: Set<String>)

internal fun matchesUpdate(current: ApkIdentity, candidate: ApkIdentity, code: Long, version: String, abis: Set<String>) =
  candidate.pkg == current.pkg && candidate.code == code && code > current.code &&
    candidate.version == version && current.signers.isNotEmpty() && candidate.signers == current.signers &&
    abis == setOf(ABI)

private fun ByteArray.hex() = joinToString("") { "%02x".format(it.toInt() and 255) }

private fun fetch(file: String, limit: Long, read: (ByteArray, Int) -> Unit) {
  val connection = URL(BASE + file).openConnection() as HttpsURLConnection
  try {
    connection.apply {
      instanceFollowRedirects = false
      useCaches = false
      connectTimeout = 10000
      readTimeout = 30000
    }
    check(connection.responseCode == 200) { "无法获取更新，请稍后重试" }
    connection.inputStream.use { input ->
      val buf = ByteArray(32768)
      var total = 0L
      while (true) {
        val count = input.read(buf)
        if (count < 0) break
        total += count
        check(total <= limit) { "更新文件超过预期大小" }
        read(buf, count)
      }
    }
  } finally { connection.disconnect() }
}

internal class AndroidUpdate private constructor(val version: String, val code: Long, val bytes: Long, val sha: String) {
  companion object {
    fun latest(): AndroidUpdate? {
      val buffer = java.io.ByteArrayOutputStream()
      fetch("latest.json", 16384) { data, n -> buffer.write(data, 0, n) }
      val json = JSONObject(buffer.toString("UTF-8"))
      val code = json.getLong("versionCode")
      if (code <= BuildConfig.VERSION_CODE) return null
      val version = json.getString("versionName")
      val bytes = json.getLong("bytes")
      check(version.matches(Regex("[0-9]+[.][0-9]+[.][0-9]+")) && bytes in 1..134217728L &&
        json.getString("url") == BASE + "tempolist.apk" && ABI in Build.SUPPORTED_ABIS) { "更新不适用于当前设备" }
      return AndroidUpdate(version, code, bytes, json.getString("sha256"))
    }
  }

  @Suppress("DEPRECATION")
  fun prepare(context: Context): Intent {
    val apk = File(context.cacheDir, "tempolist-$code.apk")
    val temp = File.createTempFile("updating", ".apk", context.cacheDir)
    try {
      val digest = MessageDigest.getInstance("SHA-256")
      temp.outputStream().use { out ->
        fetch("tempolist.apk", bytes) { data, n -> digest.update(data, 0, n); out.write(data, 0, n) }
      }
      check(temp.length() == bytes && digest.digest().hex() == sha) { "文件不完整或版本已变化，请重试" }
      val pm = context.packageManager
      val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
      fun identity(info: android.content.pm.PackageInfo): ApkIdentity {
        val signers = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
        return ApkIdentity(info.packageName, if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong(),
          info.versionName.orEmpty(), signers.orEmpty().map { it.toCharsString() }.toSet())
      }
      val current = identity(pm.getPackageInfo(context.packageName, flags))
      val candidate = identity(checkNotNull(pm.getPackageArchiveInfo(temp.path, flags)) { "无法验证 APK" })
      val abis = ZipFile(temp).use { zip ->
        zip.entries().asSequence().map { it.name }.filter { it.startsWith("lib/") && it.endsWith(".so") }
          .map { it.split('/')[1] }.toSet()
      }
      check(matchesUpdate(current, candidate, code, version, abis)) { "安装包的应用、签名、版本或架构不匹配" }
      check(temp.renameTo(apk)) { "无法保存安装包" }
    } finally { temp.delete() }
    val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", apk)
    return Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
  }
}

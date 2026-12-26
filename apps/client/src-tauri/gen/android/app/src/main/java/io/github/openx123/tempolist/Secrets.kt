package io.github.openx123.tempolist

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val STORE = "AndroidKeyStore"
private const val ALIAS = "tempolist.secrets"
private const val IV = 12

/** 会话令牌。密钥留在系统密钥库，配置文件里只有密文。密钥库不可用时报错，不退回明文。 */
class Secrets(c: Context) {
  private val prefs = c.getSharedPreferences("secrets", Context.MODE_PRIVATE)

  fun get(name: String): String? {
    val saved = Base64.decode(prefs.getString(name, null) ?: return null, Base64.NO_WRAP)
    try {
      val key = key() ?: return forget(name)
      return String(cipher(Cipher.DECRYPT_MODE, key, name, GCMParameterSpec(128, saved, 0, IV)).doFinal(saved, IV, saved.size - IV))
    } catch (e: AEADBadTagException) { return forget(name) } catch (e: KeyPermanentlyInvalidatedException) { return forget(name) }
  }
  fun set(name: String, value: String?) {
    if (value == null) return prefs.edit(commit = true) { remove(name) }
    val cipher = cipher(Cipher.ENCRYPT_MODE, key() ?: createKey(), name)
    check(prefs.edit().putString(name, Base64.encodeToString(cipher.iv + cipher.doFinal(value.toByteArray()), Base64.NO_WRAP)).commit()) { "写入失败" }
  }

  /** 密钥已不在或已失效，密文再也解不开。当作没有，界面会要求重新登录。 */
  private fun forget(name: String): String? { set(name, null); return null }
  private fun key() = KeyStore.getInstance(STORE).apply { load(null) }.getKey(ALIAS, null) as SecretKey?
  private fun createKey() = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).apply {
    init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
  }.generateKey()
  private fun cipher(mode: Int, key: SecretKey, name: String, iv: GCMParameterSpec? = null) = Cipher.getInstance("AES/GCM/NoPadding").apply {
    if (iv == null) init(mode, key) else init(mode, key, iv)
    updateAAD(name.toByteArray()) // 密文不能挪到别的名字下使用
  }
}

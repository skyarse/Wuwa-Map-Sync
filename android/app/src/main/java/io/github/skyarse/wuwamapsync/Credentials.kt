package io.github.skyarse.wuwamapsync

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties.*
import kotlinx.serialization.json.*
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class Credentials(private val file: File) {
    private val alias = "MapCompanion.webhook"
    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return store.getKey(alias, null) as? SecretKey ?: KeyGenerator
            .getInstance(KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(alias, PURPOSE_ENCRYPT or PURPOSE_DECRYPT)
                    .setKeySize(256).setBlockModes(BLOCK_MODE_GCM)
                    .setEncryptionPaddings(ENCRYPTION_PADDING_NONE).build())
                generateKey()
            }
    }

    fun save(settings: ConnectionSettings?) {
        if (settings == null) {
            check(!file.exists() || file.delete())
            return
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val data = buildJsonObject {
            put("url", settings.url)
            put("header", settings.header)
            put("token", settings.token)
        }
        require(cipher.iv.size == 12)
        file.saveAtomically(cipher.iv + cipher.doFinal(data.toString().toByteArray()))
    }

    fun load(): ConnectionSettings? {
        if (!file.exists()) return null
        val bytes = file.readBytes()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        val data = Json.parseToJsonElement(cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()).jsonObject
        return ConnectionSettings(data.getValue("url").string(), data.getValue("token").string(),
            data.getValue("header").string())
    }
}

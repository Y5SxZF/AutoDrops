package com.autodrops.android.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.autodrops.android.domain.DropLogic
import com.autodrops.android.model.PersistedState
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class StateStore(context: Context) {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }
    private val stateFile = File(context.filesDir, "autodrops_state.json")
    private val lock = Any()

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
        if (existing != null) return existing.secretKey

        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
        return Base64.getEncoder().encodeToString(combined)
    }

    private fun decrypt(encoded: String): String {
        val combined = Base64.getDecoder().decode(encoded)
        require(combined.size > GCM_IV_LEN)
        val iv = combined.copyOfRange(0, GCM_IV_LEN)
        val ciphertext = combined.copyOfRange(GCM_IV_LEN, combined.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    fun load(): PersistedState = synchronized(lock) {
        if (!stateFile.exists()) return PersistedState()
        return try {
            val raw = stateFile.readText(Charsets.UTF_8)
            val decoded = json.decodeFromString<PersistedState>(raw)
            val auth = decoded.auth
            val decryptedAccess = if (auth.encrypted && !auth.accessToken.isNullOrBlank()) {
                runCatching { decrypt(auth.accessToken) }.getOrNull()
            } else {
                auth.accessToken
            }
            val decryptedRefresh = if (auth.encrypted && !auth.refreshToken.isNullOrBlank()) {
                runCatching { decrypt(auth.refreshToken) }.getOrNull()
            } else {
                auth.refreshToken
            }
            decoded.copy(
                auth = auth.copy(
                    accessToken = decryptedAccess,
                    refreshToken = decryptedRefresh,
                    encrypted = false,
                ),
                settings = DropLogic.sanitizeSettings(decoded.settings),
                claimHistory = decoded.claimHistory.take(300),
            )
        } catch (_: Exception) {
            PersistedState()
        }
    }

    fun save(state: PersistedState) = synchronized(lock) {
        val encryptedState = runCatching {
            val encAccess = state.auth.accessToken?.takeIf { it.isNotBlank() }?.let { encrypt(it) }
            val encRefresh = state.auth.refreshToken?.takeIf { it.isNotBlank() }?.let { encrypt(it) }
            state.copy(
                auth = state.auth.copy(
                    accessToken = encAccess,
                    refreshToken = encRefresh,
                    encrypted = (encAccess != null || encRefresh != null),
                ),
                settings = DropLogic.sanitizeSettings(state.settings),
                claimHistory = state.claimHistory.take(300),
            )
        }.getOrElse {
            state.copy(
                auth = state.auth.copy(encrypted = false),
                settings = DropLogic.sanitizeSettings(state.settings),
                claimHistory = state.claimHistory.take(300),
            )
        }

        val tmp = File(stateFile.parentFile, "${stateFile.name}.tmp")
        try {
            val bytes = json.encodeToString(encryptedState).toByteArray(Charsets.UTF_8)
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            tmp.setReadable(false, false)
            tmp.setReadable(true, true)
            tmp.setWritable(false, false)
            tmp.setWritable(true, true)
            if (!tmp.renameTo(stateFile)) {
                tmp.copyTo(stateFile, overwrite = true)
                tmp.delete()
            }
            stateFile.setReadable(false, false)
            stateFile.setReadable(true, true)
        } catch (_: Exception) {
            tmp.delete()
        }
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "autodrops_oauth_aes_key"
        private const val GCM_IV_LEN = 12
    }
}

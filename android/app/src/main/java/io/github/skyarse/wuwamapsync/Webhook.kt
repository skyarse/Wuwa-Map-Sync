package io.github.skyarse.wuwamapsync

import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.InputStream
import java.util.concurrent.TimeUnit

const val MAX_BYTES = 16 * 1024 * 1024

fun InputStream.boundedText(): String {
    val result = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
        val n = read(buffer)
        if (n < 0) break
        require(result.size() + n <= MAX_BYTES)
        result.write(buffer, 0, n)
    }
    return result.toByteArray().decodeToString(throwOnInvalidSequence = true)
}

class ConnectionSettings(val url: String, val token: String, val header: String = "X-Sync-Token") {
    val endpoint = url.toHttpUrl().newBuilder().fragment(null).build()
    init {
        require(url.startsWith("https://", true) && endpoint.isHttps &&
            endpoint.username.isEmpty() && endpoint.password.isEmpty() &&
            !url.substringAfter("://").substringBefore('/').contains('@'))
        require(header.matches(Regex("[a-zA-Z0-9-]{1,64}")))
        require(header.lowercase() !in setOf("host", "content-length", "transfer-encoding", "cookie", "connection"))
        require(token.isNotBlank() && token.length <= 512 && token.all { it.code in 32..126 })
    }
}

class HttpFailure(val status: Int) : Exception()

class Webhook(
    private val config: ConnectionSettings,
    private val profile: MapProfile = wuwa,
    private val client: OkHttpClient = defaultClient
) {
    companion object {
        private val defaultClient = OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .callTimeout(30, TimeUnit.SECONDS).build()
    }

    private fun execute(request: Request.Builder): String {
        val call = client.newCall(request.header("Accept", "application/json")
            .header("Cache-Control", "no-store").header(config.header, config.token).build())
        return call.execute().use {
            if (!it.isSuccessful) throw HttpFailure(it.code)
            it.body.byteStream().boundedText()
        }
    }

    fun pull(): List<Snapshot> {
        val url = config.endpoint.newBuilder().setQueryParameter("game", profile.id).build()
        val response = Json.parseToJsonElement(execute(Request.Builder().url(url)))
        val list = if (response is JsonArray) response else response.jsonObject.getValue("snapshots").jsonArray
        require(list.size <= 1000)
        return list.map(Snapshot::read)
    }

    fun push(snapshot: Snapshot) {
        val body = buildJsonObject {
            put("game", profile.id)
            put("device", snapshot.device)
            put("payload", snapshot.payload())
        }.toString().toByteArray()
        require(body.size <= MAX_BYTES)
        execute(Request.Builder().url(config.endpoint).post(body.toRequestBody("application/json".toMediaType())))
    }
}

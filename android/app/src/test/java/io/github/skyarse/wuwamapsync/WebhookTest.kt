package io.github.skyarse.wuwamapsync

import kotlinx.serialization.json.*
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Test

class WebhookTest {
    @Test fun strictConfig() {
        for (url in listOf("http://localhost", "https://u:p@localhost", "https://localhost")) {
            assertThrows(Exception::class.java) {
                ConnectionSettings(url, if (url == "https://localhost") "" else "test")
            }
        }
        assertThrows(Exception::class.java) { ConnectionSettings("https://localhost", "secret", "bad header") }
    }

    @Test fun syncWithTls() {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val client = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
            .followRedirects(false).build()
        MockWebServer().use { server ->
            server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory())
            server.start()
            val config = ConnectionSettings(server.url("/hook?game=old").toString(), "test", "X-Map")
            val hook = Webhook(config, client = client)
            val snapshot = Progress().replace(setOf("r::1")).snapshot
            val data = snapshot.payload()
            server.enqueue(MockResponse.Builder().body("""{"snapshots":[$data]}""").build())
            assertEquals(listOf(snapshot), hook.pull())
            val request = server.takeRequest()
            assertEquals("GET", request.method)
            assertEquals("wuwa", request.url.queryParameter("game"))
            assertEquals("test", request.headers["X-Map"])
            server.enqueue(MockResponse.Builder().code(204).build())
            hook.push(snapshot)
            val post = server.takeRequest()
            assertEquals("POST", post.method)
            assertEquals(buildJsonObject {
                put("game", "wuwa")
                put("device", snapshot.device)
                put("payload", data)
            }, Json.parseToJsonElement(post.body!!.utf8()))
            for (code in listOf(401, 403, 404, 500, 302)) {
                server.enqueue(MockResponse.Builder().code(code).build())
                assertEquals(code, assertThrows(HttpFailure::class.java) { hook.pull() }.status)
            }
            for (bad in listOf("{", "[$data,{}]", "{}", "[1]", "[]".padEnd(MAX_BYTES + 1))) {
                server.enqueue(MockResponse.Builder().body(bad).build())
                assertThrows(Exception::class.java) { hook.pull() }
            }
            server.enqueue(MockResponse.Builder().body("[$data]").build())
            assertEquals(snapshot, hook.pull().single())
        }
    }
}

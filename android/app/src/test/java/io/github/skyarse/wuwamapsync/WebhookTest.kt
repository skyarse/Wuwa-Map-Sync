package io.github.skyarse.wuwamapsync

import kotlinx.serialization.json.*
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.ResponseBody.Companion.toResponseBody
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
            assertEquals(listOf(snapshot), hook.pull().toList())
            val request = server.takeRequest()
            assertEquals("GET", request.method)
            assertEquals("wuwa", request.url.queryParameter("game"))
            assertEquals("", request.url.queryParameter("after"))
            assertEquals("test", request.headers["X-Map"])
            server.enqueue(MockResponse.Builder().body("""{"ok":true}""").build())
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
                assertEquals(code, assertThrows(HttpFailure::class.java) { hook.pull().forEach { } }.status)
            }
            for (bad in listOf("{", "[$data,{}]", "{}", "[1]", "[]".padEnd(MAX_BYTES + 1))) {
                server.enqueue(MockResponse.Builder().body(bad).build())
                assertThrows(Exception::class.java) { hook.pull().forEach { } }
            }
            server.enqueue(MockResponse.Builder().body("[$data]").build())
            assertEquals(snapshot, hook.pull().single())
            for (reply in listOf("""{"ok":false}""", """{"ok":"true"}""", "{}", "<html>Login</html>", "")) {
                val builder = MockResponse.Builder()
                if (reply.isEmpty()) builder.code(204) else builder.body(reply)
                server.enqueue(builder.build())
                assertThrows(UnconfirmedWrite::class.java) { hook.push(snapshot) }
            }
        }
    }

    @Test fun pagedPullValidatesEveryPageAndLimitsEachResponseIndependently() {
        val a = Snapshot("a", mapOf("r::1" to Mark(true, 1, "a")))
        val b = Snapshot("b", mapOf("r::2" to Mark(true, 1, "b")))
        val cursors = mutableListOf<String?>()
        val pages = ArrayDeque<String>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            cursors.add(chain.request().url.queryParameter("after"))
            okhttp3.Response.Builder().request(chain.request()).protocol(okhttp3.Protocol.HTTP_1_1)
                .code(200).message("OK").body(pages.removeFirst().toResponseBody()).build()
        }.build()
        val hook = Webhook(ConnectionSettings("https://example.invalid", "test"), client = client)
        val first = """{"snapshots":[${a.payload()}],"next":"a"}"""
        val second = """{"snapshots":[${b.payload()}]}"""
        pages.add(first.padEnd(MAX_BYTES / 2 + 1))
        pages.add(second.padEnd(MAX_BYTES / 2 + 1))
        assertEquals(listOf(a, b), hook.pull().toList())
        assertEquals(listOf("", "a"), cursors)
        for (invalid in listOf(first, "{}", """{"snapshots":[],"next":"z"}""", """{"snapshots":[${b.payload()}],"next":"z"}""")) {
            pages.add(first)
            pages.add(invalid)
            assertThrows(IllegalArgumentException::class.java) { hook.pull().forEach { } }
            assertTrue(pages.isEmpty())
        }
    }
}

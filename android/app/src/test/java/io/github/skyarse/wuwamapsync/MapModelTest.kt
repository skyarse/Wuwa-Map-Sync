package io.github.skyarse.wuwamapsync

import android.net.Uri
import android.os.Looper
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MapModelTest {
    private val app = RuntimeEnvironment.getApplication()
    private val file = app.noBackupFilesDir.resolve("wuwa.json")
    private val x = setOf("map::x")
    private val initial = Progress(Snapshot("local", emptyMap())).observe(x)
    private val deletion = Snapshot("other", mapOf("map::x" to Mark(false, 10, "other")))
    private val server = ConnectionSettings("https://new.example.invalid", "test")
    private var saved: ConnectionSettings? = null

    private fun await(condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!condition()) {
            check(System.nanoTime() < deadline) { "Timed out waiting for the model" }
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(5)
        }
    }

    private fun start(progress: Progress = initial, reply: (Request) -> Pair<Int, String>): MapModel {
        Journal(progress).save(file)
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val (code, body) = reply(chain.request())
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(code).message("Mock").body(body.toResponseBody()).build()
        }.build()
        val model = MapModel(app, { saved }, { saved = it }) { Webhook(it, client = client) }
        await { !model.busy }
        return model
    }

    @Test fun failedFirstWriteKeepsThePreviousConnectionAndJournal() {
        val previous = ConnectionSettings("https://old.example.invalid", "previous")
        saved = previous
        var post = 500 to ""
        val model = start { request ->
            when {
                request.url.host == previous.endpoint.host -> 200 to """{"snapshots":[${initial.snapshot.payload()}]}"""
                request.method == "POST" -> post
                else -> 200 to """{"snapshots":[${deletion.payload()}]}"""
            }
        }
        for (error in listOf(R.string.server, R.string.unconfirmed)) {
            model.configure(server, false)
            await { !model.busy }
            assertEquals(error, model.connectionStatus)
            assertSame(previous, model.config)
            assertSame(previous, saved)
            assertEquals(Journal(initial), Journal.load(file))
            post = 200 to """{"ok":false}"""
        }
        post = 200 to """{"ok":true}"""
        model.configure(server, false)
        await { !model.busy }
        assertSame(server, model.config)
        assertSame(server, saved)
        assertEquals(R.string.ready, model.status)
        assertEquals(x, Journal.load(file).history.single().found)
        assertTrue(Journal.load(file).progress.found.isEmpty())
    }

    @Test fun rejectedSecondPageDoesNotChangeProgressOrActivateServer() {
        val model = start { request ->
            if (request.url.queryParameter("after") == "") {
                200 to """{"snapshots":[${deletion.payload()}],"next":"other"}"""
            } else 500 to ""
        }
        for (test in listOf(true, false)) {
            model.configure(server, test)
            await { !model.busy }
            assertEquals(R.string.server, model.connectionStatus)
            assertNull(model.config)
            assertNull(saved)
            assertEquals(Journal(initial), Journal.load(file))
        }
    }

    @Test fun testIsReadOnlyAndExistingSnapshotNeedsNoPost() {
        var calls = 0
        val model = start { request ->
            calls++
            check(request.method == "GET")
            200 to """{"snapshots":[${initial.snapshot.payload()}]}"""
        }
        model.configure(server, true)
        await { !model.busy }
        assertNull(saved)
        assertNull(model.config)
        assertEquals(1, calls)
        model.configure(server, false)
        await { !model.busy }
        assertEquals(2, calls)
        assertSame(server, model.config)
        assertSame(server, saved)
        assertEquals(Journal(initial), Journal.load(file))
    }

    @Test fun existingConnectionAlsoRejectsUnconfirmedUploads() {
        saved = server
        var ack = false
        val model = start { request ->
            if (request.method == "GET") 200 to "[]"
            else 200 to """{"ok":$ack}"""
        }
        assertEquals(R.string.unconfirmed, model.status)
        assertEquals(Journal(initial), Journal.load(file))
        ack = true
        model.sync()
        await { !model.busy }
        assertEquals(R.string.ready, model.status)
    }

    @Test fun explicitRepairWaitsForAValidPageBeforeSyncing() {
        saved = server
        var calls = 0
        val model = start { request ->
            calls++
            if (request.method == "POST") 200 to """{"ok":true}"""
            else 200 to """{"snapshots":[${initial.snapshot.payload()}]}"""
        }
        assertEquals(1, calls)
        model.observe(JsonPrimitive("bad").toString())
        await { model.invalidPage }
        assertNull(model.repairRaw)
        val backup = setOf("map::restored")
        model.selection = Selection(backup, true)
        model.applySelection(false)
        await { model.repairRaw != null }
        assertEquals("bad", model.repairRaw)
        assertEquals(backup, Journal.load(file).progress.found)
        model.sync()
        assertEquals(1, calls)
        model.resetPage()
        assertTrue(model.invalidPage)
        model.observe(JsonPrimitive(backup.json().toString()).toString())
        await { model.observed }
        assertFalse(model.invalidPage)
        assertNull(model.repairRaw)
        assertEquals(R.string.import_ok, model.notice)
        model.sync()
        await { !model.busy }
        assertEquals(3, calls)
        assertEquals(backup, Journal.load(file).progress.found)
    }

    @Test fun exportAwaitsCaptureAndKeepsHistoricalCopiesFrozen() {
        val model = start { error("Offline export must not contact a server") }
        val first = x + "map::tap"
        model.observe(JsonPrimitive(first.json().toString()).toString()) {
            model.export = ExportRequest()
        }
        await { model.export != null }
        assertEquals(first, Journal.load(file).progress.found)
        val latest = first + "map::other"
        model.observe(JsonPrimitive(latest.json().toString()).toString())
        val out = app.cacheDir.resolve("export.json")
        model.write(Uri.fromFile(out))
        await { model.notice != 0 }
        assertEquals(R.string.file_ok, model.notice)
        assertEquals(latest, parseProgress(out.readText()))
        model.notice = 0
        model.export = ExportRequest(x)
        model.write(Uri.fromFile(out))
        await { model.notice != 0 }
        assertEquals(x, parseProgress(out.readText()))
        model.observe(JsonPrimitive("broken").toString()) { model.export = ExportRequest() }
        await { model.invalidPage }
        assertNull(model.export)
    }

    @Test fun lastTapDuringConnectionIsSavedAndUploadedAgain() {
        val reading = CountDownLatch(1)
        val writing = CountDownLatch(1)
        val allowRead = CountDownLatch(1)
        val allowWrite = CountDownLatch(1)
        val posts = mutableListOf<Snapshot>()
        val model = start(Progress().observe(emptySet())) { request ->
            if (request.method == "GET") {
                reading.countDown()
                check(allowRead.await(10, TimeUnit.SECONDS))
                val pages = listOfNotNull(deletion, posts.lastOrNull()).map { it.payload() }
                200 to """{"snapshots":${JsonArray(pages)}}"""
            } else {
                val body = okio.Buffer()
                request.body!!.writeTo(body)
                posts.add(Snapshot.read(Json.parseToJsonElement(body.readUtf8()).jsonObject.getValue("payload")))
                writing.countDown()
                check(allowWrite.await(10, TimeUnit.SECONDS))
                200 to """{"ok":true}"""
            }
        }
        model.configure(server, false)
        await { reading.count == 0L }
        model.observe(JsonPrimitive(x.json().toString()).toString())
        await { model.observed }
        assertEquals(x, Journal.load(file).progress.found)
        allowRead.countDown()
        await { writing.count == 0L }
        model.observe(JsonPrimitive("[]").toString())
        await { model.observed }
        assertNull(saved)
        allowWrite.countDown()
        await { !model.busy }
        assertEquals(R.string.ready, model.status)
        assertEquals(listOf(true, false), posts.map { it.records.getValue("map::x").present })
        assertEquals(posts.last(), Journal.load(file).progress.snapshot)
        assertTrue(Journal.load(file).progress.found.isEmpty())
    }
}

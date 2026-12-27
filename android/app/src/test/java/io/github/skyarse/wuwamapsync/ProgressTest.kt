package io.github.skyarse.wuwamapsync

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files

class ProgressTest {
    private val a = Progress(Snapshot("a", emptyMap()))
    private val b = Progress(Snapshot("b", emptyMap()))
    private val x = setOf("region::1")
    private val y = setOf("region::2")

    @Test fun roundTripFirefoxFixture() {
        val raw = checkNotNull(javaClass.getResource("/firefox.json")).readText().trim()
        val remote = Snapshot.read(Json.parseToJsonElement(raw))
        assertEquals(raw, remote.payload().toString())
        val phone = a.merge(listOf(remote))
        assertEquals(setOf("huanglong::resonance-beacons:24"), phone.found)
        assertEquals(2L, phone.clock)
        val change = phone.replace(phone.found + "rinascita::a")
        assertTrue("rinascita::a" in change.merge(listOf(remote)).found)
        assertEquals(3L, change.clock)
    }

    @Test fun offlineAndConcurrentChanges() {
        val both = a.replace(x).merge(listOf(b.replace(y).snapshot))
        assertEquals(x + y, both.found)
        val deleted = both.replace(y)
        assertEquals(y, deleted.merge(listOf(both.snapshot)).found)
        val newer = deleted.replace(x + y)
        val deliveries = listOf(deleted.snapshot, newer.snapshot, both.snapshot, deleted.snapshot)
        repeat(30) { assertEquals(newer.snapshot.records, b.merge(deliveries.shuffled()).snapshot.records) }
    }

    @Test fun tieBreakAndStalePage() {
        val present = a.replace(x)
        val removed = Snapshot("b", mapOf(x.first() to Mark(false, 1, "b")))
        assertTrue(present.merge(listOf(removed)).found.isEmpty())
        assertTrue(b.replace(x).merge(listOf(removed)).found.isEmpty())
        val initial = a.observe(x)
        assertEquals(0L, initial.clock)
        val cloud = initial.merge(listOf(removed))
        assertTrue(cloud.observe(x + y).found == y)
        assertEquals(x, cloud.observe(null).observe(x).found)
        assertTrue(a.merge(listOf(removed)).observe(x).found.isEmpty())
        assertEquals(x, cloud.observe(emptySet()).observe(x).found)
    }

    @Test fun tapsSurviveBothNetworkWaits() {
        val start = a.observe(emptySet())
        val duringRead = start.observe(x)
        val cloud = Snapshot("b", mapOf(x.first() to Mark(false, 10, "b")))
        val sent = duringRead.merge(listOf(cloud), since = start)
        assertEquals(x, sent.found)
        assertEquals(11L, sent.clock)
        val duringWrite = duringRead.observe(emptySet())
        val latest = duringWrite.merge(listOf(sent.snapshot), since = duringRead)
        assertEquals(12L, latest.clock)
        assertTrue(latest.merge(listOf(sent.snapshot, cloud)).found.isEmpty())
        assertTrue(sent.merge(listOf(latest.snapshot)).found.isEmpty())
    }

    @Test fun missingKeyRetainsProgressAndFirstTapAfterRestart() {
        val file = Files.createTempFile("progress", ".json").toFile()
        try {
            val previous = a.replace(x + y).replace(y).observe(null)
            Journal(previous).save(file)
            val loaded = Journal.load(file).progress
            assertEquals(y, loaded.found)
            assertEquals(x + y, loaded.observe(x).found)
        } finally { file.delete() }
    }

    @Test fun importsAndWireValidation() {
        val list = x.json()
        assertEquals(x, parseProgress(list.toString()))
        assertEquals(x, parseProgress(exportProgress(x)))
        assertEquals(x, parseProgress(buildJsonObject { put(wuwa.storageKey, list.toString()) }.toString()))
        assertEquals(x, parseProgress("""[" region::1 ","region::1"]"""))
        for (invalid in listOf("{}", "[1]", """["x"]""", """["::${"x".repeat(511)}"]""")) {
            assertThrows(Exception::class.java) { parseProgress(invalid) }
        }
        assertThrows(Exception::class.java) { JsonArray(List(100001) { JsonPrimitive("x::1") }).markers() }
        val snap = a.replace(x).snapshot
        val expected = """{"app":"wuwa-map-progress","version":2,"device":"a","records":[["region::1",[true,1,"a"]]]}"""
        assertEquals(expected, snap.payload().toString())
        assertEquals(snap, Snapshot.read(Json.parseToJsonElement(expected)))
        for (value in listOf("""["true",1,"a"]""", """[true,"1","a"]""", """[true,0,"!"]""",
            """[true,281474976710656,"a"]""", """[true,-1,"a"]""", "[]")) {
            assertThrows(Exception::class.java) {
                Snapshot.read(Json.parseToJsonElement(expected.replace("""[true,1,"a"]""", value)))
            }
        }
        val duplicate = expected.replace("[[\"region", "[[\"region::1\",[true,1,\"a\"]],[\"region")
        assertThrows(Exception::class.java) { Snapshot.read(Json.parseToJsonElement(duplicate)) }
    }

    @Test fun restartRetainsPendingChangesAndHistory() {
        val dir = Files.createTempDirectory("map").toFile()
        try {
            val file = dir.resolve("state")
            var journal = Journal.load(file)
            journal = journal.update(journal.progress.observe(x), false)
            journal = journal.update(journal.progress.merge(listOf(b.replace(y).snapshot)), true)
            assertEquals(x, journal.history.single().found)
            repeat(13) { journal = journal.update(journal.progress.replace(setOf("r::$it")), true) }
            journal.save(file)
            dir.resolve("new-stale.tmp").writeText("{")
            assertEquals(journal, Journal.load(file))
            assertEquals(10, journal.history.size)
            assertEquals(setOf("r::11"), journal.history.first().found)
            file.writeText("bad")
            assertThrows(Exception::class.java) { Journal.load(file) }
            assertEquals("bad", file.readText())
        } finally { dir.deleteRecursively() }
    }
}

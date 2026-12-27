package io.github.skyarse.wuwamapsync

import kotlinx.serialization.json.*
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption.*

internal fun File.saveAtomically(bytes: ByteArray) {
    val tmp = File.createTempFile("new-", ".tmp", parentFile)
    try {
        FileOutputStream(tmp).use { it.write(bytes); it.fd.sync() }
        Files.move(tmp.toPath(), toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
    } finally {
        tmp.delete()
    }
}

data class Backup(val time: Long, val found: Set<String>)

data class Journal(val progress: Progress = Progress(), val history: List<Backup> = emptyList()) {
    fun update(next: Progress, backup: Boolean): Journal {
        if (next == progress) return this
        val save = backup && progress.snapshot != next.snapshot
        return Journal(next, if (save)
            (listOf(Backup(System.currentTimeMillis(), progress.found)) + history).take(10)
        else history)
    }

    fun save(file: File) {
        val json = buildJsonObject {
            put("snapshot", progress.snapshot.payload())
            put("clock", progress.clock)
            put("page", progress.page?.json() ?: JsonNull)
            putJsonArray("history") {
                for (b in history) addJsonObject {
                    put("time", b.time)
                    put("found", b.found.json())
                }
            }
        }
        file.saveAtomically(json.toString().toByteArray())
    }

    companion object {
        fun load(file: File): Journal {
            if (!file.exists()) return Journal().also { it.save(file) }
            val obj = Json.parseToJsonElement(file.readText()).jsonObject
            val snapshot = Snapshot.read(obj.getValue("snapshot"))
            val clock = obj.getValue("clock").number()
            require(clock in 0 until (1L shl 48) && snapshot.records.values.all { it.clock <= clock })
            val page = obj.getValue("page").takeUnless { it is JsonNull }?.markers()
            val history = obj.getValue("history").jsonArray.also { require(it.size <= 10) }.map {
                Backup(it.jsonObject.getValue("time").number(), it.jsonObject.getValue("found").markers())
            }
            return Journal(Progress(snapshot, clock, page), history)
        }
    }
}

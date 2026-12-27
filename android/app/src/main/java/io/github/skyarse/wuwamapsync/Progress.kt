package io.github.skyarse.wuwamapsync

import kotlinx.serialization.json.*
import java.time.Instant
import java.util.UUID

data class MapProfile(
    val id: String, val displayName: String, val mapUrl: String,
    val storageKey: String, val regions: Map<String, String>
)

val wuwa = MapProfile("wuwa", "Wuthering Waves", "https://www.wuwabuild.com/map", "wuwa-map-found", mapOf(
    "huanglong" to "Huanglong", "tethys-deep" to "Tethys' Deep", "rinascita" to "Rinascita",
    "riccioli-islands" to "Riccioli Islands", "vault-underground" to "Vault Underground",
    "beohr-waters" to "Beohr Waters", "avinoleum" to "Avinoleum", "septimont" to "Septimont",
    "fabricatorium-of-the-deep" to "Fabricatorium of the Deep", "sanguis-plateaus" to "Sanguis Plateaus",
    "lahai-roi" to "Lahai-Roi", "roya-frostlands" to "Roya Frostlands", "dimmr-plains" to "Dimmr Plains",
    "mengzhou" to "Mengzhou", "simulacrum-nexus" to "Simulacrum Nexus"
))

private const val APP = "wuwa-map-progress"
private const val MAX = 100_000
private const val LIMIT = 1L shl 48
private val actor = Regex("[a-zA-Z0-9-]{1,80}")

internal fun JsonElement.string(): String = jsonPrimitive.also { require(it.isString) }.content
internal fun JsonElement.number(): Long = jsonPrimitive.also { require(!it.isString) }.long
private fun marker(id: String): String {
    require(id.length <= 512 && "::" in id && id == id.trim())
    return id
}

fun JsonElement.markers(): Set<String> = jsonArray.also { require(it.size <= MAX) }
    .mapTo(linkedSetOf()) { marker(it.string().trim()) }

fun parseProgress(raw: String, profile: MapProfile = wuwa): Set<String> {
    val data = Json.parseToJsonElement(raw)
    if (data is JsonArray) return data.markers()
    val obj = data.jsonObject
    return (obj["found"] ?: Json.parseToJsonElement(obj.getValue(profile.storageKey).string())).markers()
}

fun exportProgress(ids: Set<String>, profile: MapProfile = wuwa) = buildJsonObject {
    put("version", 1)
    put("site", java.net.URI(profile.mapUrl).host.removePrefix("www."))
    put("key", profile.storageKey)
    put("exportedAt", Instant.now().toString())
    put("found", ids.json())
}.toString()

internal fun Set<String>.json() = JsonArray(sorted().map(::JsonPrimitive))

data class Mark(val present: Boolean, val clock: Long, val device: String) {
    init { require(clock in 0 until LIMIT && actor.matches(device)) }
    fun wins(old: Mark?) = old == null || clock > old.clock ||
        (clock == old.clock && (device > old.device || (device == old.device && !present && old.present)))
}

data class Snapshot(val device: String, val records: Map<String, Mark>) {
    init { require(actor.matches(device) && records.size <= MAX) }

    fun payload() = buildJsonObject {
        put("app", APP)
        put("version", 2)
        put("device", device)
        putJsonArray("records") {
            for ((id, m) in records.toSortedMap()) addJsonArray {
                add(id)
                addJsonArray { add(m.present); add(m.clock); add(m.device) }
            }
        }
    }

    companion object {
        fun read(data: JsonElement): Snapshot {
            val obj = data.jsonObject
            require(obj.getValue("app").string() == APP && obj.getValue("version").number() == 2L)
            val rows = obj.getValue("records").jsonArray
            require(rows.size <= MAX)
            val records = mutableMapOf<String, Mark>()
            for (row in rows) {
                val pair = row.jsonArray
                require(pair.size == 2)
                val id = marker(pair[0].string())
                val v = pair[1].jsonArray
                require(v.size == 3 && !v[0].jsonPrimitive.isString && id !in records)
                records[id] = Mark(v[0].jsonPrimitive.boolean, v[1].number(), v[2].string())
            }
            return Snapshot(obj.getValue("device").string(), records)
        }
    }
}

data class Progress(
    val snapshot: Snapshot = Snapshot("android-" + UUID.randomUUID(), emptyMap()),
    val clock: Long = 0,
    val page: Set<String>? = null
) {
    val found by lazy { snapshot.records.filterValues { it.present }.keys.toSet() }

    // Only the delta on the page represents taps. Other markers may have changed remotely.
    fun observe(ids: Set<String>?): Progress {
        // null in the journal means never read. A missing key is a known empty baseline.
        if (ids == null) return copy(page = emptySet())
        if (ids == page) return this
        if (page == null) {
            val seed = (ids - snapshot.records.keys).associateWith { Mark(true, 0, snapshot.device) }
            return copy(snapshot = snapshot.copy(records = snapshot.records + seed), page = ids)
        }
        return replace((found + (ids - page)) - (page - ids)).copy(page = ids)
    }

    fun replace(ids: Set<String>): Progress {
        if (ids == found) return this
        val next = snapshot.records.toMutableMap()
        for (id in (ids - found) + (found - ids)) next[marker(id)] = Mark(id in ids, clock + 1, snapshot.device)
        return copy(snapshot = snapshot.copy(records = next), clock = clock + 1)
    }

    fun merge(others: Iterable<Snapshot>, since: Progress = this): Progress {
        val next = snapshot.records.toMutableMap()
        var counter = clock
        for (other in others) for ((id, mark) in other.records) {
            counter = maxOf(counter, mark.clock)
            if (mark.wins(next[id])) next[id] = mark
            require(next.size <= MAX)
        }
        val merged = copy(snapshot = snapshot.copy(records = next), clock = counter)
        if (clock == since.clock) return merged
        // Reapply taps made while waiting for this request, above the incoming clock.
        val desired = merged.found.toMutableSet()
        for ((id, mark) in snapshot.records) if (mark.clock > since.clock) {
            if (mark.present) desired.add(id) else desired.remove(id)
        }
        return merged.replace(desired)
    }
}

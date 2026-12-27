package io.github.skyarse.wuwamapsync

import android.app.Application
import android.net.Uri
import androidx.compose.runtime.*
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import java.io.IOException

private fun failure(e: Exception) = when (e) {
    is HttpFailure -> when (e.status) {
        401, 403 -> R.string.bad_key
        404 -> R.string.not_found
        else -> R.string.server
    }
    is IOException -> R.string.offline
    else -> R.string.broken
}

data class Selection(val found: Set<String>, val restore: Boolean)

class MapModel(private val app: Application) : AndroidViewModel(app) {
    val profile = wuwa
    private val file = app.noBackupFilesDir.resolve(profile.id + ".json")
    private val credentials = Credentials(app.noBackupFilesDir.resolve("connection.bin"))
    private val lock = Mutex()
    var journal by mutableStateOf<Journal?>(null)
        private set
    var config by mutableStateOf<ConnectionSettings?>(null)
        private set
    var status by mutableIntStateOf(R.string.waiting)
        private set
    var connectionStatus by mutableIntStateOf(0)
    var notice by mutableIntStateOf(0)
    var selection by mutableStateOf<Selection?>(null)
    var export: Set<String>? = null
    var busy by mutableStateOf(false)
        private set
    var observed by mutableStateOf(false)
        private set
    var raw by mutableStateOf<String?>(null)
        private set
    var invalidPage by mutableStateOf(false)
        private set
    private var generation = 0
    private var debounce: Job? = null
    private var repeatSync = false

    init {
        viewModelScope.launch {
            try {
                journal = withContext(Dispatchers.IO) { Journal.load(file) }
            } catch (_: Exception) {
                status = R.string.locked
                return@launch
            }
            status = R.string.local
            try {
                config = withContext(Dispatchers.IO) { credentials.load() }
                sync()
            } catch (_: Exception) { connectionStatus = R.string.invalid }
        }
    }

    // Only the serialized write commits an edit. Network waits never hold this lock.
    private suspend fun change(backup: Boolean, transform: (Progress) -> Progress): Progress =
        lock.withLock {
            val current = checkNotNull(journal)
            val updated = withContext(Dispatchers.IO) {
                val next = transform(current.progress)
                val wipe = next.found.isEmpty() && current.progress.found.isNotEmpty()
                current.update(next, backup || wipe).also { if (it !== current) it.save(file) }
            }
            journal = updated
            updated.progress
        }

    private fun queue() {
        if (config == null) return
        status = R.string.pending
        debounce?.cancel()
        debounce = viewModelScope.launch { delay(4000); sync() }
    }

    fun resetPage() {
        generation++
        observed = false
        invalidPage = false
    }

    fun observe(message: String) {
        val request = ++generation
        observed = false
        viewModelScope.launch {
            try {
                val value = Json.parseToJsonElement(message).takeUnless { it is JsonNull }?.string()
                var edited = false
                change(false) { old ->
                    val ids = value?.let { Json.parseToJsonElement(it).markers() }
                    old.observe(ids).also { edited = old.snapshot != it.snapshot }
                }
                if (request == generation) {
                    raw = value
                    invalidPage = false
                    observed = true
                }
                if (edited) queue()
            } catch (e: Exception) {
                if (request == generation) invalidPage = true
                notice = if (e is IOException) R.string.storage_error else R.string.broken
            }
        }
    }

    fun sync() {
        val active = config ?: return
        if (journal == null || invalidPage) return
        if (busy) { repeatSync = true; return }
        busy = true
        status = R.string.syncing
        viewModelScope.launch {
            try {
                val hook = Webhook(active, profile)
                val remote = withContext(Dispatchers.IO) { hook.pull() }
                if (active !== config || invalidPage) return@launch
                val merged = try {
                    change(true) { it.merge(remote) }
                } catch (_: IOException) {
                    status = R.string.storage_error
                    return@launch
                }
                val snap = merged.snapshot
                if (snap.records.isNotEmpty() && snap !in remote) {
                    withContext(Dispatchers.IO) { hook.push(snap) }
                }
                status = if (snap == journal?.progress?.snapshot) R.string.ready else R.string.pending
            } catch (e: Exception) {
                status = failure(e)
            } finally {
                busy = false
                if (repeatSync) { repeatSync = false; sync() }
            }
        }
    }

    fun configure(next: ConnectionSettings?, test: Boolean) {
        if (busy) return
        busy = true
        connectionStatus = R.string.syncing
        viewModelScope.launch {
            try {
                if (next != null) withContext(Dispatchers.IO) { Webhook(next, profile).pull() }
                if (!test) {
                    try {
                        withContext(Dispatchers.IO) { credentials.save(next) }
                    } catch (_: Exception) {
                        connectionStatus = R.string.storage_error
                        return@launch
                    }
                    debounce?.cancel()
                    config = next
                    status = if (next == null) R.string.local else R.string.pending
                    repeatSync = next != null
                }
                connectionStatus = if (next == null) R.string.local else R.string.valid
            } catch (e: Exception) {
                connectionStatus = failure(e)
            } finally {
                busy = false
                if (repeatSync) { repeatSync = false; sync() }
            }
        }
    }

    fun read(uri: Uri) {
        viewModelScope.launch {
            try {
                val ids = withContext(Dispatchers.IO) {
                    val text = checkNotNull(app.contentResolver.openInputStream(uri)).use { it.boundedText() }
                    parseProgress(text, profile)
                }
                selection = Selection(ids, false)
            } catch (e: Exception) {
                notice = if (e is IOException) R.string.file_error else R.string.broken
            }
        }
    }

    fun applySelection(merge: Boolean) {
        val ids = selection?.found ?: return
        selection = null
        viewModelScope.launch {
            try {
                change(true) { it.replace(if (merge) it.found + ids else ids) }
                notice = R.string.import_ok
                queue()
            } catch (e: Exception) {
                notice = if (e is IOException) R.string.storage_error else R.string.broken
            }
        }
    }

    fun write(uri: Uri?) {
        val ids = export ?: return
        export = null
        if (uri == null) return
        viewModelScope.launch {
            notice = try {
                withContext(Dispatchers.IO) {
                    val bytes = exportProgress(ids, profile).toByteArray()
                    check(bytes.size <= MAX_BYTES)
                    checkNotNull(app.contentResolver.openOutputStream(uri, "wt")).use { it.write(bytes) }
                }
                R.string.file_ok
            } catch (_: Exception) { R.string.file_error }
        }
    }
}

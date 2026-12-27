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

private class StorageFailure : Exception()

private fun failure(e: Exception) = when (e) {
    is StorageFailure -> R.string.storage_error
    is UnconfirmedWrite -> R.string.unconfirmed
    is HttpFailure -> when (e.status) {
        401, 403 -> R.string.bad_key
        404 -> R.string.not_found
        else -> R.string.server
    }
    is IOException -> R.string.offline
    else -> R.string.broken
}

data class Selection(val found: Set<String>, val restore: Boolean)
data class ExportRequest(val backup: Set<String>? = null)

class MapModel internal constructor(
    private val app: Application,
    private val loadConnection: () -> ConnectionSettings?,
    private val saveConnection: (ConnectionSettings?) -> Unit,
    private val webhook: (ConnectionSettings) -> Webhook
) : AndroidViewModel(app) {
    constructor(app: Application) : this(app, Credentials(app.noBackupFilesDir.resolve("connection.bin")))
    private constructor(app: Application, credentials: Credentials) :
        this(app, credentials::load, credentials::save, { Webhook(it) })

    val profile = wuwa
    private val file = app.noBackupFilesDir.resolve(profile.id + ".json")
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
    var export: ExportRequest? = null
    var busy by mutableStateOf(true)
        private set
    var observed by mutableStateOf(false)
        private set
    var raw by mutableStateOf<String?>(null)
        private set
    var invalidPage by mutableStateOf(false)
        private set
    var repairRaw by mutableStateOf<String?>(null)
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
                busy = false
                return@launch
            }
            status = R.string.local
            try {
                config = withContext(Dispatchers.IO) { loadConnection() }
            } catch (_: Exception) { connectionStatus = R.string.invalid }
            busy = false
            sync()
        }
    }

    // Only the serialized write commits an edit. Network waits never hold this lock.
    private suspend fun change(
        backup: Boolean,
        connect: ConnectionSettings? = null,
        transform: (Progress) -> Progress
    ): Progress = lock.withLock {
        val current = checkNotNull(journal)
        val previous = config
        val updated = withContext(Dispatchers.IO) {
            val next = transform(current.progress)
            val wipe = next.found.isEmpty() && current.progress.found.isNotEmpty()
            val result = current.update(next, backup || wipe)
            if (connect != null) storeConnection(connect)
            try {
                if (result !== current) result.save(file)
            } catch (e: IOException) {
                if (connect != null) storeConnection(previous)
                throw e
            }
            result
        }
        if (connect != null) config = connect
        journal = updated
        updated.progress
    }

    private fun storeConnection(next: ConnectionSettings?) {
        try { saveConnection(next) }
        catch (_: Exception) { throw StorageFailure() }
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
        raw = null
    }

    fun observe(message: String, onCaptured: (() -> Unit)? = null) {
        val request = ++generation
        observed = false
        viewModelScope.launch {
            var damaged: String? = null
            try {
                val value = Json.parseToJsonElement(message).takeUnless { it is JsonNull }?.string()
                var edited = false
                change(false) { old ->
                    // A storage error or a full journal does not mean the page is damaged.
                    damaged = value
                    val ids = value?.let { Json.parseToJsonElement(it).markers() }
                    damaged = null
                    old.observe(ids).also { edited = old.snapshot != it.snapshot }
                }
                if (request == generation) {
                    raw = value
                    invalidPage = false
                    observed = true
                    if (repairRaw != null) {
                        repairRaw = null
                        notice = R.string.import_ok
                        edited = true
                    }
                }
                if (edited) queue()
            } catch (e: Exception) {
                if (request == generation) {
                    raw = damaged
                    invalidPage = true
                    repairRaw = null
                }
                notice = if (e is IOException) R.string.storage_error else R.string.broken
                return@launch
            }
            onCaptured?.invoke()
        }
    }

    fun repairFailed() {
        repairRaw = null
        notice = R.string.repair_failed
    }

    private suspend fun exchange(active: ConnectionSettings, connecting: Boolean) {
        check(!invalidPage)
        val before = lock.withLock { checkNotNull(journal).progress }
        val hook = webhook(active)
        var own: Snapshot? = null
        val combined = withContext(Dispatchers.IO) {
            val pages = hook.pull().onEach { if (it.device == before.snapshot.device) own = it }
            before.merge(pages.asIterable()).snapshot
        }

        val atUpload = lock.withLock { checkNotNull(journal).progress }
        check(!invalidPage)
        val sent = withContext(Dispatchers.IO) {
            val draft = if (atUpload === before) combined else atUpload.merge(listOf(combined), before).snapshot
            if (draft.records.isNotEmpty() && draft != own) hook.push(draft)
            draft
        }

        // Do not activate a new server or import its deletions until it confirms the upload.
        check(!invalidPage)
        val saved = try {
            change(true, if (connecting) active else null) { it.merge(listOf(sent), atUpload) }
        } catch (_: IOException) {
            throw StorageFailure()
        }
        if (connecting) debounce?.cancel()
        if (saved.snapshot != sent) repeatSync = true
        status = if (repeatSync) R.string.pending else R.string.ready
    }

    fun sync() {
        val active = config ?: return
        if (journal == null || invalidPage) return
        if (busy) { repeatSync = true; return }
        runSync(active, configuring = false, test = false)
    }

    fun configure(next: ConnectionSettings?, test: Boolean) {
        if (!busy) runSync(next, configuring = true, test = test)
    }

    private fun runSync(next: ConnectionSettings?, configuring: Boolean, test: Boolean) {
        busy = true
        if (configuring) connectionStatus = R.string.syncing else status = R.string.syncing
        viewModelScope.launch {
            try {
                when {
                    test -> withContext(Dispatchers.IO) { webhook(checkNotNull(next)).pull().forEach { } }
                    next == null -> {
                        withContext(Dispatchers.IO) { storeConnection(null) }
                        debounce?.cancel()
                        config = null
                        status = R.string.local
                    }
                    else -> exchange(next, configuring)
                }
                if (configuring) connectionStatus = if (next == null) R.string.local else R.string.valid
            } catch (e: Exception) {
                if (configuring) connectionStatus = failure(e) else status = failure(e)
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
        val damaged = raw.takeIf { invalidPage && !merge }
        val request = generation
        viewModelScope.launch {
            try {
                change(true) { it.replace(if (merge) it.found + ids else ids) }
                if (damaged != null && generation == request) {
                    notice = R.string.repairing
                    repairRaw = damaged
                } else if (invalidPage) {
                    repairFailed()
                } else {
                    notice = R.string.import_ok
                    queue()
                }
            } catch (e: Exception) {
                notice = if (e is IOException) R.string.storage_error else R.string.broken
            }
        }
    }

    fun write(uri: Uri?) {
        val request = export ?: return
        export = null
        if (uri == null) return
        viewModelScope.launch {
            notice = try {
                // The live journal can advance while the system file picker is open.
                val ids = request.backup ?: lock.withLock { checkNotNull(journal).progress.found }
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

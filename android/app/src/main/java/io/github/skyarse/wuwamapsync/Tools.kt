package io.github.skyarse.wuwamapsync

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource as label
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import java.text.DateFormat
import java.util.Date

@Composable
fun ProgressTools(model: MapModel, web: MapView) {
    val journal = model.journal ?: return
    val current = journal.progress.found
    val importFile = rememberLauncherForActivityResult(OpenDocument()) { it?.let(model::read) }
    val exportFile = rememberLauncherForActivityResult(CreateDocument("application/json"), model::write)
    fun export(backup: Set<String>? = null) {
        model.export = ExportRequest(backup)
        exportFile.launch("${model.profile.id}-progress.json")
    }
    val regions = remember(current) {
        current.groupingBy { it.substringBefore("::") }.eachCount().map { (id, count) ->
            (model.profile.regions[id] ?: id) to count
        }.sortedWith(compareByDescending<Pair<String, Int>> { it.second }.thenBy { it.first })
    }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(label(R.string.summary, current.size), style = MaterialTheme.typography.titleLarge)
            if (regions.isEmpty()) Text(label(R.string.onboarding))
            for ((name, count) in regions) {
                Row {
                    Text(name, Modifier.weight(1f))
                    Text(count.toString())
                }
                LinearProgressIndicator(progress = { count.toFloat() / current.size }, modifier = Modifier.fillMaxWidth())
            }
        }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedButton(onClick = { importFile.launch(arrayOf("application/json", "text/*", "application/octet-stream")) },
            modifier = Modifier.weight(1f)) { Text(label(R.string.import_json)) }
        val cached = model.invalidPage || web.error != 0
        Button(onClick = {
            if (cached) export(current) else web.capture { export() }
        }, modifier = Modifier.weight(1f)) {
            Text(label(if (cached) R.string.export_saved else R.string.export_json))
        }
    }
    Text(label(R.string.history), style = MaterialTheme.typography.titleMedium)
    if (journal.history.isEmpty()) Text(label(R.string.no_history))
    for (backup in journal.history) {
        HorizontalDivider()
        Text(DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(backup.time)))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("◆ " + backup.found.size, Modifier.weight(1f))
            TextButton(onClick = { export(backup.found) }) { Text(label(R.string.export_json)) }
            TextButton(onClick = { model.selection = Selection(backup.found, true) }) { Text(label(R.string.restore)) }
        }
    }
}

@Composable
fun ImportDialog(model: MapModel) {
    val selected = model.selection ?: return
    AlertDialog(
        onDismissRequest = { model.selection = null },
        title = { Text(label(if (selected.restore) R.string.restore_title else R.string.import_title, selected.found.size)) },
        text = { Text(label(if (model.invalidPage) R.string.repair_note else R.string.replace_note)) },
        confirmButton = {
            if (!selected.restore && !model.invalidPage) TextButton(onClick = { model.applySelection(true) }) { Text(label(R.string.merge)) }
            Button(onClick = { model.applySelection(false) }) { Text(label(R.string.replace)) }
        },
        dismissButton = { TextButton(onClick = { model.selection = null }) { Text(label(R.string.cancel)) } }
    )
}

@Composable
private fun Choices(title: Int, items: List<String>, index: Int, choose: (Int) -> Unit) {
    Text(label(title), style = MaterialTheme.typography.titleMedium)
    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
        items.forEachIndexed { i, text ->
            SegmentedButton(selected = i == index, onClick = { choose(i) }, icon = {},
                shape = SegmentedButtonDefaults.itemShape(i, items.size)) { Text(text) }
        }
    }
}

@Composable
private fun Toggle(title: Int, value: Boolean, change: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(label(title), Modifier.weight(1f))
        Switch(checked = value, onCheckedChange = change)
    }
}

@Composable
fun Settings(model: MapModel, options: Options) {
    val config = model.config
    var url by remember(config) { mutableStateOf(config?.url.orEmpty()) }
    var header by remember(config) { mutableStateOf(config?.header ?: "X-Sync-Token") }
    var token by remember(config) { mutableStateOf("") }
    fun submit(test: Boolean) {
        val settings = try {
            ConnectionSettings(url.trim(), token.trim(), header.trim())
        } catch (_: Exception) {
            model.connectionStatus = R.string.invalid
            return
        }
        model.configure(settings, test)
    }

    Toggle(R.string.keep, options.keep) { options.keep = it; options.save() }
    Toggle(R.string.ads, options.filter) { options.filter = it; options.save() }
    HorizontalDivider()
    Text(label(R.string.connection), style = MaterialTheme.typography.titleMedium)
    Text(label(R.string.connect_note), style = MaterialTheme.typography.bodyMedium)
    OutlinedTextField(url, { url = it; model.connectionStatus = 0 }, Modifier.fillMaxWidth(),
        singleLine = true, label = { Text(label(R.string.url)) }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
    OutlinedTextField(header, { header = it; model.connectionStatus = 0 }, Modifier.fillMaxWidth(),
        singleLine = true, label = { Text(label(R.string.header)) })
    OutlinedTextField(token, { token = it; model.connectionStatus = 0 }, Modifier.fillMaxWidth(),
        singleLine = true, label = { Text(label(R.string.token)) },
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
    val unchanged = config != null && url == config.url && header == config.header && token.isEmpty()
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = { if (unchanged) model.configure(config, true) else submit(true) },
            enabled = !model.busy, modifier = Modifier.weight(1f)) { Text(label(R.string.test)) }
        Button(onClick = {
            if (unchanged) {
                model.connectionStatus = 0
                model.sync()
            } else submit(false)
        },
            enabled = !model.busy, modifier = Modifier.weight(1f)) { Text(label(if (unchanged) R.string.sync else R.string.save)) }
    }
    val feedback = when {
        model.connectionStatus != 0 -> model.connectionStatus
        !unchanged -> 0
        model.invalidPage -> R.string.broken
        else -> model.status
    }
    if (feedback != 0) Text(label(feedback))
    if (config != null) TextButton(onClick = { model.configure(null, false) }, enabled = !model.busy) {
        Text(label(R.string.disconnect))
    }
    HorizontalDivider()
    Choices(R.string.theme, listOf(label(R.string.system), label(R.string.light), label(R.string.dark)),
        options.theme) { options.theme = it; options.save() }
    Choices(R.string.language, listOf(label(R.string.system), "English", "Русский"),
        options.language) { options.language = it; options.save() }
    Text(label(R.string.device, model.journal?.progress?.snapshot?.device.orEmpty()),
        style = MaterialTheme.typography.bodySmall)
}

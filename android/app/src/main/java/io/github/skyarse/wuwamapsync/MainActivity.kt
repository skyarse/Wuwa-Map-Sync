package io.github.skyarse.wuwamapsync

import android.content.Context
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.Network
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.*
import androidx.compose.ui.res.stringResource as label
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.*
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import java.util.Locale

class MainActivity : ComponentActivity() {
    private val model by viewModels<MapModel>()
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { CompanionScreen(model) }
    }
}

@Stable
class Options(context: Context) {
    private val prefs = context.getSharedPreferences("display", Context.MODE_PRIVATE)
    var theme by mutableIntStateOf(prefs.getInt("theme", 0))
    var language by mutableIntStateOf(prefs.getInt("language", 0))
    var keep by mutableStateOf(prefs.getBoolean("keep", true))
    var filter by mutableStateOf(prefs.getBoolean("filter", true))
    fun save() {
        prefs.edit().putInt("theme", theme).putInt("language", language)
            .putBoolean("keep", keep).putBoolean("filter", filter).apply()
    }
}

@Composable
private fun CompanionScreen(model: MapModel) {
    val context = LocalContext.current
    val options = remember { Options(context) }
    val dark = when (options.theme) {
        1 -> false
        2 -> true
        else -> isSystemInDarkTheme()
    }
    val system = LocalConfiguration.current
    val localized = remember(system, options.language) {
        if (options.language == 0) context else context.createConfigurationContext(Configuration(system).apply {
            setLocale(Locale.forLanguageTag(if (options.language == 1) "en" else "ru"))
        })
    }
    val colors = if (dark) darkColorScheme(primary = Color(0xFF80E4C9), surface = Color(0xFF122327),
        primaryContainer = Color(0xFF164C45), onPrimary = Color(0xFF00382D))
    else lightColorScheme(primary = Color(0xFF006B5B), surface = Color(0xFFF4FBF9),
        primaryContainer = Color(0xFFAAF2DE), onPrimaryContainer = Color(0xFF00382D))
    val web = remember { MapView(context, model) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var active by remember { mutableStateOf(false) }
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            active = true
            web.onResume()
            val manager = context.getSystemService(ConnectivityManager::class.java)
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    web.post {
                        if (active) {
                            if (web.error == R.string.page_error) web.loadUrl(model.profile.mapUrl)
                            if (!model.busy) model.sync()
                        }
                    }
                }
            }
            manager.registerDefaultNetworkCallback(callback)
            try {
                while (true) {
                    delay(60_000)
                    if (!model.busy) model.sync()
                }
            } finally {
                manager.unregisterNetworkCallback(callback)
                active = false
                web.onPause()
            }
        }
    }
    CompositionLocalProvider(LocalContext provides localized, LocalConfiguration provides localized.resources.configuration) {
        MaterialTheme(colorScheme = colors) {
            Surface(Modifier.fillMaxSize()) {
                MapContent(model, web, options, active)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MapContent(model: MapModel, web: MapView, options: Options, active: Boolean) {
    var sheet by rememberSaveable { mutableIntStateOf(0) }
    var collapsed by rememberSaveable { mutableStateOf(false) }
    val progress = model.journal?.progress
    val pending = model.observed && progress != null && progress.page.orEmpty() != progress.found
    LaunchedEffect(model.repairRaw, active) {
        if (active && model.repairRaw != null) web.applyProgress(true)
    }
    LaunchedEffect(pending, active, sheet, model.raw, progress) {
        if (pending && active && sheet == 0) {
            while (true) {
                web.applyProgress(false)
                delay(1000)
            }
        }
    }
    val snackbar = remember { SnackbarHostState() }
    val notice = if (model.notice != 0) label(model.notice) else ""
    LaunchedEffect(notice, sheet) {
        if (notice.isNotEmpty() && sheet == 0) {
            snackbar.showSnackbar(notice)
            model.notice = 0
        }
    }
    BackHandler(enabled = !collapsed && sheet == 0) { collapsed = true }
    Box(Modifier.fillMaxSize().safeDrawingPadding()) {
        AndroidView(factory = { web }, modifier = Modifier.fillMaxSize(), onRelease = {
            it.stopLoading()
            it.destroy()
        }) {
            it.keepScreenOn = active && options.keep && sheet == 0
            it.filter = options.filter
            if (progress != null) it.start()
        }
        if (collapsed) {
            SmallFloatingActionButton(onClick = { collapsed = false },
                modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp)) {
                Text("☰", Modifier.semanticsLabel(label(R.string.more)))
            }
        } else {
            Surface(Modifier.align(Alignment.BottomCenter).padding(10.dp).widthIn(max = 490.dp),
                shape = MaterialTheme.shapes.extraLarge, tonalElevation = 5.dp, shadowElevation = 8.dp) {
                Row(Modifier.padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = { if (model.config == null) sheet = 2 else model.sync() },
                        enabled = !model.busy, modifier = Modifier.weight(1f)) {
                        if (model.busy) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                        else Box(Modifier.size(9.dp).background(when (model.status) {
                            R.string.ready -> Color(0xFF21C99B)
                            R.string.local -> MaterialTheme.colorScheme.outline
                            else -> Color(0xFFE59938)
                        }, CircleShape))
                        Spacer(Modifier.width(6.dp))
                        Text(label(model.status), style = MaterialTheme.typography.labelMedium)
                    }
                    TextButton(onClick = { sheet = 1 }) { Text("◆ " + (progress?.found?.size ?: 0),
                        Modifier.semanticsLabel(label(R.string.tools))) }
                    IconButton(onClick = { sheet = 2 }) { Text("⚙", Modifier.semanticsLabel(label(R.string.settings)),
                        style = MaterialTheme.typography.headlineSmall) }
                    IconButton(onClick = { collapsed = true }) { Text("⌄", Modifier.semanticsLabel(label(R.string.hide)),
                        style = MaterialTheme.typography.headlineSmall) }
                }
            }
        }
        val error = when {
            model.status == R.string.locked -> R.string.locked
            model.invalidPage -> R.string.broken
            else -> web.error
        }
        if (error != 0 || pending) {
            Surface(Modifier.align(Alignment.TopCenter).padding(8.dp), shape = MaterialTheme.shapes.large,
                tonalElevation = 6.dp, shadowElevation = 5.dp) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(label(if (error != 0) error else R.string.new_data), Modifier.padding(12.dp).weight(1f, false))
                    if (error != R.string.locked && error != R.string.webview_error) {
                        TextButton(onClick = {
                            if (error == 0) web.applyProgress(true) else web.loadUrl(model.profile.mapUrl)
                        }) { Text(label(R.string.reload)) }
                    }
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).padding(bottom = 78.dp))
    }
    if (sheet != 0) {
        ModalBottomSheet(onDismissRequest = { sheet = 0 },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
            Column(Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState())
                .padding(start = 22.dp, end = 22.dp, bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(label(if (sheet == 1) R.string.tools else R.string.settings),
                        Modifier.weight(1f), style = MaterialTheme.typography.headlineMedium)
                    TextButton(onClick = { sheet = 0 }) { Text(label(R.string.close)) }
                }
                if (notice.isNotEmpty()) Text(notice, color = MaterialTheme.colorScheme.primary)
                if (sheet == 1) ProgressTools(model, web) else Settings(model, options)
            }
        }
    }
    ImportDialog(model)
}

private fun Modifier.semanticsLabel(value: String) = semantics { contentDescription = value }

package com.peartube.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.ExternalIndexerConfig
import com.peartube.app.IndexerProviderType
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

@Composable
internal fun SourceSettings(model: AppModel, onAdded: () -> Unit, providers: @Composable () -> Unit) {
    val config by model.externalConfig.collectAsState()
    val busy by model.externalConfigBusy.collectAsState()
    val error by model.externalConfigError.collectAsState()
    val account by model.externalDraftAccount.collectAsState()
    var added by remember(account) { mutableStateOf(false) }
    var manage by rememberSaveable { mutableStateOf(false) }
    // A manifest URL may contain credentials. Keep drafts out of saved instance state.
    var draft by remember(account) { mutableStateOf<String?>(null) }
    var submitted by remember(account) { mutableStateOf<String?>(null) }
    val indexers = config?.indexers
    val type = IndexerProviderType.Stremio
    LaunchedEffect(indexers, submitted) {
        if (submitted != null && indexers?.any { it.type == type.id && it.url == submitted } == true) {
            submitted = null
            draft = null
            added = true
            onAdded()
        }
    }

    Column(Modifier.fillMaxWidth().padding(start = 32.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val input = draft
        if (input == null) {
            Text(
                when {
                    indexers == null -> "Configured sources unavailable"
                    added -> "Source added"
                    indexers.isEmpty() -> "No indexers configured"
                    else -> indexers.joinToString { IndexerProviderType.labelFor(it.type) }
                },
                color = Dim, fontSize = 13.sp,
            )
            QuietActionButton("Add a source", icon = AddIcon, onClick = { added = false; draft = "" })
        } else {
            val link = input.trim()
            val valid = remember(link) {
                val uri = runCatching { URI(link) }.getOrNull()
                uri?.host != null && (uri.scheme.equals("https", true) || uri.scheme.equals("http", true))
            }
            val duplicate = indexers?.any { it.type == type.id && it.url == link } == true
            OutlinedTextField(
                value = input,
                onValueChange = { draft = it; submitted = null },
                label = { Text("Link to a source", color = Ink) },
                placeholder = { Text("https://") },
                singleLine = true,
                enabled = !busy,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                shape = ControlShape, colors = fieldColors(), modifier = Modifier.fillMaxWidth(),
            )
            Text(
                when {
                    duplicate -> "This source is already configured."
                    link.isNotEmpty() && !valid -> "Enter an HTTP or HTTPS link."
                    else -> "Paste a Stremio add-on manifest link."
                },
                color = Dim, fontSize = 13.sp,
            )
            if (indexers == null && !busy) {
                Text("Load existing sources before adding one.", color = Dim, fontSize = 13.sp)
                QuietActionButton("Reload sources", onClick = model::loadExternalConfig)
            } else if (submitted != null && error != null) {
                Text("Couldn't add the source. Check the link and try again.", color = Danger, fontSize = 13.sp)
            }
            HeroPrimaryButton(
                if (busy && submitted != null) "Adding…" else "Add",
                shape = ControlShape,
                enabled = indexers != null && !busy && valid && !duplicate,
                onClick = {
                    // The API replaces the whole list. Reuse each provider's secret-preserving patch.
                    val existing = requireNotNull(indexers)
                    val items = JSONArray()
                    existing.forEach { items.put(it.toPatchJson()) }
                    items.put(ExternalIndexerConfig(type = type.id, name = type.label, url = link, priority = existing.size).toPatchJson())
                    submitted = link
                    model.updateExternalConfig(JSONObject().put("indexers", items), successMessage = "Source added")
                },
                modifier = Modifier.fillMaxWidth(),
            )
            TextButton(onClick = { draft = null; submitted = null }) { Text("Cancel", color = Ink) }
        }
        TextButton(onClick = { manage = !manage }) {
            Text(if (manage) "Hide source settings" else "Manage sources", color = Ink)
        }
    }
    // The providers retry a failed load themselves.
    if (manage) providers() else RetryExternalConfig(model)
}

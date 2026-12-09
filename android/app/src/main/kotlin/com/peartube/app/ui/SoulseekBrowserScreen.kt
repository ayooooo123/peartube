package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AcquireJob
import com.peartube.app.AppModel
import com.peartube.app.Screen
import com.peartube.app.SoulseekAlbumCandidate
import com.peartube.app.SoulseekBrowserLogic
import com.peartube.app.SoulseekQualityFilter
import com.peartube.app.SoulseekSortOrder
import com.peartube.app.VisitedShelf
import com.peartube.app.plural
import com.peartube.shared.formatBytes
import java.util.Locale

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SoulseekBrowserScreen(
    model: AppModel,
    initialQuery: String,
    onBack: () -> Unit,
) {
    val searchState by model.soulseekSearch.collectAsState()
    val soulseekSettings by model.soulseekSettings.collectAsState()
    val plugins by model.plugins.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val visitedShelves by model.visitedShelves.collectAsState()
    val recentSearches by model.recentSoulseekSearches.collectAsState()

    val focusManager = LocalFocusManager.current
    var inputQuery by rememberSaveable(initialQuery) {
        mutableStateOf(initialQuery.ifBlank { searchState.query })
    }
    val qualityFilter by model.soulseekQualityFilter.collectAsState()
    val openSlotsOnly by model.soulseekOpenSlotsOnly.collectAsState()
    val sortOrder by model.soulseekSortOrder.collectAsState()
    var expandedKeys by remember { mutableStateOf(setOf<String>()) }

    LaunchedEffect(Unit) {
        model.refreshAcquireJobs()
    }

    LaunchedEffect(initialQuery) {
        val clean = initialQuery.trim()
        if (clean.isNotEmpty() && !clean.startsWith("@")) {
            inputQuery = clean
            model.searchSoulseek(clean)
        }
    }

    val slskPlugin = remember(plugins) {
        plugins.firstOrNull { it.name.equals("soulseek", ignoreCase = true) }
    }
    val connectedUser = remember(slskPlugin, soulseekSettings) {
        slskPlugin?.user?.takeIf { it.isNotBlank() } ?: soulseekSettings.username
    }
    val isConfigured = remember(slskPlugin, soulseekSettings, connectedUser) {
        (slskPlugin?.connected == true || soulseekSettings.isConfigured) && connectedUser.isNotBlank()
    }

    val soulseekJobs = remember(acquireJobs) {
        acquireJobs.filter { it.plugin.equals("soulseek", ignoreCase = true) }
    }
    val visibleSoulseekJobs = remember(soulseekJobs) {
        soulseekJobs.filter { it.isActive || it.isFailed }.ifEmpty {
            soulseekJobs.filter { it.isDone }.take(2)
        }
    }

    val filteredResults = remember(searchState.candidates, qualityFilter, openSlotsOnly, sortOrder) {
        SoulseekBrowserLogic.filterAndSort(
            items = searchState.candidates,
            qualityFilter = qualityFilter,
            openSlotsOnly = openSlotsOnly,
            sortOrder = sortOrder,
        )
    }
    val losslessCount = remember(searchState.candidates) {
        searchState.candidates.count { SoulseekBrowserLogic.isLossless(it) }
    }

    val submitSearch = {
        val clean = inputQuery.trim()
        focusManager.clearFocus()
        if (clean.startsWith("@") && clean.length >= 2) {
            model.openShelf(clean.removePrefix("@"))
        } else if (clean.length >= 2) {
            model.searchSoulseek(clean, force = true)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding(),
    ) {
        // Header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 4.dp, end = 12.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 4.dp),
            ) {
                Text(
                    text = "Soulseek",
                    color = Ink,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = if (isConfigured) {
                        "Lossless P2P · signed in as $connectedUser"
                    } else {
                        "Lossless P2P browser · not signed in"
                    },
                    color = if (isConfigured) Accent else Dim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (searchState.query.length >= 2 && !searchState.busy) {
                CinemaIcon(ReplayIcon, "Refresh search", Dim) {
                    model.searchSoulseek(searchState.query, force = true)
                }
            }
            CinemaIcon(SettingsIcon, "Soulseek settings", Dim) {
                model.pushScreen(Screen.Settings)
            }
        }

        // Dedicated Soulseek search bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .clip(ControlShape)
                    .background(CardElevated)
                    .border(0.75.dp, GlassBorder, ControlShape)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(SearchIcon, contentDescription = null, tint = Dim, modifier = Modifier.size(18.dp))
                Box(modifier = Modifier.weight(1f)) {
                    if (inputQuery.isEmpty()) {
                        Text(
                            text = "Artist, album, track, or @peer…",
                            color = Dim,
                            fontSize = 14.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    BasicTextField(
                        value = inputQuery,
                        onValueChange = { inputQuery = it },
                        singleLine = true,
                        textStyle = TextStyle(color = Ink, fontSize = 14.sp),
                        cursorBrush = SolidColor(Brand),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(onSearch = { submitSearch() }),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (inputQuery.isNotEmpty()) {
                    Box(
                        modifier = Modifier
                            .size(22.dp)
                            .clip(PillShape)
                            .background(GlassBg)
                            .clickable {
                                inputQuery = ""
                                model.searchSoulseek("")
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(CloseIcon, contentDescription = "Clear", tint = Dim, modifier = Modifier.size(14.dp))
                    }
                }
            }
            Box(
                modifier = Modifier
                    .clip(ControlShape)
                    .background(if (inputQuery.trim().length >= 2) Brand else CardBg)
                    .clickable(enabled = inputQuery.trim().length >= 2) { submitSearch() }
                    .padding(horizontal = 14.dp, vertical = 11.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = if (inputQuery.trim().startsWith("@")) "Browse" else "Search",
                    color = if (inputQuery.trim().length >= 2) Bg else Dim,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }

        // Filter & sort pills (shown whenever we have a query or results)
        if (searchState.query.length >= 2 || searchState.candidates.isNotEmpty()) {
            LazyRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp, bottom = 6.dp),
                contentPadding = PaddingValues(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items(SoulseekQualityFilter.entries, key = { "slsk-q-${it.name}" }) { filter ->
                    SoulseekFilterChip(
                        label = filter.label,
                        selected = qualityFilter == filter,
                        onClick = { model.soulseekQualityFilter.value = filter },
                    )
                }
                item(key = "slsk-open-slots") {
                    SoulseekFilterChip(
                        label = "Open slots",
                        selected = openSlotsOnly,
                        onClick = { model.soulseekOpenSlotsOnly.value = !openSlotsOnly },
                    )
                }
                item(key = "slsk-sort") {
                    val nextSort = remember(sortOrder) {
                        val entries = SoulseekSortOrder.entries
                        entries[(entries.indexOf(sortOrder) + 1) % entries.size]
                    }
                    Row(
                        modifier = Modifier
                            .clip(PillShape)
                            .background(GlassBg)
                            .border(0.75.dp, GlassBorder, PillShape)
                            .clickable { model.soulseekSortOrder.value = nextSort }
                            .padding(horizontal = 11.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(SortIcon, contentDescription = null, tint = Dim, modifier = Modifier.size(14.dp))
                        Text(
                            text = sortOrder.label,
                            color = Ink,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
        }

        HorizontalDivider(color = Line.copy(alpha = 0.6f))

        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Account prompt if not signed in
            if (!isConfigured) {
                item(key = "slsk-signin-banner") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(CardElevated)
                            .border(0.75.dp, Brand.copy(alpha = 0.45f), CardShape)
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(
                                text = "Sign in to Soulseek",
                                color = Ink,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = "Add your Soulseek username and password in Settings to search peers and save lossless albums.",
                                color = Dim,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                            )
                        }
                        PrimaryLightButton(
                            text = "Settings",
                            onClick = { model.pushScreen(Screen.Settings) },
                        )
                    }
                }
            }

            // Live Soulseek transfers strip
            if (visibleSoulseekJobs.isNotEmpty()) {
                item(key = "slsk-active-jobs") {
                    SoulseekActiveDownloadsCard(
                        jobs = visibleSoulseekJobs,
                        onRetry = { model.retryJob(it.jobId) },
                        onCancel = { model.cancelOrDismissJob(it.jobId) },
                    )
                }
            }

            when {
                searchState.busy && searchState.candidates.isEmpty() -> {
                    item(key = "slsk-loading") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 48.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                CircularProgressIndicator(color = Brand)
                                Text(
                                    text = "Searching Soulseek peers for \"${searchState.query}\"…",
                                    color = Dim,
                                    fontSize = 14.sp,
                                )
                                Text(
                                    text = "Waiting for peer responses and ranking lossless folders",
                                    color = Dim.copy(alpha = 0.75f),
                                    fontSize = 12.sp,
                                )
                            }
                        }
                    }
                }

                searchState.error != null && searchState.candidates.isEmpty() -> {
                    item(key = "slsk-error") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardBg)
                                .border(0.75.dp, Danger.copy(alpha = 0.45f), CardShape)
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = searchState.error ?: "Soulseek search failed.",
                                color = Danger,
                                fontSize = 13.sp,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (searchState.query.length >= 2) {
                                    QuietActionButton(
                                        text = "Retry",
                                        onClick = { model.searchSoulseek(searchState.query, force = true) },
                                    )
                                }
                                if (!isConfigured || (searchState.error?.contains("configured", ignoreCase = true) == true)) {
                                    PrimaryLightButton(
                                        text = "Open Settings",
                                        onClick = { model.pushScreen(Screen.Settings) },
                                    )
                                }
                            }
                        }
                    }
                }

                searchState.query.length < 2 && searchState.candidates.isEmpty() -> {
                    // Idle state: recent searches, visited peer shelves, and usage hints
                    if (recentSearches.isNotEmpty()) {
                        item(key = "slsk-recent-head") {
                            Text(
                                text = "Recent Soulseek searches",
                                color = Dim,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                        item(key = "slsk-recent-chips") {
                            FlowRow(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                recentSearches.forEach { term ->
                                    Box(
                                        modifier = Modifier
                                            .clip(PillShape)
                                            .background(CardBg)
                                            .border(0.75.dp, GlassBorder, PillShape)
                                            .clickable {
                                                inputQuery = term
                                                model.searchSoulseek(term)
                                            }
                                            .padding(horizontal = 12.dp, vertical = 7.dp),
                                    ) {
                                        Text(term, color = Ink, fontSize = 13.sp, maxLines = 1)
                                    }
                                }
                            }
                        }
                    }

                    if (visitedShelves.isNotEmpty()) {
                        item(key = "slsk-shelves-head") {
                            Text(
                                text = "Recent peer shelves",
                                color = Dim,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                        items(visitedShelves.take(8), key = { "slsk-shelf-${it.peer}" }) { shelf ->
                            VisitedPeerShelfRow(
                                shelf = shelf,
                                onOpen = { model.openShelf(shelf.peer) },
                            )
                        }
                    }

                    item(key = "slsk-idle-guide") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardBg)
                                .border(0.75.dp, GlassBorder, CardShape)
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "Search lossless albums and peer shelves",
                                color = Ink,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = "Search by artist, album, or track name to find FLAC, 24-bit, ALAC, WAV, or 320 kbps folders shared by Soulseek peers. Type @username to browse a peer's entire shared library.",
                                color = Dim,
                                fontSize = 13.sp,
                                lineHeight = 19.sp,
                            )
                        }
                    }
                }

                filteredResults.isEmpty() -> {
                    item(key = "slsk-empty-results") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 36.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = if (searchState.candidates.isNotEmpty()) {
                                    "No folders match the active quality or slot filters."
                                } else {
                                    "No Soulseek peers returned folders for \"${searchState.query}\"."
                                },
                                color = Dim,
                                fontSize = 14.sp,
                            )
                            if (searchState.candidates.isNotEmpty()) {
                                QuietActionButton(
                                    text = "Reset filters",
                                    onClick = {
                                        model.soulseekQualityFilter.value = SoulseekQualityFilter.All
                                        model.soulseekOpenSlotsOnly.value = false
                                    },
                                )
                            } else {
                                QuietActionButton(
                                    text = "Search again",
                                    onClick = { model.searchSoulseek(searchState.query, force = true) },
                                )
                            }
                        }
                    }
                }

                else -> {
                    item(key = "slsk-summary") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            val summary = buildList {
                                add(plural(filteredResults.size, "folder", "folders"))
                                if (losslessCount > 0 && qualityFilter == SoulseekQualityFilter.All) {
                                    add("$losslessCount lossless")
                                }
                                if (searchState.truncated) add("top results")
                            }.joinToString(" · ")
                            Text(
                                text = summary,
                                color = Dim,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.weight(1f),
                            )
                            if (searchState.busy) {
                                CircularProgressIndicator(
                                    color = Brand,
                                    strokeWidth = 2.dp,
                                    modifier = Modifier.size(14.dp),
                                )
                            }
                        }
                    }

                    itemsIndexed(
                        filteredResults,
                        key = { idx, item -> "slsk-browser-${item.peer}-${item.folder}-$idx" },
                    ) { idx, item ->
                        val cardKey = "${item.peer}|${item.folder}|$idx"
                        val isExpanded = cardKey in expandedKeys
                        val matchingJob = remember(soulseekJobs, item.peer, item.displayTitle, item.folder) {
                            val folderTail = item.folder.replace('\\', '/').trimEnd('/').substringAfterLast('/')
                            soulseekJobs.firstOrNull { job ->
                                job.peer.equals(item.peer, ignoreCase = true) &&
                                    (
                                        job.title.contains(item.displayTitle, ignoreCase = true) ||
                                            (folderTail.isNotBlank() && job.title.contains(folderTail, ignoreCase = true))
                                        )
                            }
                        }
                        SoulseekBrowserAlbumCard(
                            item = item,
                            expanded = isExpanded,
                            matchingJob = matchingJob,
                            onToggleExpand = {
                                expandedKeys = if (isExpanded) expandedKeys - cardKey else expandedKeys + cardKey
                            },
                            onSaveAlbum = { model.saveSoulseekAlbum(item) },
                            onSaveTrack = { filePath -> model.saveSoulseekTrack(item, filePath) },
                            onBrowseShelf = { model.openShelf(item.peer) },
                        )
                    }
                }
            }

            item(key = "slsk-bottom-spacer") {
                Spacer(Modifier.height(16.dp))
            }
        }
    }
}

@Composable
private fun SoulseekFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(if (selected) CardElevated else GlassBg)
            .border(0.75.dp, if (selected) Brand.copy(alpha = 0.7f) else GlassBorder, PillShape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) Ink else Dim,
            fontSize = 12.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
        )
    }
}

@Composable
private fun SoulseekActiveDownloadsCard(
    jobs: List<AcquireJob>,
    onRetry: (AcquireJob) -> Unit,
    onCancel: (AcquireJob) -> Unit,
) {
    val activeCount = jobs.count { it.isActive }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardElevated)
            .border(0.75.dp, Accent.copy(alpha = 0.45f), CardShape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = if (activeCount > 0) {
                "Soulseek downloads ($activeCount active)"
            } else {
                "Recent Soulseek transfers (${jobs.size})"
            },
            color = Accent,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
        )
        jobs.take(4).forEach { job ->
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                        Text(
                            text = job.title.ifBlank { "Soulseek transfer" },
                            color = Ink,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val detail = listOfNotNull(
                            job.peer?.takeIf { it.isNotBlank() }?.let { "@$it" },
                            job.statusLabel(),
                        ).joinToString(" · ")
                        Text(
                            text = detail,
                            color = if (job.isFailed) Danger else Dim,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (job.isFailed || (job.isActive && (job.isRetrying || job.idleMs >= 15_000L))) {
                        Text(
                            text = "Retry",
                            color = Brand,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier
                                .clip(PillShape)
                                .clickable { onRetry(job) }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                    if (job.isActive) {
                        Text(
                            text = "Cancel",
                            color = Dim,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier
                                .clip(PillShape)
                                .clickable { onCancel(job) }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                }
                if (job.isActive) {
                    val frac = job.progressFraction
                    if (frac != null) {
                        LinearProgressIndicator(
                            progress = { frac.coerceIn(0f, 1f) },
                            color = Accent,
                            trackColor = Line,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(3.dp)
                                .clip(PillShape),
                        )
                    } else {
                        LinearProgressIndicator(
                            color = Accent,
                            trackColor = Line,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(3.dp)
                                .clip(PillShape),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun VisitedPeerShelfRow(
    shelf: VisitedShelf,
    onOpen: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardBg)
            .border(0.75.dp, GlassBorder, CardShape)
            .clickable(onClick = onOpen)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = "@${shelf.peer}",
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (shelf.folderCount > 0) {
                Text(
                    text = plural(shelf.folderCount, "shared folder", "shared folders"),
                    color = Dim,
                    fontSize = 12.sp,
                )
            }
        }
        Icon(ChevronRightIcon, contentDescription = null, tint = Dim, modifier = Modifier.size(18.dp))
    }
}

@Composable
internal fun SoulseekBrowserAlbumCard(
    item: SoulseekAlbumCandidate,
    expanded: Boolean,
    matchingJob: AcquireJob? = null,
    onToggleExpand: () -> Unit,
    onSaveAlbum: () -> Unit,
    onSaveTrack: (String) -> Unit,
    onBrowseShelf: () -> Unit,
) {
    val isLossless = remember(item) { SoulseekBrowserLogic.isLossless(item) }
    val isHiRes = remember(item) { SoulseekBrowserLogic.isHiRes(item) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardBg)
            .border(0.75.dp, if (isLossless) Accent.copy(alpha = 0.28f) else Line, CardShape)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = item.displayTitle,
                    color = Ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                val subtitle = listOfNotNull(
                    item.artist.takeIf { it.isNotBlank() },
                    item.year.takeIf { it.isNotBlank() },
                    item.peer.takeIf { it.isNotBlank() }?.let { "@$it" },
                ).joinToString(" · ")
                if (subtitle.isNotBlank()) {
                    Text(
                        text = subtitle,
                        color = Dim,
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (item.quality.isNotBlank()) {
                SoulseekQualityBadge(
                    text = item.quality,
                    lossless = isLossless,
                    hiRes = isHiRes,
                )
            }
        }

        // Folder path preview + peer slot/queue status
        val facts = buildList {
            if (item.fileCount > 0) add(plural(item.fileCount, "file", "files"))
            if (item.size > 0L) add(formatBytes(item.size))
            when {
                item.slotsOpen == true && (item.queue == null || item.queue == 0) -> add("Ready now")
                item.slotsOpen == true -> add("Open slot · Queue ${item.queue}")
                item.queue != null && item.queue > 0 -> add("Queue ${item.queue}")
            }
        }.joinToString(" · ")
        if (facts.isNotBlank()) {
            val readyNow = item.slotsOpen == true && (item.queue == null || item.queue == 0)
            Text(
                text = facts,
                color = if (readyNow) Accent else Dim,
                fontSize = 12.sp,
            )
        }

        // Expandable track list for inspecting peer folder before downloading
        if (item.files.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .clip(PillShape)
                    .clickable(onClick = onToggleExpand)
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = if (expanded) "Hide files" else "Inspect ${plural(item.files.size, "file", "files")}",
                    color = Brand,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                )
                Icon(
                    imageVector = if (expanded) ChevronDownIcon else ChevronRightIcon,
                    contentDescription = null,
                    tint = Brand,
                    modifier = Modifier.size(14.dp),
                )
            }
            if (expanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(ControlShape)
                        .background(CardElevated)
                        .border(0.5.dp, GlassBorder, ControlShape)
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    item.files.take(30).forEachIndexed { fileIdx, rawPath ->
                        if (fileIdx > 0) {
                            HorizontalDivider(color = Line.copy(alpha = 0.35f))
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = SoulseekBrowserLogic.cleanFileLabel(rawPath),
                                color = Ink,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = "Save",
                                color = Brand,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier
                                    .clip(PillShape)
                                    .clickable { onSaveTrack(rawPath) }
                                    .padding(horizontal = 8.dp, vertical = 3.dp),
                            )
                        }
                    }
                    if (item.files.size > 30) {
                        Text(
                            text = "+ ${item.files.size - 30} more files in folder",
                            color = Dim,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
            }
        }

        // Actions
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val saveLabel = when {
                matchingJob == null -> "Save album"
                matchingJob.isDone -> "Saved"
                matchingJob.isActive -> {
                    val pct = matchingJob.progressFraction?.let { " ${(it * 100).toInt()}%" }.orEmpty()
                    val phase = matchingJob.phase?.replaceFirstChar { it.uppercase(Locale.ROOT) } ?: "Saving"
                    "$phase$pct"
                }
                else -> "Retry save"
            }
            PrimaryLightButton(
                text = saveLabel,
                onClick = onSaveAlbum,
            )
            if (item.peer.isNotBlank()) {
                QuietActionButton(
                    text = "Browse shelf",
                    onClick = onBrowseShelf,
                )
            }
        }
    }
}

@Composable
private fun SoulseekQualityBadge(
    text: String,
    lossless: Boolean,
    hiRes: Boolean,
) {
    val borderColor = when {
        hiRes -> Brand
        lossless -> Accent
        else -> GlassBorder
    }
    val textColor = when {
        hiRes -> Brand
        lossless -> Accent
        else -> Dim
    }
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(borderColor.copy(alpha = 0.14f))
            .border(0.75.dp, borderColor.copy(alpha = 0.6f), PillShape)
            .padding(horizontal = 9.dp, vertical = 4.dp),
    ) {
        Text(
            text = text,
            color = textColor,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

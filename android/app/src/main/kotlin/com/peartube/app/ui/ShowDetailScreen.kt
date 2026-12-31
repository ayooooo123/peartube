package com.peartube.app.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogEpisode
import com.peartube.app.CatalogTitleDetail
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.CinemaTitleMeta
import com.peartube.app.ExternalImageCache
import com.peartube.app.LibraryTile
import com.peartube.app.VideoQueueItem
import com.peartube.app.getCatalogTitle
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbHeroBackdropUrl
import com.peartube.app.imdbLogoUrl
import com.peartube.app.imdbPosterUrl
import java.util.Locale

internal fun mergeDetailEpisodes(
    catalogDetail: CatalogTitleDetail?,
    fullMeta: CinemaTitleMeta?,
    imdbId: String,
): List<CatalogEpisode> {
    val fromApi = catalogDetail?.episodes.orEmpty()
    val metaEps = fullMeta?.episodes.orEmpty()
    return if (fromApi.isNotEmpty()) {
        fromApi.map { ep ->
            val metaEp = metaEps[ep.season to ep.episode]
            ep.copy(
                title = ep.title.ifBlank { metaEp?.name.orEmpty().ifBlank { "Episode ${ep.episode}" } },
                overview = ep.overview.ifBlank { metaEp?.overview.orEmpty() },
                thumbnail = ep.thumbnail.ifBlank { metaEp?.thumbnailUrl.orEmpty() },
            )
        }
    } else {
        metaEps.values
            .sortedWith(compareBy({ it.season }, { it.episode }))
            .map { ep ->
                CatalogEpisode(
                    id = "imdb:$imdbId:s%02de%02d".format(Locale.ROOT, ep.season, ep.episode),
                    season = ep.season,
                    episode = ep.episode,
                    title = ep.name.ifBlank { "Episode ${ep.episode}" },
                    overview = ep.overview,
                    thumbnail = ep.thumbnailUrl,
                    inLibrary = false,
                )
            }
    }
}

@Composable
internal fun rememberSimilarTitles(
    model: AppModel,
    key: String,
    imdbId: String?,
    isSeries: Boolean,
    title: String,
    genres: List<String>,
    year: Int?,
    enabled: Boolean = true,
): Pair<List<CatalogBrowseItem>, Boolean> {
    val state by produceState(
        initialValue = emptyList<CatalogBrowseItem>() to enabled,
        key1 = key,
        key2 = genres,
        key3 = year,
    ) {
        val cleanImdb = imdbId?.takeIf { it.isNotBlank() }
        if (!enabled || (cleanImdb == null && genres.isEmpty())) {
            value = emptyList<CatalogBrowseItem>() to false
            return@produceState
        }
        value = value.first to true
        value = model.loadSimilarTitles(
            imdbId = cleanImdb.orEmpty(),
            mediaType = if (isSeries) "series" else "movie",
            title = title,
            genres = genres,
            year = year,
        ) to false
    }
    return state
}

@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
internal fun ShowDetailScreen(
    model: AppModel,
    item: CinemaDiscoverItem,
    inLibraryTile: LibraryTile?,
    onDismiss: () -> Unit,
    onOpenInLibrary: (LibraryTile) -> Unit,
    onFindOnPearTube: () -> Unit,
    onSelectGenre: (String) -> Unit,
    onSearchCast: (String) -> Unit,
) {
    val isSeries = item.kind.equals("series", ignoreCase = true)
    val haptics = LocalHapticFeedback.current
    val density = LocalDensity.current

    val catalogDetail by produceState<CatalogTitleDetail?>(initialValue = null, key1 = item.imdbId, key2 = isSeries) {
        value = model.loopbackApi.getCatalogTitle(item.imdbId, type = item.kind).getOrNull()
    }
    val fullMeta = rememberTitleMeta(imdbId = item.imdbId, isSeries = isSeries)

    val backdropUrl = catalogDetail?.backdrop?.takeIf { it.isNotBlank() }
        ?: fullMeta?.backdropUrl?.takeIf { it.isNotBlank() }
        ?: item.backdropUrl.takeIf { it.isNotBlank() }
        ?: imdbHeroBackdropUrl(item.imdbId)
        ?: imdbBackdropUrl(item.imdbId)
    val posterUrl = catalogDetail?.poster?.takeIf { it.isNotBlank() }
        ?: fullMeta?.posterUrl?.takeIf { it.isNotBlank() }
        ?: item.posterUrl.takeIf { it.isNotBlank() }
        ?: imdbPosterUrl(item.imdbId)

    val externalPlayBusy by model.externalPlayBusy.collectAsState()
    val backdropArt by produceState<Pair<String, ImageBitmap>?>(
        initialValue = backdropUrl?.let { u -> ExternalImageCache.get(u)?.let { u to it } }
            ?: posterUrl?.let { u -> ExternalImageCache.get(u)?.let { u to it } },
        key1 = backdropUrl,
        key2 = posterUrl,
    ) {
        value = when {
            backdropUrl != null -> ExternalImageCache.load(backdropUrl)?.let { backdropUrl to it }
                ?: posterUrl?.let { u -> ExternalImageCache.load(u)?.let { u to it } }
            posterUrl != null -> ExternalImageCache.load(posterUrl)?.let { posterUrl to it }
            else -> null
        }
    }
    val backdropBitmap = backdropArt?.second
    val logoBitmap = rememberExternalBitmap(remember(item.imdbId) { imdbLogoUrl(item.imdbId) })

    // Key ambient wash by the loaded image URL so a fallback poster never tints the backdrop.
    var atmosphere by remember(item.imdbId) { mutableStateOf(ShowAtmosphere()) }
    LaunchedEffect(item.imdbId, backdropArt?.first) {
        val loaded = backdropArt ?: return@LaunchedEffect
        atmosphere = extractShowAtmosphere(loaded.first, loaded.second)
    }
    val canvasColor by animateColorAsState(atmosphere.tintedCanvas, tween(420), label = "showCanvasTint")

    val year = catalogDetail?.year?.toString()?.takeIf { it.isNotBlank() } ?: fullMeta?.year?.takeIf { it.isNotBlank() } ?: item.year
    val yearInt = remember(year) { year.take(4).toIntOrNull() }
    val runtime = catalogDetail?.runtime?.takeIf { it.isNotBlank() } ?: fullMeta?.runtime?.takeIf { it.isNotBlank() } ?: item.runtime
    val rating = catalogDetail?.rating?.takeIf { it.isNotBlank() } ?: fullMeta?.rating?.takeIf { it.isNotBlank() } ?: item.rating
    val genres = catalogDetail?.genres?.takeIf { it.isNotEmpty() } ?: fullMeta?.genres?.takeIf { it.isNotEmpty() } ?: item.genres
    val description = catalogDetail?.description?.takeIf { it.isNotBlank() } ?: fullMeta?.description?.takeIf { it.isNotBlank() } ?: item.description
    val cast = catalogDetail?.cast?.takeIf { it.isNotEmpty() } ?: fullMeta?.cast?.takeIf { it.isNotEmpty() } ?: item.cast

    val similarState = rememberSimilarTitles(model, "${item.imdbId}:$isSeries", item.imdbId, isSeries, item.title, genres, yearInt)
    val allEpisodes = remember(catalogDetail, fullMeta, item.imdbId) { mergeDetailEpisodes(catalogDetail, fullMeta, item.imdbId) }
    val seasons = remember(allEpisodes) {
        allEpisodes.map { it.season }.distinct().sortedWith(compareBy { if (it <= 0) Int.MAX_VALUE else it })
    }
    var selectedSeason by remember(item.imdbId) { mutableStateOf(seasons.firstOrNull { it > 0 } ?: seasons.firstOrNull() ?: 1) }
    LaunchedEffect(item.imdbId, seasons) {
        if (seasons.isNotEmpty() && selectedSeason !in seasons) selectedSeason = seasons.firstOrNull { it > 0 } ?: seasons.first()
    }
    val seasonEpisodes = remember(allEpisodes, selectedSeason) { allEpisodes.filter { it.season == selectedSeason } }
    val defaultEpisode = seasonEpisodes.firstOrNull() ?: allEpisodes.firstOrNull()
    var hideSpoilers by rememberSaveable(item.imdbId) { mutableStateOf(false) }
    var showSeasonSheet by remember { mutableStateOf(false) }
    var expandSynopsis by remember(item.imdbId) { mutableStateOf(false) }

    val primaryCanonicalId = if (isSeries && defaultEpisode != null) defaultEpisode.id else "imdb:${item.imdbId}"
    val mediaType = if (isSeries) "series" else "movie"

    val primaryPlayAction: () -> Unit = {
        when {
            inLibraryTile != null -> onOpenInLibrary(inLibraryTile)
            isSeries && allEpisodes.isNotEmpty() -> {
                val firstEp = defaultEpisode ?: allEpisodes.first()
                model.startCatalogSeriesQueue(item.imdbId, item.title, yearInt, posterUrl.orEmpty(), allEpisodes, firstEp.season, firstEp.episode, shuffle = false)
            }
            else -> model.playAnyTitle(primaryCanonicalId, item.imdbId, mediaType, item.title, yearInt, defaultEpisode?.season, defaultEpisode?.episode)
        }
    }
    val openPrimarySources: () -> Unit = {
        // Keep ShowDetailScreen mounted behind ExternalSourcesSheet.
        model.openSourcesPicker(primaryCanonicalId, item.imdbId, mediaType, item.title, yearInt, defaultEpisode?.season, defaultEpisode?.episode)
    }

    val listState = rememberLazyListState()
    val heroHeight = 410.dp
    val heroHeightPx = remember(density) { with(density) { heroHeight.toPx() } }
    val collapseFraction by remember {
        derivedStateOf {
            if (listState.firstVisibleItemIndex > 0) 1f
            else (listState.firstVisibleItemScrollOffset / (heroHeightPx * 0.68f)).coerceIn(0f, 1f)
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(canvasColor)
            .clickable(remember { MutableInteractionSource() }, indication = null) {},
    ) {
        LazyColumn(state = listState, modifier = Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 36.dp)) {
            item(key = "show-hero") {
                Box(modifier = Modifier.fillMaxWidth().height(heroHeight)) {
                    if (backdropBitmap != null) {
                        Image(
                            bitmap = backdropBitmap,
                            contentDescription = item.title,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.fillMaxSize().graphicsLayer {
                                val scrollY = if (listState.firstVisibleItemIndex == 0) listState.firstVisibleItemScrollOffset.toFloat() else heroHeightPx
                                translationY = scrollY * 0.42f
                                alpha = (1f - collapseFraction * 0.35f).coerceIn(0.4f, 1f)
                            },
                        )
                    } else {
                        Box(Modifier.fillMaxSize().background(CardBg))
                    }
                    Box(
                        Modifier.fillMaxSize().background(
                            Brush.verticalGradient(
                                0.0f to Bg.copy(alpha = 0.42f),
                                0.32f to Color.Transparent,
                                0.62f to canvasColor.copy(alpha = 0.55f),
                                0.86f to canvasColor.copy(alpha = 0.92f),
                                1.0f to canvasColor,
                            ),
                        ),
                    )
                    Column(
                        modifier = Modifier.align(Alignment.BottomStart).fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        WatchKindPill(if (isSeries) "Show" else "Film")
                        if (logoBitmap != null) {
                            Image(
                                bitmap = logoBitmap,
                                contentDescription = item.title,
                                contentScale = ContentScale.Fit,
                                alignment = Alignment.CenterStart,
                                modifier = Modifier.heightIn(max = 62.dp).widthIn(max = 260.dp),
                            )
                        } else {
                            Text(
                                text = item.title,
                                color = Ink,
                                fontSize = 30.sp,
                                lineHeight = 33.sp,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = (-0.8).sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        val metaParts = buildList {
                            if (year.isNotBlank()) add(year)
                            if (isSeries && seasons.isNotEmpty()) {
                                val realSeasons = seasons.count { it > 0 }.coerceAtLeast(1)
                                add("$realSeasons ${if (realSeasons == 1) "Season" else "Seasons"}")
                            }
                            if (runtime.isNotBlank()) add(runtime)
                            if (rating.isNotBlank()) add("★ $rating")
                        }
                        if (metaParts.isNotEmpty()) {
                            Text(metaParts.joinToString(" · "), color = Ink.copy(alpha = 0.82f), fontSize = 13.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }

            item(key = "show-actions") {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(top = 6.dp, bottom = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    HeroPrimaryButton(
                        text = when {
                            externalPlayBusy -> "Starting…"
                            inLibraryTile != null -> "Open in Library"
                            isSeries && defaultEpisode != null -> "Play ${defaultEpisode.codeLabel}"
                            else -> "Play"
                        },
                        icon = PlayIcon,
                        enabled = !externalPlayBusy,
                        shape = PillShape,
                        onClick = primaryPlayAction,
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                    )
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly, verticalAlignment = Alignment.CenterVertically) {
                        ShowActionGlyph(GlobeIcon, "Sources", openPrimarySources, Modifier.weight(1f))
                        ShowActionGlyph(TvIcon, "Cast", {
                            model.castAnyTitle(primaryCanonicalId, item.imdbId, mediaType, item.title, yearInt, defaultEpisode?.season, defaultEpisode?.episode)
                        }, Modifier.weight(1f))
                        if (isSeries && allEpisodes.isNotEmpty()) {
                            ShowActionGlyph(ShuffleIcon, "Shuffle", {
                                if (!externalPlayBusy) {
                                    model.startCatalogSeriesQueue(
                                        item.imdbId, item.title, yearInt, posterUrl.orEmpty(), allEpisodes,
                                        defaultEpisode?.season ?: 1, defaultEpisode?.episode ?: 1, shuffle = true,
                                    )
                                }
                            }, Modifier.weight(1f))
                        } else {
                            ShowActionGlyph(QueueMusicIcon, "Queue", {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                model.enqueueVideo(VideoQueueItem.fromCatalogMovie(item.imdbId, item.title, yearInt, posterUrl.orEmpty()))
                            }, Modifier.weight(1f))
                        }
                        ShowActionGlyph(SearchIcon, "Relays", onFindOnPearTube, Modifier.weight(1f))
                    }
                    if (description.isNotBlank()) {
                        Text(
                            text = description,
                            color = Ink.copy(alpha = 0.78f),
                            fontSize = 13.5.sp,
                            lineHeight = 20.sp,
                            maxLines = if (expandSynopsis) Int.MAX_VALUE else 3,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable { expandSynopsis = !expandSynopsis },
                        )
                    }
                    if (genres.isNotEmpty()) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            genres.take(4).forEachIndexed { idx, g ->
                                if (idx > 0) Text("·", color = Dim, fontSize = 12.5.sp)
                                Text(g, color = atmosphere.subtleAccent, fontSize = 12.5.sp, fontWeight = FontWeight.Medium, modifier = Modifier.clickable { onSelectGenre(g) })
                            }
                        }
                    }
                    if (cast.isNotEmpty()) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("Starring:", color = Dim, fontSize = 12.sp)
                            cast.take(5).forEachIndexed { idx, actor ->
                                if (idx > 0) Text("·", color = Dim, fontSize = 12.sp)
                                Text(actor, color = Ink.copy(alpha = 0.80f), fontSize = 12.sp, modifier = Modifier.clickable { onSearchCast(actor) })
                            }
                        }
                    }
                }
            }

            if (isSeries && defaultEpisode != null) {
                item(key = "show-up-next") {
                    UpNextSpotlightCard(
                        ep = defaultEpisode,
                        showRuntime = runtime,
                        fallbackBackdrop = backdropBitmap,
                        onPlay = primaryPlayAction,
                        onSources = openPrimarySources,
                        modifier = Modifier.padding(horizontal = 20.dp).padding(bottom = 16.dp),
                    )
                }
            }

            if (isSeries && seasons.isNotEmpty()) {
                item(key = "show-season-header") {
                    Column(modifier = Modifier.fillMaxWidth()) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .cardSurface(PillShape)
                                    .then(if (seasons.size > 1) Modifier.tactilePress { showSeasonSheet = true } else Modifier)
                                    .padding(horizontal = 14.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(if (selectedSeason == 0) "Specials" else "Season $selectedSeason", color = Ink, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                                Text("· ${seasonEpisodes.size}", color = Dim, fontSize = 12.5.sp, fontFamily = FontFamily.Monospace, style = TabularNumStyle)
                                if (seasons.size > 1) Icon(ChevronDownIcon, null, tint = Pearl, modifier = Modifier.size(16.dp))
                            }
                            Spacer(Modifier.weight(1f))
                            Row(
                                modifier = Modifier
                                    .clip(PillShape)
                                    .background(if (hideSpoilers) Pearl else CardBg)
                                    .tactilePress { hideSpoilers = !hideSpoilers }
                                    .padding(horizontal = 12.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(Modifier.size(6.dp).clip(CircleShape).background(if (hideSpoilers) PearlInk else Dim))
                                Text(if (hideSpoilers) "Spoilers hidden" else "Hide spoilers", color = if (hideSpoilers) PearlInk else Dim, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
                            }
                        }
                        HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    }
                }

                itemsIndexed(seasonEpisodes, key = { _, ep -> "show-ep-${ep.season}-${ep.episode}" }) { idx, ep ->
                    val epQueueItem = VideoQueueItem.fromCatalogEpisode(item.imdbId, item.title, yearInt, ep, ep.thumbnail.ifBlank { posterUrl.orEmpty() })
                    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp)) {
                        if (idx > 0) HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                        ScreeningRoomEpisodeCard(
                            ep = ep,
                            showRuntime = runtime,
                            fallbackBackdrop = backdropBitmap,
                            spoilerShield = hideSpoilers && !ep.inLibrary,
                            onPlay = {
                                model.startCatalogSeriesQueue(item.imdbId, item.title, yearInt, posterUrl.orEmpty(), allEpisodes, ep.season, ep.episode, shuffle = false)
                            },
                            onQueue = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                model.enqueueVideo(epQueueItem)
                            },
                            onSources = {
                                model.openSourcesPicker(ep.id, item.imdbId, "series", item.title, yearInt, ep.season, ep.episode)
                            },
                        )
                    }
                }
            }

            if (similarState.second || similarState.first.isNotEmpty()) {
                item(key = "show-similar-titles") {
                    SimilarTitlesShelf(
                        items = similarState.first,
                        loading = similarState.second,
                        onOpenItem = { sim -> model.openCinemaDetail(sim.toCinemaDiscoverItem()) },
                        modifier = Modifier.padding(top = 18.dp),
                    )
                }
            }
        }

        val topBarAlpha = ((collapseFraction - 0.50f) / 0.35f).coerceIn(0f, 1f)
        Row(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .background(canvasColor.copy(alpha = 0.95f * topBarAlpha))
                .statusBarsPadding()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier.size(38.dp).clip(CircleShape).background(Bg.copy(alpha = 0.65f)).semantics { contentDescription = "Back" }.tactilePress(onClick = onDismiss),
                contentAlignment = Alignment.Center,
            ) {
                Icon(BackIcon, null, tint = Ink, modifier = Modifier.size(19.dp))
            }
            Text(item.title, color = Ink.copy(alpha = topBarAlpha), fontSize = 16.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            if (topBarAlpha > 0.65f) {
                Row(
                    modifier = Modifier.clip(PillShape).background(Pearl).tactilePress(enabled = !externalPlayBusy, onClick = primaryPlayAction).padding(horizontal = 14.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(PlayIcon, null, tint = PearlInk, modifier = Modifier.size(14.dp))
                    Text(if (externalPlayBusy) "…" else "Play", color = PearlInk, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }

    if (showSeasonSheet) {
        ModalBottomSheet(
            onDismissRequest = { showSeasonSheet = false },
            modifier = Modifier.statusBarsPadding(),
            containerColor = Bg,
            scrimColor = Bg.copy(alpha = 0.80f),
            dragHandle = null,
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        ) {
            Column(
                modifier = Modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                EngravedSectionHeader("SEASONS", item.title, "${seasons.size} AVAILABLE", Pearl)
                seasons.forEach { seasonNum ->
                    val eps = allEpisodes.filter { it.season == seasonNum }
                    val savedCount = eps.count { it.inLibrary }
                    val isSel = seasonNum == selectedSeason
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(if (isSel) Pearl else CardBg)
                            .tactilePress { selectedSeason = seasonNum; showSeasonSheet = false }
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(if (seasonNum == 0) "Specials" else "Season $seasonNum", color = if (isSel) PearlInk else Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            Text(
                                text = buildString {
                                    append("${eps.size} ${if (eps.size == 1) "episode" else "episodes"}")
                                    if (savedCount > 0) append(" · $savedCount in library")
                                },
                                color = if (isSel) PearlInk.copy(alpha = 0.72f) else Dim,
                                fontSize = 12.sp,
                            )
                        }
                        if (isSel) Icon(CheckIcon, null, tint = PearlInk, modifier = Modifier.size(18.dp))
                    }
                }
            }
        }
    }
}

@Composable
private fun ShowActionGlyph(icon: ImageVector, label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.clip(ControlShape).tactilePress(onClick = onClick).padding(vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(icon, label, tint = Ink, modifier = Modifier.size(20.dp))
        Text(label, color = Dim, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, maxLines = 1)
    }
}

@Composable
private fun UpNextSpotlightCard(
    ep: CatalogEpisode,
    showRuntime: String,
    fallbackBackdrop: ImageBitmap?,
    onPlay: () -> Unit,
    onSources: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val thumbBitmap = rememberExternalBitmap(ep.thumbnail)
    Row(
        modifier = modifier.fillMaxWidth().cardSurface(RoundedCornerShape(16.dp)).tactilePress(onClick = onPlay).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier.width(108.dp).height(62.dp).clip(RoundedCornerShape(9.dp)).background(CardBg).opticalFrame(RoundedCornerShape(9.dp)),
            contentAlignment = Alignment.Center,
        ) {
            (thumbBitmap ?: fallbackBackdrop)?.let { art ->
                Image(art, ep.title, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
            }
            Box(Modifier.size(28.dp).clip(CircleShape).background(Pearl), contentAlignment = Alignment.Center) {
                Icon(PlayIcon, null, tint = PearlInk, modifier = Modifier.size(16.dp))
            }
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("UP NEXT · ${ep.codeLabel}", color = Pearl.copy(alpha = 0.78f), fontSize = 10.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, letterSpacing = 0.9.sp)
            Text(ep.title.ifBlank { "Episode ${ep.episode}" }, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (showRuntime.isNotBlank()) Text(showRuntime, color = Dim, fontSize = 11.5.sp, maxLines = 1)
        }
        Box(modifier = Modifier.clip(PillShape).background(CardBg).tactilePress(onClick = onSources).padding(horizontal = 10.dp, vertical = 6.dp)) {
            Text("Sources", color = Ink, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
        }
    }
}

@Composable
private fun ScreeningRoomEpisodeCard(
    ep: CatalogEpisode,
    showRuntime: String,
    fallbackBackdrop: ImageBitmap?,
    spoilerShield: Boolean,
    onPlay: () -> Unit,
    onQueue: () -> Unit,
    onSources: () -> Unit,
) {
    var revealSpoiler by remember(ep.id, spoilerShield) { mutableStateOf(false) }
    val masked = spoilerShield && !revealSpoiler
    if (!masked) {
        NetflixEpisodeCard(ep, showRuntime, fallbackBackdrop, onPlay, onQueue, onSources)
        return
    }
    val thumbBitmap = rememberExternalBitmap(ep.thumbnail)
    val airDate = remember(ep.released) { formatEpisodeAirDate(ep.released) }
    val metaLine = remember(airDate, showRuntime) { listOf(showRuntime, airDate).filter { it.isNotBlank() }.joinToString(" · ") }
    Column(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onPlay).padding(vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            Box(
                modifier = Modifier.width(146.dp).height(82.dp).clip(RoundedCornerShape(10.dp)).background(CardElevated)
                    .semantics { contentDescription = "Play ${ep.codeLabel}" },
                contentAlignment = Alignment.Center,
            ) {
                (thumbBitmap ?: fallbackBackdrop)?.let { still ->
                    Image(still, ep.title, contentScale = ContentScale.Crop, alpha = if (thumbBitmap != null) 1f else 0.50f, modifier = Modifier.fillMaxSize().blur(16.dp))
                }
                Box(Modifier.fillMaxSize().background(Brush.verticalGradient(0.0f to Color.Transparent, 0.55f to Bg.copy(alpha = 0.25f), 1.0f to Bg.copy(alpha = 0.72f))))
                Box(Modifier.size(34.dp).clip(CircleShape).background(Bg.copy(alpha = 0.62f)).border(1.dp, Pearl.copy(alpha = 0.85f), CircleShape), contentAlignment = Alignment.Center) {
                    Icon(PlayIcon, null, tint = Pearl, modifier = Modifier.size(18.dp))
                }
                DurationOverlayTag(ep.codeLabel, monospace = true, bg = Bg.copy(alpha = 0.80f), modifier = Modifier.align(Alignment.BottomStart).padding(6.dp))
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("${ep.episode}. ${ep.title.ifBlank { "Episode ${ep.episode}" }}", color = Ink, fontSize = 14.5.sp, lineHeight = 19.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (metaLine.isNotBlank()) Text(metaLine, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row(modifier = Modifier.padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.clip(PillShape).background(CardBg).tactilePress(onClick = onSources).padding(horizontal = 10.dp, vertical = 5.dp)) {
                        Text("Sources", color = Ink.copy(alpha = 0.88f), fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                    }
                    Box(Modifier.size(30.dp).clip(CircleShape).background(CardBg).semantics { contentDescription = "Queue ${ep.codeLabel}" }.tactilePress(onClick = onQueue), contentAlignment = Alignment.Center) {
                        Icon(QueueMusicIcon, null, tint = Dim, modifier = Modifier.size(15.dp))
                    }
                }
            }
        }
        if (ep.overview.isNotBlank()) {
            Text(
                text = "Spoiler hidden · Tap to reveal synopsis",
                color = Dim.copy(alpha = 0.72f),
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.clickable { revealSpoiler = true },
            )
        }
    }
}

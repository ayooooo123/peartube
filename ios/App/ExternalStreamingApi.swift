import Foundation

// Wire DTOs and enums live in GeneratedExternalDtos.swift (generated from spec/external-dto.json).
// This file holds PearTube-specific entry/URL resolution extensions and LoopbackApi bindings.

extension ExternalMediaEntryPayload {
    func toMediaEntry(resolveURL: (String) -> String) -> MediaEntry {
        MediaEntry(
            key: key, mediaID: mediaID, title: title, size: size, sha256: sha256, local: local,
            cachedBytes: cachedBytes, isPrivate: isPrivate, locked: locked,
            streamURL: resolveURL(streamUrl), downloadURL: resolveURL(downloadUrl), magnetURL: magnetUrl,
            source: source, seasonNumber: season, episodeNumber: episode, seriesKey: seriesKey,
            baseTitle: baseTitle.isEmpty ? title : baseTitle, year: year, music: music
        )
    }
}

struct ExternalPearTubeHit: Identifiable, Hashable {
    var sourceKind: String
    var entry: MediaEntry?
    var globalHit: ExternalGlobalHit?

    var id: String {
        if let entry { return "\(sourceKind):\(entry.key.isEmpty ? entry.mediaID : entry.key):\(entry.title)" }
        if let globalHit { return "\(sourceKind):\(globalHit.id)" }
        return sourceKind
    }
    var isGlobal: Bool { sourceKind == "peartube-global" || (entry == nil && globalHit != nil) }
    var title: String { entry?.title ?? globalHit?.title ?? "" }
    var size: Double { entry?.size ?? globalHit?.size ?? 0 }
}

private struct ExternalPearTubeHitPayload: Decodable {
    var sourceKind: String
    var entryPayload: ExternalMediaEntryPayload?
    var globalHit: ExternalGlobalHit?
    enum CodingKeys: String, CodingKey { case sourceKind, magnetUrl, streamUrl }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawKind = c.str(.sourceKind)
        sourceKind = !rawKind.isEmpty ? rawKind : (!c.str(.magnetUrl).isEmpty && c.str(.streamUrl).isEmpty ? "peartube-global" : "peartube-library")
        if sourceKind == "peartube-global" {
            do { globalHit = try ExternalGlobalHit(from: decoder) } catch { globalHit = nil }
            entryPayload = nil
        } else {
            do { entryPayload = try ExternalMediaEntryPayload(from: decoder) } catch { entryPayload = nil }
            globalHit = nil
        }
    }

    func toHit(resolveURL: (String) -> String) -> ExternalPearTubeHit? {
        if sourceKind == "peartube-global", let globalHit {
            return ExternalPearTubeHit(sourceKind: sourceKind, entry: nil, globalHit: globalHit)
        }
        return entryPayload.map {
            ExternalPearTubeHit(sourceKind: sourceKind.isEmpty ? "peartube-library" : sourceKind, entry: $0.toMediaEntry(resolveURL: resolveURL), globalHit: nil)
        }
    }
}

private struct ExternalPearTubeHitsPayload: Decodable {
    @Flex<DArr<ExternalMediaEntryPayload>> var library: [ExternalMediaEntryPayload] = []
    @Flex<DArr<ExternalGlobalHit>> var global: [ExternalGlobalHit] = []
}

extension ExternalSearchResult: Decodable {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawPT: ExternalPearTubeHitsPayload? = c.dec(.peartube)
        let rawHits: [ExternalPearTubeHitPayload] = c.arr(.peartubeHits)
        let rawLib = (rawPT?.library ?? []).map { $0.toMediaEntry(resolveURL: { $0 }) }
        let rawGlobal = rawPT?.global ?? []
        let decodedHits = rawHits.compactMap { $0.toHit(resolveURL: { $0 }) }
        let ptHits = ExternalPearTubeHits(
            library: !rawLib.isEmpty ? rawLib : decodedHits.compactMap { $0.isGlobal ? nil : $0.entry },
            global: !rawGlobal.isEmpty ? rawGlobal : decodedHits.compactMap { $0.isGlobal ? $0.globalHit : nil }
        )
        let finalHits = !decodedHits.isEmpty ? decodedHits : Self.synthesizeHits(from: ptHits)
        let cands: [ExternalStreamCandidate] = c.arr(.candidates)
        self.init(
            id: c.str(.id), imdbId: c.str(.imdbId), type: c.str(.type), season: c.int(.season), episode: c.int(.episode),
            query: c.str(.query), peartube: ptHits, peartubeHits: finalHits, candidates: cands,
            counts: c.dec(.counts) ?? Self.synthesizeCounts(peartube: ptHits, hits: finalHits, candidates: cands),
            errors: c.arr(.errors), warnings: c.arr(.warnings), homeRelayConfigured: c.bool(.homeRelayConfigured)
        )
    }

    func resolvingURLs(_ resolveURL: (String) -> String) -> ExternalSearchResult {
        func mapEntry(_ entry: MediaEntry) -> MediaEntry {
            var e = entry; e.streamURL = resolveURL(e.streamURL); e.downloadURL = resolveURL(e.downloadURL); return e
        }
        var out = self
        out.peartube.library = out.peartube.library.map(mapEntry)
        out.peartubeHits = out.peartubeHits.map { var h = $0; h.entry = h.entry.map(mapEntry); return h }
        return out
    }

    static func synthesizeHits(from peartube: ExternalPearTubeHits) -> [ExternalPearTubeHit] {
        peartube.library.map { ExternalPearTubeHit(sourceKind: "peartube-library", entry: $0, globalHit: nil) }
            + peartube.global.map { ExternalPearTubeHit(sourceKind: "peartube-global", entry: nil, globalHit: $0) }
    }

    static func synthesizeCounts(peartube: ExternalPearTubeHits, hits: [ExternalPearTubeHit], candidates: [ExternalStreamCandidate]) -> ExternalSearchCounts {
        ExternalSearchCounts(
            peartube: max(peartube.library.count + peartube.global.count, hits.count),
            p2pMagnets: candidates.filter { $0.sourceKind == "p2p-magnet" }.count,
            externalIndexers: candidates.filter { $0.sourceKind != "p2p-magnet" }.count
        )
    }
}

extension ExternalPlayResult: Decodable {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawKind = c.str(.kind), rawMode = c.str(.mode)
        let resolvedMode = !rawMode.isEmpty ? rawMode : (rawKind.lowercased() == "peartube" ? "peartube" : "external")
        let resolvedKind = !rawKind.isEmpty ? rawKind : (resolvedMode.lowercased() == "peartube" ? "peartube" : "stream")
        let rawToken = c.str(.token), rawStreamToken = c.str(.streamToken)
        let mappedEntry = (c.dec(.entry) as ExternalMediaEntryPayload?)?.toMediaEntry(resolveURL: { $0 })
        let rawCanSaveToPT = c.optBool(.canSaveToPearTube), rawCanSave = c.optBool(.canSave)
        let effectiveSave = rawCanSaveToPT ?? rawCanSave ?? false
        let cleanDirect = c.str(.directUrl).trimmingCharacters(in: .whitespacesAndNewlines)
        let isPT = resolvedMode.lowercased() == "peartube" || resolvedKind.lowercased() == "peartube"
        let hasDirectHTTP = !isPT && (cleanDirect.hasPrefix("https://") || cleanDirect.hasPrefix("http://"))
        let rawStream = c.str(.streamUrl)
        self.init(
            mode: resolvedMode, kind: resolvedKind, source: c.str(.source), entry: mappedEntry,
            token: rawToken.isEmpty ? rawStreamToken : rawToken,
            streamToken: rawStreamToken.isEmpty ? rawToken : rawStreamToken,
            streamUrl: hasDirectHTTP ? cleanDirect : (rawStream.isEmpty ? (mappedEntry?.streamURL ?? "") : rawStream),
            directUrl: hasDirectHTTP ? cleanDirect : "",
            filename: c.str(.filename), sizeBytes: c.dbl(.sizeBytes, 0), provider: c.str(.provider),
            candidate: c.dec(.candidate), candidates: c.arr(.candidates), errors: c.arr(.errors),
            canSaveToPearTube: rawCanSaveToPT ?? effectiveSave, canSave: rawCanSave ?? effectiveSave,
            cached: c.bool(.cached), homeRelayConfigured: c.bool(.homeRelayConfigured)
        )
    }

    func resolvingURLs(_ resolveURL: (String) -> String) -> ExternalPlayResult {
        var out = self
        if var e = out.entry {
            e.streamURL = resolveURL(e.streamURL); e.downloadURL = resolveURL(e.downloadURL); out.entry = e
        }
        let cleanDirect = out.directUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDirectHTTP = !out.isPearTube && (cleanDirect.hasPrefix("https://") || cleanDirect.hasPrefix("http://"))
        out.streamUrl = hasDirectHTTP ? cleanDirect : resolveURL(out.streamUrl.isEmpty ? (out.entry?.streamURL ?? "") : out.streamUrl)
        out.directUrl = hasDirectHTTP ? cleanDirect : ""
        return out
    }
}

// MARK: - Active External Playback & Sheet Target State

struct ActiveExternalPlayback: Equatable {
    var token, id, title: String
    var year: Int?
    var provider: String
    var canSaveToPearTube, homeRelayConfigured: Bool
    var isLocalTorrent = false
}

struct ExternalSourcesRequest: Identifiable, Hashable {
    var id = UUID()
    var mediaId, imdbId: String?
    var type, title: String
    var year, season, episode: Int?
    var query: String?

    var subtitle: String {
        let lead = (season != nil && episode != nil) ? String(format: "S%02dE%02d", season ?? 0, episode ?? 0) : year.map(String.init)
        return [lead, (imdbId?.isEmpty == false ? imdbId : nil)].compactMap { $0 }.joined(separator: " · ")
    }
}

// MARK: - LoopbackApi External Streaming & Catalog Bindings

extension LoopbackApi {
    func getExternalConfig() async throws -> ExternalStreamingConfig {
        try await getJSON("v1/external/config", timeout: 15)
    }

    func updateExternalConfig(_ patch: [String: Any]) async throws -> ExternalStreamingConfig {
        try await putJSON("v1/external/config", body: patch, timeout: 20)
    }

    func testExternal(kind: String, id: String? = nil, config: [String: Any]? = nil) async throws -> ExternalTestResult {
        var payload = nonEmptyPayload([("kind", kind), ("id", id)])
        if let config, !config.isEmpty { payload["config"] = config }
        return try await postJSON("v1/external/test", body: payload, timeout: 20)
    }

    func searchExternalStreams(
        id: String? = nil, imdbId: String? = nil, type: String? = nil, title: String? = nil,
        year: Int? = nil, season: Int? = nil, episode: Int? = nil, query: String? = nil
    ) async throws -> ExternalSearchResult {
        let req = ExternalSearchRequest(query: query, id: id, imdbId: imdbId, type: type, season: season, episode: episode, title: title, year: year)
        return (try await postJSON("v1/external/search", body: req.toPayload(), timeout: 25) as ExternalSearchResult).resolvingURLs(resolveStreamURL)
    }

    func playExternal(
        id: String? = nil, imdbId: String? = nil, type: String? = nil, title: String? = nil,
        year: Int? = nil, season: Int? = nil, episode: Int? = nil, query: String? = nil,
        preferExternal: Bool = false, candidateId: String? = nil
    ) async throws -> ExternalPlayResult {
        var payload = ExternalSearchRequest(query: query, id: id, imdbId: imdbId, type: type, season: season, episode: episode, title: title, year: year).toPayload()
        if preferExternal { payload["preferExternal"] = true }
        if let candidateId, !candidateId.isEmpty { payload["candidateId"] = candidateId }
        return (try await postJSON("v1/external/play", body: payload, timeout: 45) as ExternalPlayResult).resolvingURLs(resolveStreamURL)
    }

    func prewarmExternal(
        id: String? = nil, imdbId: String? = nil, type: String = "movie", title: String? = nil,
        year: Int? = nil, season: Int? = nil, episode: Int? = nil
    ) async {
        let payload = ExternalSearchRequest(id: id, imdbId: imdbId, type: type, season: season, episode: episode, title: title, year: year).toPayload()
        do { _ = try await requestRaw(method: "POST", path: "v1/external/prewarm", body: payload, timeout: 30) } catch {}
    }

    func resolveExternalCandidate(candidateId: String) async throws -> ExternalPlayResult {
        (try await postJSON("v1/external/resolve", body: ["candidateId": candidateId], timeout: 45) as ExternalPlayResult).resolvingURLs(resolveStreamURL)
    }

    func saveExternalStream(
        token: String? = nil, streamToken: String? = nil, candidateId: String? = nil,
        id: String? = nil, title: String? = nil, year: Int? = nil, target: String? = nil
    ) async throws -> ExternalSaveResult {
        let req = ExternalSaveRequest(token: token, streamToken: streamToken, candidateId: candidateId, id: id, title: title, year: year, target: target)
        return try await postJSON("v1/external/save", body: req.toPayload(), timeout: 30)
    }

    func browseCatalog(type: String = "movie", list: String = "top", genre: String? = nil, query: String? = nil, skip: Int = 0) async throws -> CatalogBrowseResult {
        var queryItems = [URLQueryItem(name: "type", value: type), URLQueryItem(name: "list", value: list)]
        if let g = genre?.trimmingCharacters(in: .whitespacesAndNewlines), !g.isEmpty { queryItems.append(URLQueryItem(name: "genre", value: g)) }
        if let q = query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty { queryItems.append(URLQueryItem(name: "q", value: q)) }
        if skip > 0 { queryItems.append(URLQueryItem(name: "skip", value: String(skip))) }
        return try await getJSON("v1/catalog/browse", queryItems: queryItems, timeout: 20)
    }

    func similarCatalog(imdbId: String, type: String? = nil, skip: Int = 0, limit: Int = 24) async throws -> CatalogBrowseResult {
        let clean = imdbId
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "imdb:", with: "", options: [.anchored, .caseInsensitive])
            .split(separator: ":").first.map(String.init) ?? ""
        var queryItems: [URLQueryItem] = []
        if let t = type?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            queryItems.append(URLQueryItem(name: "type", value: t.lowercased() == "series" ? "series" : "movie"))
        }
        if skip > 0 { queryItems.append(URLQueryItem(name: "skip", value: String(skip))) }
        if limit > 0 && limit != 24 { queryItems.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await getJSON("v1/catalog/similar", queryItems: queryItems, percentEncodedTail: percentEncodePathSegment(clean), timeout: 20)
    }

    func catalogTitleDetail(imdbId: String, type: String? = nil) async throws -> CatalogTitleDetail {
        var queryItems: [URLQueryItem] = []
        if let type, !type.isEmpty { queryItems.append(URLQueryItem(name: "type", value: type)) }
        return try await getJSON("v1/catalog/title", queryItems: queryItems, percentEncodedTail: percentEncodePathSegment(imdbId), timeout: 20)
    }
}

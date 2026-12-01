import Foundation

private let songFeatParenRegex = try? NSRegularExpression(
    pattern: #"\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\b[^\)\]]*[\)\]]"#,
    options: [.caseInsensitive]
)

private let songFeatTailRegex = try? NSRegularExpression(
    pattern: #"\s+(?:feat\.?|ft\.?|featuring)\b.*$"#,
    options: [.caseInsensitive]
)

private func normalizeCanonicalSongTitle(_ title: String) -> String {
    var stripped = title
    if let parenRegex = songFeatParenRegex {
        let range = NSRange(stripped.startIndex..<stripped.endIndex, in: stripped)
        stripped = parenRegex.stringByReplacingMatches(in: stripped, range: range, withTemplate: "")
    }
    if let tailRegex = songFeatTailRegex {
        let range = NSRange(stripped.startIndex..<stripped.endIndex, in: stripped)
        stripped = tailRegex.stringByReplacingMatches(in: stripped, range: range, withTemplate: "")
    }
    stripped = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
    return CatalogText.fold(stripped.isEmpty ? title : stripped)
}

/// Canonical cross-source song identity matching Android's `LikedSongsStore.kt`.
/// Strips `(feat. ...)`, `[ft. ...]`, and trailing `feat.` credits so streamed tracks and
/// local/swarm library copies unify seamlessly.
func canonicalSongId(
    title: String,
    artist: String,
    album: String = "",
    entryKey: String = "",
    externalVideoId: String = ""
) -> String {
    let normArtist = CatalogText.fold(artist)
    let normTitle = normalizeCanonicalSongTitle(title)
    if !normArtist.isEmpty && !normTitle.isEmpty {
        return "sig:\(normArtist)|\(normTitle)"
    }
    let cleanVid = externalVideoId.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanVid.isEmpty {
        return "vid:\(cleanVid)"
    }
    let cleanKey = entryKey.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanKey.isEmpty {
        return "key:\(cleanKey)"
    }
    if !normTitle.isEmpty {
        let normAlbum = CatalogText.fold(album)
        return normAlbum.isEmpty ? "title:\(normTitle)" : "title:\(normTitle)|\(normAlbum)"
    }
    return ""
}

struct SavedSongRecord: Identifiable, Hashable, Codable {
    var id: String
    var title: String
    var artist: String
    var album: String
    var albumKey: String
    var entryKey: String
    var artUrl: String
    var externalVideoId: String
    var externalUrl: String
    var externalSource: String
    var hue: Int
    var seed: UInt32
    var timestampMs: Double
    var playCount: Int

    var monogramText: String {
        CatalogText.monogram(album.isEmpty ? title : album)
    }

    var isExternalOnly: Bool {
        entryKey.isEmpty || entryKey.hasPrefix("disc:") || entryKey.hasPrefix("ext:")
    }

    init(
        id: String,
        title: String,
        artist: String,
        album: String = "",
        albumKey: String = "",
        entryKey: String = "",
        artUrl: String = "",
        externalVideoId: String = "",
        externalUrl: String = "",
        externalSource: String = "",
        hue: Int = 0,
        seed: UInt32 = 0,
        timestampMs: Double = Date().timeIntervalSince1970 * 1000,
        playCount: Int = 1
    ) {
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.albumKey = albumKey
        self.entryKey = entryKey
        self.artUrl = artUrl
        self.externalVideoId = externalVideoId
        self.externalUrl = externalUrl
        self.externalSource = externalSource
        if seed != 0 {
            self.seed = seed
            self.hue = hue
        } else {
            let computed = CatalogText.sleeveHash("\(artist)|\(album)|\(title)|\(id)")
            self.seed = computed
            self.hue = Int(computed % 360)
        }
        self.timestampMs = timestampMs
        self.playCount = max(1, playCount)
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, artist, album, albumKey, entryKey, artUrl
        case externalVideoId, externalUrl, externalSource
        case hue, seed, timestampMs, playCount
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedTitle = (try c.decodeIfPresent(String.self, forKey: .title) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let decodedArtist = (try c.decodeIfPresent(String.self, forKey: .artist) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let decodedAlbum = (try c.decodeIfPresent(String.self, forKey: .album) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let decodedEntryKey = (try c.decodeIfPresent(String.self, forKey: .entryKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let decodedVid = (try c.decodeIfPresent(String.self, forKey: .externalVideoId) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawId = (try c.decodeIfPresent(String.self, forKey: .id) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedId = rawId.isEmpty
            ? canonicalSongId(title: decodedTitle, artist: decodedArtist, album: decodedAlbum, entryKey: decodedEntryKey, externalVideoId: decodedVid)
            : rawId
        let rawSeed = try c.decodeIfPresent(UInt32.self, forKey: .seed) ?? 0
        let computedSeed = rawSeed != 0 ? rawSeed : CatalogText.sleeveHash("\(decodedArtist)|\(decodedAlbum)|\(decodedTitle)|\(resolvedId)")
        let rawHue = try c.decodeIfPresent(Int.self, forKey: .hue) ?? Int(computedSeed % 360)

        self.id = resolvedId
        self.title = decodedTitle
        self.artist = decodedArtist
        self.album = decodedAlbum
        self.albumKey = (try c.decodeIfPresent(String.self, forKey: .albumKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        self.entryKey = decodedEntryKey
        self.artUrl = (try c.decodeIfPresent(String.self, forKey: .artUrl) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        self.externalVideoId = decodedVid
        self.externalUrl = (try c.decodeIfPresent(String.self, forKey: .externalUrl) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        self.externalSource = (try c.decodeIfPresent(String.self, forKey: .externalSource) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        self.seed = computedSeed
        self.hue = rawHue
        self.timestampMs = try c.decodeIfPresent(Double.self, forKey: .timestampMs) ?? 0
        self.playCount = max(1, try c.decodeIfPresent(Int.self, forKey: .playCount) ?? 1)
    }

    /// Resolves to the highest-priority library copy when present in `catalog`, preferring
    /// saved-on-device non-YouTube copies over streamed or YouTube copies.
    func resolvePlayableTrack(in catalog: LibraryCatalog) -> TrackRow? {
        if !entryKey.isEmpty,
           !entryKey.hasPrefix("disc:"),
           !entryKey.hasPrefix("ext:"),
           let exact = catalog.tracks.first(where: { $0.entry.key == entryKey && $0.entry.playable }) {
            return exact.withFallbackArt(artUrl)
        }
        let targetArtist = CatalogText.fold(artist)
        let targetTitle = normalizeCanonicalSongTitle(title)
        guard !targetArtist.isEmpty, !targetTitle.isEmpty else { return nil }
        let matches = catalog.tracks.filter { row in
            row.entry.playable
                && CatalogText.fold(row.artist) == targetArtist
                && normalizeCanonicalSongTitle(row.title) == targetTitle
        }
        let best = matches.sorted { a, b in
            if a.entry.saved != b.entry.saved { return a.entry.saved }
            if a.entry.isYouTube != b.entry.isYouTube { return !a.entry.isYouTube }
            return a.entry.size > b.entry.size
        }.first
        return best?.withFallbackArt(artUrl)
    }

    /// Returns whether any copy of this song currently exists in the user's synced library.
    func isInLibrary(catalog: LibraryCatalog) -> Bool {
        resolvePlayableTrack(in: catalog) != nil
    }

    /// Builds a `SourceCandidate` for on-demand stream resolution when no local copy exists.
    func toSourceCandidate() -> (candidate: SourceCandidate, source: MediaSourceKind)? {
        let lowerSrc = externalSource.lowercased()
        let kind: MediaSourceKind = lowerSrc == "soundcloud" ? .soundcloud : .youtube
        let resolvedURL: String = {
            if !externalUrl.isEmpty { return externalUrl }
            if !externalVideoId.isEmpty { return "https://www.youtube.com/watch?v=\(externalVideoId)" }
            return ""
        }()
        guard !resolvedURL.isEmpty else { return nil }
        var candidate = SourceCandidate(
            source: kind.rawValue,
            title: title,
            url: resolvedURL,
            artist: artist.isEmpty ? nil : artist,
            channel: artist.isEmpty ? nil : artist,
            length: nil,
            thumbnail: artUrl.isEmpty ? nil : artUrl
        )
        if !externalVideoId.isEmpty {
            candidate.videoId = externalVideoId
        }
        candidate.album = album.isEmpty ? nil : album
        return (candidate, kind)
    }

    static func fromTrackRow(_ row: TrackRow, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> SavedSongRecord? {
        let id = canonicalSongId(
            title: row.title,
            artist: row.artist,
            album: row.albumTitle,
            entryKey: row.entry.key,
            externalVideoId: row.externalVideoId
        )
        let cleanTitle = row.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, !cleanTitle.isEmpty else { return nil }
        let isExt = row.entry.key.hasPrefix("disc:") || row.entry.key.hasPrefix("ext:")
        return SavedSongRecord(
            id: id,
            title: cleanTitle,
            artist: row.artist.trimmingCharacters(in: .whitespacesAndNewlines),
            album: row.albumTitle.trimmingCharacters(in: .whitespacesAndNewlines),
            albumKey: isExt ? "" : row.albumKey.trimmingCharacters(in: .whitespacesAndNewlines),
            entryKey: isExt ? "" : row.entry.key.trimmingCharacters(in: .whitespacesAndNewlines),
            artUrl: row.artURL.trimmingCharacters(in: .whitespacesAndNewlines),
            externalVideoId: row.externalVideoId.trimmingCharacters(in: .whitespacesAndNewlines),
            externalUrl: row.externalURL.trimmingCharacters(in: .whitespacesAndNewlines),
            externalSource: row.externalSource.trimmingCharacters(in: .whitespacesAndNewlines),
            hue: row.hue,
            seed: row.seed,
            timestampMs: nowMs,
            playCount: 1
        )
    }

    static func fromCandidate(
        _ candidate: SourceCandidate,
        source: MediaSourceKind,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> SavedSongRecord? {
        let cleanTitle = candidate.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtist = candidate.displayAuthor.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanAlbum = (candidate.album ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanVid = (candidate.videoId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let id = canonicalSongId(
            title: cleanTitle,
            artist: cleanArtist,
            album: cleanAlbum,
            entryKey: "disc:\(source.rawValue):\(candidate.id)",
            externalVideoId: cleanVid
        )
        guard !id.isEmpty, !cleanTitle.isEmpty else { return nil }
        let url: String = {
            if let raw = candidate.url?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
                return raw
            }
            if source == .youtube && !cleanVid.isEmpty {
                return "https://www.youtube.com/watch?v=\(cleanVid)"
            }
            return ""
        }()
        let seed = CatalogText.sleeveHash("\(cleanArtist)|\(cleanAlbum)|\(cleanTitle)|\(id)")
        return SavedSongRecord(
            id: id,
            title: cleanTitle,
            artist: cleanArtist,
            album: cleanAlbum,
            albumKey: "",
            entryKey: "",
            artUrl: (candidate.thumbnail ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            externalVideoId: cleanVid,
            externalUrl: url,
            externalSource: source.rawValue,
            hue: Int(seed % 360),
            seed: seed,
            timestampMs: nowMs,
            playCount: 1
        )
    }
}

/// Pure immutable operations on liked songs and recent plays, shared by UI and unit tests.
enum SongCollectionReducer {
    static func toggleLiked(
        current: [SavedSongRecord],
        record: SavedSongRecord,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> (items: [SavedSongRecord], liked: Bool) {
        if current.contains(where: { $0.id == record.id }) {
            return (current.filter { $0.id != record.id }, false)
        }
        var fresh = record
        fresh.timestampMs = nowMs
        return ([fresh] + current, true)
    }

    static func restoreLiked(
        current: [SavedSongRecord],
        record: SavedSongRecord
    ) -> [SavedSongRecord] {
        if current.contains(where: { $0.id == record.id }) { return current }
        return ([record] + current).sorted { $0.timestampMs > $1.timestampMs }
    }

    static func recordRecent(
        current: [SavedSongRecord],
        record: SavedSongRecord,
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        maxItems: Int = 36
    ) -> [SavedSongRecord] {
        let prev = current.first { $0.id == record.id }
        let merged = SavedSongRecord(
            id: record.id,
            title: record.title,
            artist: record.artist.isEmpty ? (prev?.artist ?? "") : record.artist,
            album: record.album.isEmpty ? (prev?.album ?? "") : record.album,
            albumKey: record.albumKey.isEmpty ? (prev?.albumKey ?? "") : record.albumKey,
            entryKey: record.entryKey.isEmpty ? (prev?.entryKey ?? "") : record.entryKey,
            artUrl: record.artUrl.isEmpty ? (prev?.artUrl ?? "") : record.artUrl,
            externalVideoId: record.externalVideoId.isEmpty ? (prev?.externalVideoId ?? "") : record.externalVideoId,
            externalUrl: record.externalUrl.isEmpty ? (prev?.externalUrl ?? "") : record.externalUrl,
            externalSource: record.externalSource.isEmpty ? (prev?.externalSource ?? "") : record.externalSource,
            hue: record.hue,
            seed: record.seed,
            timestampMs: nowMs,
            playCount: (prev?.playCount ?? 0) + 1
        )
        let deduped = [merged] + current.filter { $0.id != record.id }
        return Array(deduped.prefix(maxItems))
    }
}

/// Atomic JSON persistence store for `liked-songs.json` and `recent-songs.json` inside `dataDir`.
final class SongCollectionStore {
    private struct Envelope: Codable {
        var version: Int = 1
        var items: [SavedSongRecord]
    }

    let fileURL: URL

    init(directory: URL, filename: String) {
        self.fileURL = directory.appendingPathComponent(filename)
    }

    func load() -> [SavedSongRecord] {
        guard let data = try? Data(contentsOf: fileURL) else { return [] }
        let decoder = JSONDecoder()
        let rawItems: [SavedSongRecord]
        if let envelope = try? decoder.decode(Envelope.self, from: data) {
            rawItems = envelope.items
        } else if let direct = try? decoder.decode([SavedSongRecord].self, from: data) {
            rawItems = direct
        } else {
            return []
        }
        var seen = Set<String>()
        var out: [SavedSongRecord] = []
        for item in rawItems {
            guard !item.id.isEmpty, !item.title.isEmpty else { continue }
            if seen.insert(item.id).inserted {
                out.append(item)
            }
        }
        return out
    }

    func save(_ items: [SavedSongRecord]) {
        do {
            let dir = fileURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(Envelope(version: 1, items: items))
            try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            // Non-fatal persistence failure; in-memory collection remains intact.
        }
    }
}

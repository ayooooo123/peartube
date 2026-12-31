import Foundation
import os

enum CatalogText {
    private static let log = Logger(subsystem: "com.peartube.app", category: "CatalogText")
    private static let smallWords: Set<String> = ["a", "an", "the", "of", "and", "in", "on", "to", "for", "le", "la", "les", "de", "der", "die", "das"]

    private static func compileRegex(_ pattern: String, options: NSRegularExpression.Options = []) -> NSRegularExpression? {
        do { return try NSRegularExpression(pattern: pattern, options: options) }
        catch { log.error("Invalid regex \(pattern, privacy: .public): \(error.localizedDescription, privacy: .public)"); return nil }
    }

    private static func isAccentBase(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        return (v >= 0x0041 && v <= 0x005A) || (v >= 0x0061 && v <= 0x007A)
            || (v >= 0x00C0 && v <= 0x024F) || (v >= 0x1E00 && v <= 0x1EFF)
            || (v >= 0x2C60 && v <= 0x2C7F) || (v >= 0xA720 && v <= 0xA7FF)
            || (v >= 0x0370 && v <= 0x03FF) || (v >= 0x1F00 && v <= 0x1FFF)
    }

    private static func isLetterOrNumber(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
             .decimalNumber, .letterNumber, .otherNumber: return true
        default: return false
        }
    }

    private static func isLetterNumberOrMark(_ scalar: Unicode.Scalar) -> Bool {
        if isLetterOrNumber(scalar) { return true }
        switch scalar.properties.generalCategory {
        case .nonspacingMark, .spacingMark, .enclosingMark: return true
        default: return false
        }
    }

    static func fold(_ raw: String) -> String {
        var stripped = String.UnicodeScalarView()
        var lastBase: Unicode.Scalar?
        for scalar in raw.lowercased().decomposedStringWithCompatibilityMapping.unicodeScalars {
            if scalar.value >= 0x0300 && scalar.value <= 0x036F {
                if let base = lastBase, isAccentBase(base) { continue }
                stripped.append(scalar)
            } else {
                let mapped: Unicode.Scalar = scalar.value == 0x0131 ? "i" : (scalar.value == 0x03C2 ? "σ" : scalar)
                stripped.append(mapped)
                lastBase = mapped
            }
        }
        var out = ""
        var pendingSpace = false
        for scalar in stripped {
            if isLetterNumberOrMark(scalar) {
                if pendingSpace && !out.isEmpty { out.append(" ") }
                pendingSpace = false
                out.unicodeScalars.append(scalar)
            } else {
                pendingSpace = true
            }
        }
        return out
    }

    static func sleeveHash(_ s: String) -> UInt32 {
        var x: UInt32 = 2166136261
        for unit in s.utf16 { x = (x ^ UInt32(unit)) &* 16777619 }
        x ^= x >> 16; x = x &* 0x85EBCA6B; x ^= x >> 13; x = x &* 0xC2B2AE35
        return x ^ (x >> 16)
    }

    static func monogram(_ name: String) -> String {
        let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "·:/-"))
        let words = name.components(separatedBy: separators).filter { !$0.isEmpty }
        let big = words.filter { !smallWords.contains($0.lowercased()) }
        var letters: [String] = []
        for word in (big.isEmpty ? words : big) {
            guard let first = word.first, first.unicodeScalars.contains(where: isLetterOrNumber) else { continue }
            letters.append(String(first))
            if letters.count == 2 { break }
        }
        let joined = letters.joined()
        return (joined.isEmpty ? "♪" : joined).uppercased()
    }

    static func trackName(_ entry: MediaEntry) -> String {
        if let t = entry.music?.title, !t.isEmpty { return t }
        if let tail = entry.mediaID.split(separator: ":").last, !tail.isEmpty { return String(tail).uppercased() }
        return entry.title.isEmpty ? "Track" : entry.title
    }

    static func trackNumber(_ entry: MediaEntry) -> String {
        guard let s = entry.seasonNumber, let e = entry.episodeNumber else { return "" }
        return "\(s > 1 ? "\(s)-" : "")\(String(format: "%02d", e))"
    }

    struct IMDbMatch { let imdb: String; let season: Int?; let episode: Int? }

    private static let imdbRegex = compileRegex("^imdb:(tt[0-9]+)(?::s([0-9]+)e([0-9]+))?$")
    private static let trailingEpisodeRegex = compileRegex("\\s+S[0-9]+E[0-9]+$", options: .caseInsensitive)

    static func matchIMDb(_ mediaID: String) -> IMDbMatch? {
        guard let imdbRegex,
              let m = imdbRegex.firstMatch(in: mediaID, range: NSRange(mediaID.startIndex..<mediaID.endIndex, in: mediaID)),
              let r1 = Range(m.range(at: 1), in: mediaID) else { return nil }
        return IMDbMatch(
            imdb: String(mediaID[r1]),
            season: Range(m.range(at: 2), in: mediaID).flatMap { Int(mediaID[$0]) },
            episode: Range(m.range(at: 3), in: mediaID).flatMap { Int(mediaID[$0]) }
        )
    }

    static func stripTrailingEpisode(_ title: String) -> String {
        guard let trailingEpisodeRegex else { return title }
        return trailingEpisodeRegex.stringByReplacingMatches(in: title, range: NSRange(title.startIndex..<title.endIndex, in: title), withTemplate: "")
    }
}

enum TileKind: String, Hashable { case movie, show, album, clip }

struct TileItem: Identifiable, Hashable {
    var entry: MediaEntry
    var season: Int?
    var episode: Int?
    var copies: Int = 1
    var alts: [MediaEntry] = []
    var id: String { entry.key }
}

struct LibraryTile: Identifiable, Hashable {
    var key: String
    var kind: TileKind
    var imdb: String?
    var title: String
    var artist: String = ""
    var album: String = ""
    var releases: Int = 1
    var keys: [String] = []
    var items: [TileItem]
    var saved: Int = 0
    var partial: Bool = false
    var seed: UInt32 = 0
    var hue: Int = 0

    var id: String { key }
    var displayName: String { kind == .album && !album.isEmpty ? album : title }
    var firstEntry: MediaEntry? { items.first?.entry }
    var totalSize: Double { items.reduce(0) { $0 + $1.entry.size } }
    var discCount: Int { Set(items.compactMap(\.season)).count }
    var seasonCount: Int { Set(items.compactMap(\.season)).count }
    var isFullySaved: Bool { !items.isEmpty && saved == items.count }
    var isAllYouTube: Bool { !items.isEmpty && items.allSatisfy { $0.entry.isYouTube } }
    var monogramText: String { CatalogText.monogram(kind == .album ? album : title) }
    var year: String? { items.first?.entry.year }

    var lineText: String {
        let n = items.count
        switch kind {
        case .show:
            let seasons = seasonCount
            return (seasons > 1 ? "\(plural(seasons, "season", "seasons")) · " : "") + plural(n, "episode", "episodes")
        case .album:
            let discs = discCount
            let tracksPart = (discs > 1 ? "\(plural(discs, "disc", "discs")) · " : "") + plural(n, "track", "tracks")
            return totalSize > 0 ? "\(tracksPart) · \(bytes(totalSize))" : tracksPart
        case .movie: return "Movie · \(n > 1 ? "\(n) versions" : bytes(firstEntry?.size ?? 0))"
        case .clip: return "Clip · \(n > 1 ? "\(n) versions" : bytes(firstEntry?.size ?? 0))"
        }
    }

    var stateLabel: String {
        if isFullySaved { return "Saved here" }
        if saved > 0 || partial {
            switch kind {
            case .show: return "\(saved) saved here"
            case .album: return "\(saved) of \(items.count) saved here"
            case .movie, .clip: return "Partly saved"
            }
        }
        return "On the network"
    }
}

struct TrackRow: Identifiable, Hashable {
    let entry: MediaEntry
    let albumKey: String
    let albumTitle: String
    let artist: String
    let title: String
    let number: String
    let disc: Int
    let track: Int
    let hue: Int
    let seed: UInt32
    let monogramText: String
    let copies: Int
    let alts: [MediaEntry]
    let artURL: String
    let externalURL: String
    let externalSource: String
    let externalVideoId: String

    init(
        entry: MediaEntry, albumKey: String, albumTitle: String, artist: String, title: String,
        number: String, disc: Int, track: Int, hue: Int, seed: UInt32, monogramText: String,
        copies: Int, alts: [MediaEntry], artURL: String = "", externalURL: String = "",
        externalSource: String = "", externalVideoId: String = ""
    ) {
        self.entry = entry; self.albumKey = albumKey; self.albumTitle = albumTitle; self.artist = artist
        self.title = title; self.number = number; self.disc = disc; self.track = track
        self.hue = hue; self.seed = seed; self.monogramText = monogramText; self.copies = copies
        self.alts = alts; self.artURL = artURL; self.externalURL = externalURL
        self.externalSource = externalSource; self.externalVideoId = externalVideoId
    }

    func withFallbackArt(_ fallbackArt: String) -> TrackRow {
        guard artURL.isEmpty, !fallbackArt.isEmpty else { return self }
        return TrackRow(
            entry: entry, albumKey: albumKey, albumTitle: albumTitle, artist: artist, title: title,
            number: number, disc: disc, track: track, hue: hue, seed: seed, monogramText: monogramText,
            copies: copies, alts: alts, artURL: fallbackArt, externalURL: externalURL,
            externalSource: externalSource, externalVideoId: externalVideoId
        )
    }

    var id: String { entry.key }
    var displayArtist: String { artist.isEmpty ? "Unknown artist" : artist }
    var qualityRank: Int? { entry.isYouTube ? 128 : nil }
}

struct ArtistGroup: Identifiable, Hashable {
    let id: String
    let name: String
    let albums: [LibraryTile]
    let tracks: [TrackRow]
}

enum TrackSortField: String, CaseIterable, Identifiable {
    case library = "Library order", title = "Title", artist = "Artist", album = "Album", quality = "Quality", size = "Size"
    var id: String { rawValue }
}

struct LibrarySearchResults {
    let albums: [LibraryTile]
    let tracks: [TrackRow]
    let moviesAndSeries: [LibraryTile]
    let clips: [LibraryTile]
    var isEmpty: Bool { albums.isEmpty && tracks.isEmpty && moviesAndSeries.isEmpty && clips.isEmpty }
}

struct LibraryCatalog {
    static let empty = LibraryCatalog(tiles: [], albums: [], movies: [], series: [], clips: [], artists: [], tracks: [])

    let tiles: [LibraryTile]
    let albums: [LibraryTile]
    let movies: [LibraryTile]
    let series: [LibraryTile]
    let clips: [LibraryTile]
    let artists: [ArtistGroup]
    let tracks: [TrackRow]

    private final class Kept {
        var moviesAndSeries: [LibraryTile]?
        var allVideos: [LibraryTile]?
        var songs: (keys: Set<String>, signatures: Set<String>)?
    }
    private let kept = Kept()

    var moviesAndSeries: [LibraryTile] {
        if let sorted = kept.moviesAndSeries { return sorted }
        let sorted = (movies + series).sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        kept.moviesAndSeries = sorted; return sorted
    }

    var allVideos: [LibraryTile] {
        if let sorted = kept.allVideos { return sorted }
        let sorted = (movies + series + clips).sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        kept.allVideos = sorted; return sorted
    }

    private var songs: (keys: Set<String>, signatures: Set<String>) {
        if let songs = kept.songs { return songs }
        let songs = (Set(tracks.map(\.entry.key)), Set(tracks.map { "\(CatalogText.fold($0.artist))|\(CatalogText.fold($0.title))" }))
        kept.songs = songs; return songs
    }

    func hasSong(_ song: SavedSongRecord) -> Bool {
        if !song.entryKey.isEmpty && songs.keys.contains(song.entryKey) { return true }
        let sig = "\(CatalogText.fold(song.artist))|\(CatalogText.fold(song.title))"
        return sig != "|" && songs.signatures.contains(sig)
    }

    func tile(forKey key: String) -> LibraryTile? { tiles.first { $0.key == key } }
    func artist(named name: String) -> ArtistGroup? { let f = CatalogText.fold(name); return artists.first { $0.id == f } }
    func trackRow(forKey key: String) -> TrackRow? { tracks.first { $0.entry.key == key } }
    func tracks(forAlbum tile: LibraryTile) -> [TrackRow] { Self.albumTracks(for: tile) }

    private static func albumTracks(for tile: LibraryTile) -> [TrackRow] {
        let albumTitle = tile.album.isEmpty ? tile.title : tile.album
        return tile.items.map { item in
            TrackRow(
                entry: item.entry, albumKey: tile.key, albumTitle: albumTitle,
                artist: item.entry.music?.artist ?? tile.artist,
                title: CatalogText.trackName(item.entry), number: CatalogText.trackNumber(item.entry),
                disc: item.season ?? 1, track: item.episode ?? 0,
                hue: tile.hue, seed: tile.seed, monogramText: tile.monogramText,
                copies: item.copies, alts: item.alts
            )
        }
    }

    func sortedTracks(filter: String, sortBy: TrackSortField, ascending: Bool, savedOnly: Bool) -> [TrackRow] {
        let q = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        let filtered = tracks.filter { row in
            if savedOnly && !row.entry.saved { return false }
            if q.isEmpty { return true }
            return row.title.localizedCaseInsensitiveContains(q) || row.artist.localizedCaseInsensitiveContains(q) || row.albumTitle.localizedCaseInsensitiveContains(q)
        }
        func cmpDir(_ cmp: ComparisonResult) -> Bool { ascending ? cmp == .orderedAscending : cmp == .orderedDescending }
        func tieBreak(_ a: TrackRow, _ b: TrackRow) -> Bool {
            let cmp = a.title.localizedCaseInsensitiveCompare(b.title)
            return cmp != .orderedSame ? cmp == .orderedAscending : a.entry.key < b.entry.key
        }
        func compareNonEmpty(_ aVal: String, _ bVal: String, onTie: () -> Bool) -> Bool {
            if aVal.isEmpty != bVal.isEmpty { return !aVal.isEmpty }
            let cmp = aVal.localizedCaseInsensitiveCompare(bVal)
            return cmp == .orderedSame ? onTie() : cmpDir(cmp)
        }

        return filtered.sorted { a, b in
            switch sortBy {
            case .library:
                return compareNonEmpty(a.artist, b.artist) {
                    let albumCmp = a.albumTitle.localizedCaseInsensitiveCompare(b.albumTitle)
                    if albumCmp != .orderedSame { return cmpDir(albumCmp) }
                    if a.disc != b.disc { return ascending ? a.disc < b.disc : a.disc > b.disc }
                    if a.track != b.track { return ascending ? a.track < b.track : a.track > b.track }
                    return tieBreak(a, b)
                }
            case .title: return compareNonEmpty(a.title, b.title) { tieBreak(a, b) }
            case .artist: return compareNonEmpty(a.artist, b.artist) { tieBreak(a, b) }
            case .album:
                return compareNonEmpty(a.albumTitle, b.albumTitle) {
                    if a.disc != b.disc { return a.disc < b.disc }
                    if a.track != b.track { return a.track < b.track }
                    return tieBreak(a, b)
                }
            case .quality:
                switch (a.qualityRank, b.qualityRank) {
                case (nil, nil): return tieBreak(a, b)
                case (nil, _): return false
                case (_, nil): return true
                case (let aq?, let bq?): return aq == bq ? tieBreak(a, b) : (ascending ? aq < bq : aq > bq)
                }
            case .size:
                if (a.entry.size > 0) != (b.entry.size > 0) { return a.entry.size > 0 }
                return a.entry.size == b.entry.size ? tieBreak(a, b) : (ascending ? a.entry.size < b.entry.size : a.entry.size > b.entry.size)
            }
        }
    }

    func search(_ rawQuery: String) -> LibrarySearchResults {
        let q = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return LibrarySearchResults(albums: [], tracks: [], moviesAndSeries: [], clips: []) }
        let words = CatalogText.fold(q).split(separator: " ").map(String.init)
        func matches(_ fields: String...) -> Bool {
            let hay = fields.joined(separator: " ")
            if hay.localizedCaseInsensitiveContains(q) { return true }
            guard !words.isEmpty else { return false }
            let foldedHay = CatalogText.fold(hay)
            return words.allSatisfy { foldedHay.contains($0) }
        }
        return LibrarySearchResults(
            albums: albums.filter { matches($0.album, $0.artist, $0.title) },
            tracks: tracks.filter { matches($0.title, $0.artist, $0.albumTitle, $0.entry.mediaID) },
            moviesAndSeries: moviesAndSeries.filter { tile in
                matches(tile.title, tile.imdb ?? "", tile.items.first?.entry.mediaID ?? "")
                    || tile.items.contains { matches($0.entry.title, $0.entry.mediaID) }
            },
            clips: clips.filter { matches($0.title, $0.items.first?.entry.mediaID ?? "") }
        )
    }

    static func build(entries: [MediaEntry]) -> LibraryCatalog {
        var tileMap: [String: LibraryTile] = [:]
        for entry in entries {
            let imdbMatch = CatalogText.matchIMDb(entry.mediaID)
            let (kind, key): (TileKind, String) = {
                if let m = imdbMatch { return m.season != nil ? (.show, "show:\(m.imdb)") : (.movie, "movie:\(m.imdb)") }
                if entry.seasonNumber != nil { return (.album, "album:\(entry.seriesKey.isEmpty ? entry.mediaID : entry.seriesKey)") }
                return (.clip, "v:\(entry.mediaID)/\(entry.sha256)")
            }()
            let item = TileItem(entry: entry, season: imdbMatch?.season ?? entry.seasonNumber, episode: imdbMatch?.episode ?? entry.episodeNumber)
            if var existing = tileMap[key] {
                existing.items.append(item); tileMap[key] = existing
            } else {
                tileMap[key] = LibraryTile(key: key, kind: kind, imdb: imdbMatch?.imdb, title: CatalogText.stripTrailingEpisode(entry.title), items: [item])
            }
        }

        var rawAlbums: [LibraryTile] = []
        var nonAlbumTiles: [LibraryTile] = []
        for (_, var tile) in tileMap {
            if tile.kind == .album { rawAlbums.append(tile); continue }
            tile.items.sort {
                let sa = $0.season ?? 0, sb = $1.season ?? 0
                if sa != sb { return sa < sb }
                let ea = $0.episode ?? 0, eb = $1.episode ?? 0
                return ea != eb ? ea < eb : $0.entry.size > $1.entry.size
            }
            tile.saved = tile.items.filter(\.entry.saved).count
            tile.partial = tile.items.contains { !$0.entry.saved && $0.entry.cachedBytes > 0 }
            tile.keys = tile.items.map(\.entry.key)
            nonAlbumTiles.append(tile)
        }

        let allTiles = (nonAlbumTiles + mergeAlbums(rawAlbums)).sorted { a, b in
            let cmp = (a.album.isEmpty ? a.title : a.album).localizedCompare(b.album.isEmpty ? b.title : b.album)
            return cmp != .orderedSame ? cmp == .orderedAscending : a.title.localizedCompare(b.title) == .orderedAscending
        }

        let albums = allTiles.filter { $0.kind == .album }
        let allTracks = albums.flatMap(albumTracks(for:)).sorted { $0.title.localizedCompare($1.title) == .orderedAscending }

        var artistMap: [String: (name: String, albums: [LibraryTile])] = [:]
        for album in albums {
            let name = album.artist.isEmpty ? "Unknown artist" : album.artist
            let folded = CatalogText.fold(name)
            if var group = artistMap[folded] { group.albums.append(album); artistMap[folded] = group }
            else { artistMap[folded] = (name: name, albums: [album]) }
        }
        let artists = artistMap.map { folded, group in
            ArtistGroup(id: folded, name: group.name, albums: group.albums, tracks: group.albums.flatMap(albumTracks(for:)))
        }.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }

        return LibraryCatalog(
            tiles: allTiles, albums: albums,
            movies: allTiles.filter { $0.kind == .movie },
            series: allTiles.filter { $0.kind == .show },
            clips: allTiles.filter { $0.kind == .clip },
            artists: artists, tracks: allTracks
        )
    }

    private static func mergeAlbums(_ rawAlbums: [LibraryTile]) -> [LibraryTile] {
        struct AlbumVote { let artist: String; let name: String; var count: Int }
        struct AlbumBucket { let artist: String; let album: String; var parts: [LibraryTile] }

        var buckets: [String: AlbumBucket] = [:]
        var bucketOrder: [String] = []
        for tile in rawAlbums {
            var votes: [String: AlbumVote] = [:]
            for item in tile.items {
                let a = item.entry.music?.artist ?? ""
                let prefix = "\(a) · "
                let name = (!a.isEmpty && item.entry.title.hasPrefix(prefix)) ? String(item.entry.title.dropFirst(prefix.count)) : item.entry.title
                let voteKey = "\(a)\n\(name)"
                votes[voteKey] = AlbumVote(artist: a, name: name, count: (votes[voteKey]?.count ?? 0) + 1)
            }
            guard let top = votes.values.max(by: { $0.count != $1.count ? $0.count < $1.count : "\($0.artist)\n\($0.name)" > "\($1.artist)\n\($1.name)" }) else { continue }
            let id = "\(CatalogText.fold(top.artist))\n\(CatalogText.fold(top.name))"
            if var bucket = buckets[id] { bucket.parts.append(tile); buckets[id] = bucket }
            else { buckets[id] = AlbumBucket(artist: top.artist, album: top.name, parts: [tile]); bucketOrder.append(id) }
        }

        var albums: [LibraryTile] = bucketOrder.compactMap { bucketID in
            guard var bucket = buckets[bucketID] else { return nil }
            bucket.parts.sort { $0.items.count != $1.items.count ? $0.items.count > $1.items.count : $0.key < $1.key }
            let allItems = bucket.parts.flatMap(\.items).sorted {
                let sa = $0.season ?? 0, sb = $1.season ?? 0
                if sa != sb { return sa < sb }
                let ea = $0.episode ?? 0, eb = $1.episode ?? 0
                if ea != eb { return ea < eb }
                return $0.entry.saved != $1.entry.saved ? $0.entry.saved : $0.entry.size > $1.entry.size
            }

            var deduped: [TileItem] = []
            for item in allItems {
                if let lastIdx = deduped.indices.last, deduped[lastIdx].season == item.season, deduped[lastIdx].episode == item.episode,
                   CatalogText.fold(CatalogText.trackName(deduped[lastIdx].entry)) == CatalogText.fold(CatalogText.trackName(item.entry)) {
                    deduped[lastIdx].copies += 1; deduped[lastIdx].alts.append(item.entry)
                } else {
                    deduped.append(TileItem(entry: item.entry, season: item.season, episode: item.episode))
                }
            }

            var namedIndex: [String: Int] = [:]
            for idx in deduped.indices where !deduped[idx].entry.isYouTube {
                let key = CatalogText.fold(CatalogText.trackName(deduped[idx].entry))
                if namedIndex[key] == nil { namedIndex[key] = idx }
            }

            var keep = Array(repeating: true, count: deduped.count)
            for idx in deduped.indices {
                let item = deduped[idx]
                guard item.entry.isYouTube && !item.alts.contains(where: { !$0.isYouTube }),
                      let twinIdx = namedIndex[CatalogText.fold(CatalogText.trackName(item.entry))], twinIdx != idx else { continue }
                var mergedEntry = item.entry
                if item.entry.saved && !deduped[twinIdx].entry.saved {
                    mergedEntry = deduped[twinIdx].entry; deduped[twinIdx].entry = item.entry
                }
                deduped[twinIdx].copies += item.copies
                deduped[twinIdx].alts.append(mergedEntry)
                deduped[twinIdx].alts.append(contentsOf: item.alts)
                keep[idx] = false
            }

            let rows = zip(deduped, keep).compactMap { $0.1 ? $0.0 : nil }
            let seed = CatalogText.sleeveHash("\(CatalogText.fold(bucket.artist))\n\(CatalogText.fold(bucket.album))")
            return LibraryTile(
                key: bucket.parts[0].key, kind: .album, imdb: nil,
                title: bucket.artist.isEmpty ? bucket.album : "\(bucket.artist) · \(bucket.album)",
                artist: bucket.artist, album: bucket.album,
                releases: bucket.parts.filter { !$0.items.allSatisfy(\.entry.isYouTube) }.count,
                keys: bucket.parts.flatMap { $0.items.map(\.entry.key) }, items: rows,
                saved: rows.filter(\.entry.saved).count,
                partial: rows.contains { !$0.entry.saved && $0.entry.cachedBytes > 0 },
                seed: seed, hue: 0
            )
        }

        var byArtist: [String: [Int]] = [:]
        for idx in albums.indices { byArtist[CatalogText.fold(albums[idx].artist), default: []].append(idx) }
        for indices in byArtist.values {
            var used = Set<Int>()
            for idx in indices.sorted(by: { albums[$0].seed < albums[$1].seed }) {
                let seed = albums[idx].seed
                var slot = Int((seed % 360) / 60)
                for _ in 0..<6 where used.contains(slot) { slot = (slot + 1) % 6 }
                used.insert(slot)
                albums[idx].hue = slot * 60 + Int((seed >> 11) % 36)
            }
        }
        return albums
    }
}

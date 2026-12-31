import Foundation

func extractSharedURL(from text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if let unwrapped = extractAddDeepLinkTarget(from: trimmed) { return unwrapped }
    if let range = trimmed.range(of: "peartube://[^\\s]+", options: [.regularExpression, .caseInsensitive]) {
        let candidate = stripTrailingPunctuation(String(trimmed[range]))
        return extractAddDeepLinkTarget(from: candidate) ?? candidate
    }
    if let range = trimmed.range(of: "https?://[^\\s<>\"'\\u{200B}-\\u{200D}\\u{FEFF}]+", options: [.regularExpression, .caseInsensitive]) {
        let candidate = stripTrailingPunctuation(String(trimmed[range]))
        if let url = URL(string: candidate), let host = url.host, !host.isEmpty { return candidate }
    }
    if trimmed.count == 64 && trimmed.allSatisfy(\.isHexDigit) { return trimmed.lowercased() }
    if let range = trimmed.range(of: "(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])", options: .regularExpression) {
        return String(trimmed[range]).lowercased()
    }
    return nil
}

func extractAddDeepLinkTarget(from raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.lowercased().hasPrefix("peartube://add"),
          let components = URLComponents(string: trimmed),
          components.scheme?.lowercased() == "peartube",
          components.host?.lowercased() == "add",
          let rawParam = components.queryItems?.first(where: { $0.name == "url" })?.value else { return nil }
    let value = rawParam.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, !value.lowercased().hasPrefix("peartube://add") else { return nil }
    return extractSharedURL(from: value) ?? value
}

func isHTTPURL(_ raw: String) -> Bool {
    let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return lower.hasPrefix("http://") || lower.hasPrefix("https://")
}

private func stripTrailingPunctuation(_ raw: String) -> String {
    var result = raw
    let trimChars: Set<Character> = [".", ",", ";", ":", "!", "?", "\"", "'", ">", "»", "”", "’"]
    while let last = result.last {
        if trimChars.contains(last) {
            result.removeLast()
        } else if (last == ")" && result.filter { $0 == ")" }.count > result.filter { $0 == "(" }.count)
            || (last == "]" && result.filter { $0 == "]" }.count > result.filter { $0 == "[" }.count) {
            result.removeLast()
        } else {
            break
        }
    }
    return result
}

func percentEncodePathSegment(_ value: String) -> String {
    let unreserved = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
    return value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? value
}

func decodeJSONObject(_ data: Data) -> [String: Any]? {
    do { return try JSONSerialization.jsonObject(with: data) as? [String: Any] } catch { return nil }
}

func appendSecret(_ out: inout [String: Any], key: String, override: String?, hasExisting: Bool) {
    if let override { out[key] = override } else if hasExisting { out[key] = "__KEEP__" }
}

func normalizedFolderPath(_ filename: String) -> String {
    let normalized = filename.replacingOccurrences(of: "\\", with: "/")
    guard let slash = normalized.lastIndex(of: "/") else { return "" }
    return String(normalized[..<slash])
}

func leafFolderName(_ path: String, fallback: String) -> String {
    if path.isEmpty { return fallback }
    return path.split(separator: "/").map(String.init).filter { !$0.hasPrefix("@@") }.last ?? path
}

func audioQualityLabel(ext: String, bitrate: Int?, sampleRate: Int?, bitDepth: Int?) -> String {
    var parts: [String] = ext.isEmpty ? [] : [ext]
    if let depth = bitDepth, let rate = sampleRate, depth > 0, rate > 0 {
        let khz = rate % 1000 == 0 ? "\(rate / 1000)" : String(format: "%.1f", Double(rate) / 1000.0)
        parts.append("\(depth)-bit/\(khz)kHz")
    } else if let br = bitrate, br > 0 {
        parts.append("\(br) kbps")
    }
    return parts.joined(separator: " · ")
}

// MARK: - Source Kinds

enum MediaSourceKind: String, CaseIterable, Codable, Hashable, Identifiable {
    case soulseek, youtube, soundcloud, rumble
    var id: String { rawValue }
    var label: String {
        switch self {
        case .soulseek: return "Soulseek"
        case .youtube: return "YouTube"
        case .soundcloud: return "SoundCloud"
        case .rumble: return "Rumble"
        }
    }
    var icon: String {
        switch self {
        case .soulseek: return "music.note.house"
        case .youtube: return "play.rectangle"
        case .soundcloud: return "waveform"
        case .rumble: return "video"
        }
    }
}

// MARK: - Flexible JSON Helpers

private func decodeSingle<T: Decodable>(_ c: SingleValueDecodingContainer, _ type: T.Type) -> T? {
    do { return try c.decode(type) } catch { return nil }
}

struct FlexibleString: Decodable {
    let value: String?
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { value = nil; return }
        if let s = decodeSingle(c, String.self) { value = s; return }
        if let i = decodeSingle(c, Int.self) { value = String(i); return }
        if let d = decodeSingle(c, Double.self) { value = String(d); return }
        value = nil
    }
}

struct FlexibleDouble: Decodable {
    let value: Double?
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { value = nil; return }
        if let d = decodeSingle(c, Double.self) { value = d; return }
        if let i = decodeSingle(c, Int.self) { value = Double(i); return }
        if let s = decodeSingle(c, String.self), let d = Double(s) { value = d; return }
        value = nil
    }
}

struct FlexibleInt: Decodable {
    let value: Int?
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { value = nil; return }
        if let i = decodeSingle(c, Int.self) { value = i; return }
        if let d = decodeSingle(c, Double.self) { value = Int(d); return }
        if let s = decodeSingle(c, String.self), let i = Int(s) { value = i; return }
        value = nil
    }
}

extension KeyedDecodingContainer {
    func dec<T: Decodable>(_ key: K) -> T? {
        do { return try decodeIfPresent(T.self, forKey: key) } catch { return nil }
    }
    func str(_ key: K, _ fallback: String = "") -> String { dec(key) ?? fallback }
    func optStr(_ key: K) -> String? { dec(key) }
    func flexStr(_ key: K) -> String? { (dec(key) as FlexibleString?)?.value }
    func bool(_ key: K, _ fallback: Bool = false) -> Bool { dec(key) ?? fallback }
    func optBool(_ key: K) -> Bool? { dec(key) }
    func int(_ key: K) -> Int? { (dec(key) as FlexibleInt?)?.value }
    func int(_ key: K, _ fallback: Int) -> Int { int(key) ?? fallback }
    func dbl(_ key: K) -> Double? { (dec(key) as FlexibleDouble?)?.value }
    func dbl(_ key: K, _ fallback: Double) -> Double { dbl(key) ?? fallback }
    func arr<T: Decodable>(_ key: K) -> [T] { dec(key) ?? [] }
}

// MARK: - Identify Models

struct IdentifyMatch: Codable, Hashable {
    var id: String
    var title: String
}

struct IdentifyResult: Decodable, Hashable {
    var kind: String
    var site: String
    var title: String
    var author: String
    var duration: Double?
    var audioOnly: Bool
    var id: String
    var music: MusicMeta?
    var match: IdentifyMatch?
    var thumbnail: String?
    var size: Double?

    var isPage: Bool { kind.lowercased() != "file" }
    var siteBadge: String {
        if !site.isEmpty {
            switch site.lowercased() {
            case "youtube": return "YouTube"
            case "soundcloud": return "SoundCloud"
            case "rumble": return "Rumble"
            case "vimeo": return "Vimeo"
            default: return site.prefix(1).uppercased() + site.dropFirst()
            }
        }
        return isPage ? "Web page" : "Direct file"
    }

    private struct LegacyLink: Decodable {
        var kind, site, name, uploader, author, thumbnail: String?
        var duration, size: FlexibleDouble?
        var audioOnly: Bool?
    }
    private struct LegacyIdTitle: Decodable { var id, title: String? }

    enum CodingKeys: String, CodingKey {
        case kind, site, title, author, uploader, duration, audioOnly, id, music, match, thumbnail, size
        case link, plain, candidates
    }

    init(
        kind: String = "page", site: String = "", title: String = "", author: String = "",
        duration: Double? = nil, audioOnly: Bool = false, id: String = "",
        music: MusicMeta? = nil, match: IdentifyMatch? = nil, thumbnail: String? = nil, size: Double? = nil
    ) {
        self.kind = kind; self.site = site; self.title = title; self.author = author
        self.duration = duration; self.audioOnly = audioOnly; self.id = id
        self.music = music; self.match = match; self.thumbnail = thumbnail; self.size = size
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let legacyLink: LegacyLink? = try c.decodeIfPresent(LegacyLink.self, forKey: .link)
        let legacyPlain: LegacyIdTitle? = try c.decodeIfPresent(LegacyIdTitle.self, forKey: .plain)
        let legacyCandidates: [LegacyIdTitle] = try c.decodeIfPresent([LegacyIdTitle].self, forKey: .candidates) ?? []

        let decodedMatchObj: IdentifyMatch? = c.dec(.match)
        let decodedMatchStr: String? = decodedMatchObj == nil ? c.optStr(.match) : nil
        let resolvedMatch: IdentifyMatch?
        if let m = decodedMatchObj {
            resolvedMatch = m
        } else if let mID = decodedMatchStr, !mID.isEmpty {
            resolvedMatch = IdentifyMatch(id: mID, title: legacyCandidates.first(where: { $0.id == mID })?.title ?? legacyPlain?.title ?? "")
        } else {
            resolvedMatch = nil
        }

        let musicVal = try c.decodeIfPresent(MusicMeta.self, forKey: .music)
        let siteVal = (try c.decodeIfPresent(String.self, forKey: .site)) ?? legacyLink?.site ?? ""
        self.kind = (try c.decodeIfPresent(String.self, forKey: .kind)) ?? legacyLink?.kind ?? "page"
        self.site = siteVal
        self.title = (try c.decodeIfPresent(String.self, forKey: .title)) ?? resolvedMatch?.title ?? legacyPlain?.title ?? legacyLink?.name ?? ""
        let rawAuthor = try c.decodeIfPresent(String.self, forKey: .author)
        let rawUploader = try c.decodeIfPresent(String.self, forKey: .uploader)
        self.author = rawAuthor ?? rawUploader ?? musicVal?.artist ?? legacyLink?.author ?? legacyLink?.uploader ?? ""
        self.duration = (try c.decodeIfPresent(FlexibleDouble.self, forKey: .duration))?.value ?? legacyLink?.duration?.value
        self.id = (try c.decodeIfPresent(String.self, forKey: .id)) ?? resolvedMatch?.id ?? legacyPlain?.id ?? ""
        let explicitAudio = (try c.decodeIfPresent(Bool.self, forKey: .audioOnly)) ?? legacyLink?.audioOnly
        self.audioOnly = explicitAudio ?? (siteVal.lowercased().contains("soundcloud") || siteVal.lowercased().contains("bandcamp"))
        self.music = musicVal
        self.match = resolvedMatch
        self.thumbnail = (try c.decodeIfPresent(String.self, forKey: .thumbnail)) ?? legacyLink?.thumbnail
        self.size = (try c.decodeIfPresent(FlexibleDouble.self, forKey: .size))?.value ?? legacyLink?.size?.value
    }
}

// MARK: - Acquire Jobs

struct AcquireJob: Identifiable, Decodable, Hashable {
    var jobId: String
    var mediaId: String
    var title: String
    var plugin: String
    var sourceName: String
    var status: String
    var phase: String?
    var bytes: Double
    var total: Double?
    var speed: Double
    var peer: String?
    var queuePlace: Int?
    var file: String?
    var fileIndex: Int?
    var fileCount: Int?
    var error: String?
    var note: String?
    var retryable: Bool = false
    /// Files are saved and only awaiting import, so Retry cannot restart the job.
    var saved: Bool = false
    var created: Double

    var id: String { jobId }
    var isActive: Bool { ["queued", "copying", "running", "transferring", "announcing"].contains(status.lowercased()) }
    var isFailed: Bool { status.lowercased() == "failed" }
    var isDone: Bool { status.lowercased() == "done" }
    var canRetry: Bool { isFailed && !saved && (retryable || plugin.lowercased() == "soulseek") }

    var retryRefusal: String? {
        if isActive { return nil }
        if let error, !error.isEmpty { return error }
        return "This download cannot be retried."
    }

    var progress: Double? {
        if let total, total > 0 { return min(1, max(0, bytes / total)) }
        if let count = fileCount, count > 1, let idx = fileIndex, idx >= 1 {
            return min(1, max(0, Double(idx - 1) / Double(count)))
        }
        return nil
    }

    var statusLabel: String {
        switch status.lowercased() {
        case "copying": return "Copying from peers"
        case "running": return "Downloading"
        case "transferring":
            if let q = queuePlace, q > 0 { return "Transferring (queue #\(q))" }
            return "Transferring"
        case "announcing": return "Saving to library"
        case "queued":
            if phase?.lowercased() == "retrying" { return "Retrying…" }
            if let q = queuePlace, q > 0 { return "Queued on peer (#\(q))" }
            return "Queued"
        case "done": return "Saved"
        case "failed": return "Failed"
        case "cancelled": return "Cancelled"
        default: return status.capitalized
        }
    }

    var sourceBadge: String {
        let name = sourceName.isEmpty ? plugin : sourceName
        switch name.lowercased() {
        case "soulseek": return "Soulseek"
        case "youtube": return "YouTube"
        case "soundcloud": return "SoundCloud"
        case "rumble": return "Rumble"
        case "http-acquire": return "Link"
        default: return name.isEmpty ? "Library" : name
        }
    }

    enum CodingKeys: String, CodingKey {
        case job, jobId, id, title, plugin, source, status, phase, bytes, total, speed
        case peer, queuePlace, file, fileIndex, fileCount, error, note, retryable, saved, created
    }

    init(
        jobId: String, mediaId: String = "", title: String, plugin: String = "", sourceName: String = "",
        status: String, phase: String? = nil, bytes: Double = 0, total: Double? = nil, speed: Double = 0,
        peer: String? = nil, queuePlace: Int? = nil, file: String? = nil, fileIndex: Int? = nil,
        fileCount: Int? = nil, error: String? = nil, note: String? = nil,
        retryable: Bool = false, saved: Bool = false, created: Double = 0
    ) {
        self.jobId = jobId; self.mediaId = mediaId; self.title = title; self.plugin = plugin
        self.sourceName = sourceName; self.status = status; self.phase = phase; self.bytes = bytes
        self.total = total; self.speed = speed; self.peer = peer; self.queuePlace = queuePlace
        self.file = file; self.fileIndex = fileIndex; self.fileCount = fileCount; self.error = error
        self.note = note; self.retryable = retryable; self.saved = saved; self.created = created
    }

    init(from decoder: Decoder) throws {
        let root = try decoder.container(keyedBy: CodingKeys.self)
        let c: KeyedDecodingContainer<CodingKeys>
        do { c = try root.nestedContainer(keyedBy: CodingKeys.self, forKey: .job) } catch { c = root }
        let idField = c.str(.id)
        self.jobId = c.optStr(.jobId) ?? (idField.isEmpty ? UUID().uuidString : idField)
        self.mediaId = idField
        self.title = c.str(.title, "Untitled")
        self.plugin = c.str(.plugin)
        // `source` is a String on provider jobs and omitted or an object on generic acquirer jobs.
        self.sourceName = c.str(.source)
        self.status = c.str(.status, "queued")
        self.phase = c.optStr(.phase)
        self.bytes = c.dbl(.bytes, 0)
        self.total = c.dbl(.total)
        self.speed = c.dbl(.speed, 0)
        self.peer = c.optStr(.peer)
        self.queuePlace = c.int(.queuePlace)
        self.file = c.optStr(.file)
        self.fileIndex = c.int(.fileIndex)
        self.fileCount = c.int(.fileCount)
        self.error = c.optStr(.error)
        self.note = c.optStr(.note)
        self.retryable = c.bool(.retryable)
        self.saved = try c.decodeIfPresent(Bool.self, forKey: .saved) ?? false
        self.created = c.dbl(.created, 0)
    }
}

struct JobsResponse: Decodable { var jobs: [AcquireJob] }

// MARK: - Unified Source Search

struct SourceCandidate: Identifiable, Decodable, Hashable {
    var source: String
    var title: String
    var url: String?
    var username: String?
    var filename: String?
    var slots: Bool
    var queue: Int
    var size: Double?
    var bitrate: Int?
    var sampleRate: Int?
    var bitDepth: Int?
    var length: Double?
    var lossy: Bool?
    var videoId: String?
    var trackId: String?
    var rumbleId: String?
    var artist: String?
    var album: String?
    var channel: String?
    var thumbnail: String?

    init(
        source: String, title: String, url: String? = nil, artist: String? = nil,
        channel: String? = nil, length: Double? = nil, thumbnail: String? = nil
    ) {
        self.source = source; self.title = title; self.url = url; self.slots = false
        self.queue = 0; self.length = length; self.artist = artist; self.channel = channel
        self.thumbnail = thumbnail
    }

    init(
        source: String, title: String, url: String? = nil, username: String? = nil,
        filename: String? = nil, slots: Bool = false, queue: Int = 0, size: Double? = nil,
        bitrate: Int? = nil, sampleRate: Int? = nil, bitDepth: Int? = nil, length: Double? = nil,
        lossy: Bool? = nil, videoId: String? = nil, trackId: String? = nil, rumbleId: String? = nil,
        artist: String? = nil, album: String? = nil, channel: String? = nil, thumbnail: String? = nil
    ) {
        self.source = source; self.title = title; self.url = url; self.username = username
        self.filename = filename; self.slots = slots; self.queue = queue; self.size = size
        self.bitrate = bitrate; self.sampleRate = sampleRate; self.bitDepth = bitDepth
        self.length = length; self.lossy = lossy; self.videoId = videoId; self.trackId = trackId
        self.rumbleId = rumbleId; self.artist = artist; self.album = album; self.channel = channel
        self.thumbnail = thumbnail
    }

    var id: String {
        if let videoId, !videoId.isEmpty { return "yt:\(videoId)" }
        if let trackId, !trackId.isEmpty { return "sc:\(trackId)" }
        if let rumbleId, !rumbleId.isEmpty { return "rm:\(rumbleId)" }
        if let username, let filename, !filename.isEmpty { return "slsk:\(username):\(filename)" }
        if let url, !url.isEmpty { return "\(source):\(url)" }
        return "\(source):\(title)"
    }

    var displayAuthor: String {
        for candidate in [artist, channel, username] {
            if let value = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty { return value }
        }
        return ""
    }

    var fileExtension: String {
        guard let filename else { return "" }
        return URL(fileURLWithPath: filename.replacingOccurrences(of: "\\", with: "/")).pathExtension.uppercased()
    }
    var folderPath: String { filename.map(normalizedFolderPath) ?? "" }
    var folderDisplayName: String { leafFolderName(folderPath, fallback: title) }
    var qualityLabel: String { audioQualityLabel(ext: fileExtension, bitrate: bitrate, sampleRate: sampleRate, bitDepth: bitDepth) }

    enum CodingKeys: String, CodingKey {
        case source, title, url, username, peer, filename, slots, queue, size, bitrate
        case sampleRate, sample_rate, bitDepth, bit_depth, length, duration, lossy
        case videoId, trackId, rumbleId, id, artist, album, channel, author, uploader, thumbnail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let src = c.str(.source)
        let fname = c.optStr(.filename)
        let fallbackTitle = fname?.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? ""
        let rawTitle = c.str(.title)
        self.source = src
        self.title = rawTitle.isEmpty ? fallbackTitle : rawTitle
        self.url = c.optStr(.url)
        self.username = c.optStr(.username) ?? c.optStr(.peer)
        self.filename = fname
        self.slots = c.bool(.slots)
        self.queue = c.int(.queue, 0)
        self.size = c.dbl(.size)
        self.bitrate = c.int(.bitrate)
        self.sampleRate = c.int(.sampleRate) ?? c.int(.sample_rate)
        self.bitDepth = c.int(.bitDepth) ?? c.int(.bit_depth)
        self.length = c.dbl(.length) ?? c.dbl(.duration)
        self.lossy = c.optBool(.lossy)

        let genericID = c.flexStr(.id)
        self.videoId = c.flexStr(.videoId) ?? (src == "youtube" ? genericID : nil)
        self.trackId = c.flexStr(.trackId) ?? (src == "soundcloud" ? genericID : nil)
        self.rumbleId = c.flexStr(.rumbleId) ?? (src == "rumble" ? genericID : nil)

        let fallbackAuthor = c.optStr(.author) ?? c.optStr(.uploader)
        self.artist = c.optStr(.artist) ?? fallbackAuthor
        self.album = c.optStr(.album)
        self.channel = c.optStr(.channel) ?? fallbackAuthor
        self.thumbnail = c.optStr(.thumbnail)
    }
}

struct SoulseekAlbumGroup: Identifiable, Hashable {
    var peer: String
    var folderPath: String
    var folderName: String
    var files: [SourceCandidate]
    var totalSize: Double
    var slots: Bool
    var queue: Int
    var qualityLabel: String

    var id: String { "\(peer)|\(folderPath)" }

    static func group(_ candidates: [SourceCandidate]) -> [SoulseekAlbumGroup] {
        var order: [String] = []
        var buckets: [String: [SourceCandidate]] = [:]
        for item in candidates {
            let key = "\(item.username ?? "peer")|\(item.folderPath)"
            if buckets[key] == nil { order.append(key) }
            buckets[key, default: []].append(item)
        }
        return order.compactMap { key in
            guard let list = buckets[key], let first = list.first else { return nil }
            return SoulseekAlbumGroup(
                peer: first.username ?? "peer",
                folderPath: first.folderPath,
                folderName: first.folderDisplayName,
                files: list,
                totalSize: list.reduce(0.0) { $0 + ($1.size ?? 0) },
                slots: list.contains(where: \.slots),
                queue: list.map(\.queue).min() ?? 0,
                qualityLabel: list.map(\.qualityLabel).first(where: { !$0.isEmpty }) ?? ""
            )
        }
    }
}

struct SourceSearchResponse: Decodable {
    var query: String
    var sources: [String]
    var grouped: [String: [SourceCandidate]]
    var errors: [String: String]

    func results(for source: MediaSourceKind) -> [SourceCandidate] { grouped[source.rawValue] ?? [] }

    private struct ErrorItem: Decodable { var source, message: String? }
    private struct ErrorObject: Decodable { var message, error: String? }
    private struct BySourceObject: Decodable {
        var results, candidates: [SourceCandidate]?
        var error: String?
    }
    enum CodingKeys: String, CodingKey { case query, sources, results, bySource, errors }

    init(query: String = "", sources: [String] = [], grouped: [String: [SourceCandidate]] = [:], errors: [String: String] = [:]) {
        self.query = query; self.sources = sources; self.grouped = grouped; self.errors = errors
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.query = c.str(.query)
        self.sources = c.arr(.sources)

        var groupedMap: [String: [SourceCandidate]] = [:]
        var errorMap: [String: String] = [:]

        func tagSource(_ items: [SourceCandidate], _ src: String) -> [SourceCandidate] {
            items.map { item in
                var copy = item
                if copy.source.isEmpty { copy.source = src }
                return copy
            }
        }

        if let dictArrays: [String: [SourceCandidate]] = c.dec(.bySource) {
            for (src, items) in dictArrays { groupedMap[src] = tagSource(items, src) }
        } else if let dictObjs: [String: BySourceObject] = c.dec(.bySource) {
            for (src, obj) in dictObjs {
                groupedMap[src] = tagSource(obj.results ?? obj.candidates ?? [], src)
                if let err = obj.error, !err.isEmpty { errorMap[src] = err }
            }
        }

        if groupedMap.isEmpty, let flat: [SourceCandidate] = c.dec(.results) {
            for item in flat {
                groupedMap[item.source.isEmpty ? "unknown" : item.source, default: []].append(item)
            }
        }

        if let dictStr: [String: String] = c.dec(.errors) {
            for (k, v) in dictStr where !v.isEmpty { errorMap[k] = v }
        } else if let dictObj: [String: ErrorObject] = c.dec(.errors) {
            for (k, v) in dictObj {
                if let msg = v.message ?? v.error, !msg.isEmpty { errorMap[k] = msg }
            }
        } else if let list: [ErrorItem] = c.dec(.errors) {
            for item in list {
                if let src = item.source, !src.isEmpty, let msg = item.message, !msg.isEmpty { errorMap[src] = msg }
            }
        }

        self.grouped = groupedMap
        self.errors = errorMap
    }
}

// MARK: - Soulseek Shelf Browser

struct SoulseekFile: Identifiable, Decodable, Hashable {
    var filename: String
    var size: Double
    var bitrate: Int?
    var sampleRate: Int?
    var bitDepth: Int?
    var length: Double?

    var id: String { filename }
    var leafName: String { filename.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? filename }
    var folderPath: String { normalizedFolderPath(filename) }
    var folderName: String { leafFolderName(folderPath, fallback: "Root") }
    var qualityLabel: String {
        let ext = URL(fileURLWithPath: filename.replacingOccurrences(of: "\\", with: "/")).pathExtension.uppercased()
        return audioQualityLabel(ext: ext, bitrate: bitrate, sampleRate: sampleRate, bitDepth: bitDepth)
    }

    enum CodingKeys: String, CodingKey {
        case filename, path, size, bitrate, sampleRate, sample_rate, bitDepth, bit_depth, length, duration
    }

    init(filename: String, size: Double = 0, bitrate: Int? = nil, sampleRate: Int? = nil, bitDepth: Int? = nil, length: Double? = nil) {
        self.filename = filename; self.size = size; self.bitrate = bitrate
        self.sampleRate = sampleRate; self.bitDepth = bitDepth; self.length = length
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.filename = c.optStr(.filename) ?? c.str(.path)
        self.size = c.dbl(.size, 0)
        self.bitrate = c.int(.bitrate)
        self.sampleRate = c.int(.sampleRate) ?? c.int(.sample_rate)
        self.bitDepth = c.int(.bitDepth) ?? c.int(.bit_depth)
        self.length = c.dbl(.length) ?? c.dbl(.duration)
    }
}

struct SoulseekFolder: Identifiable, Decodable, Hashable {
    var path: String
    var name: String
    var files: [SoulseekFile]
    var totalSize: Double

    var id: String { path.isEmpty ? name : path }
    var qualityLabel: String { files.map(\.qualityLabel).first(where: { !$0.isEmpty }) ?? "" }

    enum CodingKeys: String, CodingKey { case path, folder, name, title, files, size, totalSize }

    init(path: String, name: String, files: [SoulseekFile], totalSize: Double? = nil) {
        self.path = path; self.name = name; self.files = files
        self.totalSize = totalSize ?? files.reduce(0) { $0 + $1.size }
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let pathVal = c.optStr(.path) ?? c.str(.folder)
        let filesVal: [SoulseekFile] = c.arr(.files)
        let fallbackName = pathVal.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? "Album"
        self.path = pathVal
        self.name = c.optStr(.name) ?? c.optStr(.title) ?? fallbackName
        self.files = filesVal
        self.totalSize = c.dbl(.totalSize) ?? c.dbl(.size) ?? filesVal.reduce(0) { $0 + $1.size }
    }
}

struct SoulseekShelf: Decodable, Hashable {
    var peer: String
    var files: [SoulseekFile]
    var folders: [SoulseekFolder]
    var tracks: Int
    var size: Double
    var cached: Bool

    enum CodingKeys: String, CodingKey { case peer, username, files, folders, tracks, size, cached }

    init(peer: String, files: [SoulseekFile] = [], folders: [SoulseekFolder]? = nil, tracks: Int? = nil, size: Double? = nil, cached: Bool = false) {
        self.peer = peer; self.files = files; self.folders = folders ?? Self.groupFolders(files)
        self.tracks = tracks ?? files.count; self.size = size ?? files.reduce(0) { $0 + $1.size }; self.cached = cached
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedFiles: [SoulseekFile] = c.arr(.files)
        let decodedFolders: [SoulseekFolder]? = c.dec(.folders)
        let finalFolders: [SoulseekFolder]
        let finalFiles: [SoulseekFile]
        if let decodedFolders, !decodedFolders.isEmpty {
            finalFolders = decodedFolders
            finalFiles = decodedFiles.isEmpty ? decodedFolders.flatMap(\.files) : decodedFiles
        } else {
            finalFiles = decodedFiles
            finalFolders = Self.groupFolders(decodedFiles)
        }
        self.peer = c.optStr(.peer) ?? c.str(.username)
        self.files = finalFiles
        self.folders = finalFolders
        self.tracks = c.int(.tracks, finalFiles.count)
        self.size = c.dbl(.size, finalFiles.reduce(0) { $0 + $1.size })
        self.cached = c.bool(.cached)
    }

    static func groupFolders(_ files: [SoulseekFile]) -> [SoulseekFolder] {
        var order: [String] = []
        var buckets: [String: [SoulseekFile]] = [:]
        for file in files {
            if buckets[file.folderPath] == nil { order.append(file.folderPath) }
            buckets[file.folderPath, default: []].append(file)
        }
        return order.compactMap { path in
            guard let list = buckets[path], let first = list.first else { return nil }
            return SoulseekFolder(path: path, name: first.folderName, files: list)
        }
    }
}

struct VisitedShelf: Codable, Identifiable, Hashable {
    var peer: String
    var visitedAt: Double
    var trackCount: Int?
    var folderCount: Int?
    var id: String { peer.lowercased() }
}

// MARK: - Soulseek Peer Settings

struct SoulseekSettings: Equatable {
    var user: String = ""
    var passwordSet: Bool = false
    var share: Bool = false

    static func decode(from data: Data) -> SoulseekSettings {
        guard let root = decodeJSONObject(data) else { return SoulseekSettings() }
        let nested = root["settings"] as? [String: Any]
        func readString(_ keys: [String]) -> String {
            for key in keys {
                if let s = root[key] as? String { return s }
                if let s = (nested?[key] as? [String: Any])?["value"] as? String { return s }
                if let s = nested?[key] as? String { return s }
            }
            return ""
        }
        func readBool(_ keys: [String]) -> Bool {
            for key in keys {
                if let b = root[key] as? Bool { return b }
                if let entry = nested?[key] as? [String: Any], let b = (entry["value"] as? Bool) ?? (entry["set"] as? Bool) { return b }
                if let b = nested?[key] as? Bool { return b }
            }
            return false
        }
        let passStr = readString(["soulseekPassword", "slskPass"])
        return SoulseekSettings(
            user: readString(["soulseekUser", "slskUser"]),
            passwordSet: !passStr.isEmpty || readBool(["soulseekPasswordSet", "slskPassSet", "soulseekPassword", "slskPass"]),
            share: readBool(["soulseekShare", "slskShare"])
        )
    }
}

// MARK: - Discover v2 Models

func discoverSourceLabel(_ source: String) -> String {
    let s = source.trimmingCharacters(in: .whitespacesAndNewlines)
    switch s.lowercased() {
    case "youtube": return "YouTube"
    case "soundcloud": return "SoundCloud"
    case "rumble": return "Rumble"
    case "soulseek": return "Soulseek"
    case "": return "Source"
    default: return s.prefix(1).uppercased() + s.dropFirst()
    }
}

struct DiscoverCreator: Codable, Identifiable, Hashable {
    var id: String
    var source: String
    var handle: String
    var name: String
    var url: String
    var channelId: String
    var avatar: String
    var banner: String
    var description: String
    var subscriberText: String
    var verified: Bool
    var followedAt: Double
    var followed: Bool?

    var sourceBadge: String { discoverSourceLabel(source) }
    var displayName: String { !name.isEmpty ? name : (!handle.isEmpty ? handle : id) }

    enum CodingKeys: String, CodingKey {
        case id, source, handle, name, url, channelId, avatar, banner, description, subscriberText, verified, followedAt, followed
    }

    init(
        id: String, source: String, handle: String = "", name: String = "", url: String = "",
        channelId: String = "", avatar: String = "", banner: String = "", description: String = "",
        subscriberText: String = "", verified: Bool = false, followedAt: Double = 0, followed: Bool? = nil
    ) {
        self.id = id; self.source = source; self.handle = handle; self.name = name; self.url = url
        self.channelId = channelId; self.avatar = avatar; self.banner = banner; self.description = description
        self.subscriberText = subscriberText; self.verified = verified; self.followedAt = followedAt; self.followed = followed
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawId = c.flexStr(.id) ?? ""
        let rawSource = c.str(.source)
        let rawHandle = c.str(.handle)
        let rawName = c.str(.name)
        let rawUrl = c.str(.url)
        let rawChannelId = c.flexStr(.channelId) ?? ""
        self.id = rawId.isEmpty ? "\(rawSource):\(rawChannelId.isEmpty ? rawUrl : rawChannelId)" : rawId
        self.source = rawSource
        self.handle = rawHandle
        self.name = rawName.isEmpty ? (rawHandle.isEmpty ? self.id : rawHandle) : rawName
        self.url = rawUrl
        self.channelId = rawChannelId
        self.avatar = c.str(.avatar)
        self.banner = c.str(.banner)
        self.description = c.str(.description)
        self.subscriberText = c.str(.subscriberText)
        self.verified = c.bool(.verified)
        self.followedAt = c.dbl(.followedAt, 0)
        self.followed = c.optBool(.followed)
    }
}

struct DiscoverItem: Codable, Identifiable, Hashable {
    var id: String
    var source: String
    var kind: String
    var itemId: String
    var title: String
    var creatorId: String
    var creatorName: String
    var creatorUrl: String
    var url: String
    var thumbnail: String
    var duration: Double?
    var publishedAt: Double
    var acquireId: String
    var audioOnly: Bool
    var music: MusicMeta?
    var inLibrary: Bool

    var sourceBadge: String { discoverSourceLabel(source) }
    var durationText: String? { duration.flatMap { $0 > 0 ? clock($0 * 1000) : nil } }

    enum CodingKeys: String, CodingKey {
        case id, source, kind, itemId, title, creatorId, creatorName, creatorUrl
        case url, thumbnail, duration, publishedAt, acquireId, audioOnly, music, inLibrary
    }

    init(
        id: String, source: String, kind: String = "video", itemId: String = "", title: String,
        creatorId: String = "", creatorName: String = "", creatorUrl: String = "", url: String = "",
        thumbnail: String = "", duration: Double? = nil, publishedAt: Double = 0, acquireId: String = "",
        audioOnly: Bool = false, music: MusicMeta? = nil, inLibrary: Bool = false
    ) {
        self.id = id; self.source = source; self.kind = kind; self.itemId = itemId; self.title = title
        self.creatorId = creatorId; self.creatorName = creatorName; self.creatorUrl = creatorUrl
        self.url = url; self.thumbnail = thumbnail; self.duration = duration; self.publishedAt = publishedAt
        self.acquireId = acquireId; self.audioOnly = audioOnly; self.music = music; self.inLibrary = inLibrary
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let src = c.str(.source)
        let rawItemId = c.flexStr(.itemId) ?? ""
        let rawUrl = c.str(.url)
        let rawId = c.flexStr(.id) ?? ""
        let resolvedAudio = c.bool(.audioOnly, src.lowercased() == "soundcloud")
        let rawTitle = c.str(.title)

        self.id = rawId.isEmpty ? "\(src):\(rawItemId.isEmpty ? rawUrl : rawItemId)" : rawId
        self.source = src
        self.kind = c.str(.kind, resolvedAudio ? "audio" : "video")
        self.itemId = rawItemId
        self.title = rawTitle.isEmpty ? "Untitled" : rawTitle
        self.creatorId = c.flexStr(.creatorId) ?? ""
        self.creatorName = c.str(.creatorName, discoverSourceLabel(src))
        self.creatorUrl = c.str(.creatorUrl)
        self.url = rawUrl
        self.thumbnail = c.str(.thumbnail)
        self.duration = c.dbl(.duration)
        self.publishedAt = c.dbl(.publishedAt, 0)
        self.acquireId = c.str(.acquireId)
        self.audioOnly = resolvedAudio
        self.music = c.dec(.music)
        self.inLibrary = c.bool(.inLibrary)
    }
}

struct DiscoverFeedError: Codable, Identifiable, Hashable {
    var creatorId: String?
    var source: String
    var name: String
    var message: String
    var status: Int?

    var id: String { "\(source)|\(creatorId ?? "")|\(name)|\(message)" }
    var displayLabel: String { name.isEmpty ? discoverSourceLabel(source) : name }

    enum CodingKeys: String, CodingKey { case creatorId, source, name, message, status }

    init(creatorId: String? = nil, source: String = "", name: String = "", message: String = "", status: Int? = nil) {
        self.creatorId = creatorId; self.source = source; self.name = name; self.message = message; self.status = status
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creatorId = c.flexStr(.creatorId)
        self.source = c.str(.source)
        self.name = c.str(.name)
        self.message = c.str(.message)
        self.status = c.int(.status)
    }
}

struct DiscoverFeed: Codable, Hashable {
    var creators: [DiscoverCreator]
    var items: [DiscoverItem]
    var errors: [DiscoverFeedError]
    var updatedAt: Double

    enum CodingKeys: String, CodingKey { case creators, items, errors, updatedAt }

    init(creators: [DiscoverCreator] = [], items: [DiscoverItem] = [], errors: [DiscoverFeedError] = [], updatedAt: Double = 0) {
        self.creators = creators; self.items = items; self.errors = errors; self.updatedAt = updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creators = c.arr(.creators)
        self.items = c.arr(.items)
        self.errors = c.arr(.errors)
        self.updatedAt = c.dbl(.updatedAt, 0)
    }
}

struct DiscoverBrowseResult: Codable, Hashable {
    var query: String
    var sources: [String]
    var creators: [DiscoverCreator]
    var items: [DiscoverItem]
    var errors: [DiscoverFeedError]

    enum CodingKeys: String, CodingKey { case query, sources, creators, items, errors }

    init(query: String = "", sources: [String] = [], creators: [DiscoverCreator] = [], items: [DiscoverItem] = [], errors: [DiscoverFeedError] = []) {
        self.query = query; self.sources = sources; self.creators = creators; self.items = items; self.errors = errors
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.query = c.str(.query)
        self.sources = c.arr(.sources)
        self.creators = c.arr(.creators)
        self.items = c.arr(.items)
        self.errors = c.arr(.errors)
    }
}

struct DiscoverVideoChapter: Equatable, Hashable {
    let title: String
    let startSec: Double
    let endSec: Double?
}

struct DiscoverStoryboard: Equatable, Hashable {
    let width, height, cols, rows, count: Int
    let intervalMs: Double
    let sheets: [String]

    init?(json: [String: Any]?) {
        guard let json else { return nil }
        let int = { (key: String) in (json[key] as? NSNumber)?.intValue ?? 0 }
        width = int("width"); height = int("height"); cols = int("cols"); rows = int("rows"); count = int("count")
        intervalMs = (json["intervalMs"] as? NSNumber)?.doubleValue ?? 0
        sheets = (json["sheets"] as? [String] ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard width > 0, height > 0, cols > 0, rows > 0, count > 0, intervalMs > 0,
              !sheets.isEmpty, !sheets.contains(where: \.isEmpty) else { return nil }
    }

    init(width: Int, height: Int, cols: Int, rows: Int, count: Int, intervalMs: Double, sheets: [String]) {
        self.width = width; self.height = height; self.cols = cols; self.rows = rows
        self.count = count; self.intervalMs = intervalMs; self.sheets = sheets
    }
}

struct DiscoverRelatedItem: Identifiable, Equatable, Hashable {
    let id, source, title, creatorName, url, thumbnail: String
    let durationSec: Double?
    let isLive: Bool
}

struct DiscoverWatchPayload: Equatable {
    let streamUrl, title, webpageUrl, source, creatorName, thumbnail: String
    let durationSec: Double?
    let chapters: [DiscoverVideoChapter]
    let related: [DiscoverRelatedItem]
    var storyboard: DiscoverStoryboard? = nil
}

struct DiscoverFollowResponse: Codable, Hashable {
    var creator: DiscoverCreator?
    var creators: [DiscoverCreator]
    enum CodingKeys: String, CodingKey { case creator, creators }

    init(creator: DiscoverCreator? = nil, creators: [DiscoverCreator] = []) {
        self.creator = creator; self.creators = creators
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creator = c.dec(.creator)
        self.creators = c.arr(.creators)
    }
}

struct DiscoverUnfollowResponse: Codable, Hashable {
    var removed: Bool
    var creators: [DiscoverCreator]
    enum CodingKeys: String, CodingKey { case removed, creators }

    init(removed: Bool = false, creators: [DiscoverCreator] = []) {
        self.removed = removed; self.creators = creators
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.removed = c.bool(.removed)
        self.creators = c.arr(.creators)
    }
}

struct CreatorChannelPage: Decodable {
    var creator: DiscoverCreator?
    var items: [DiscoverItem]
    var nextCursor: String?
    var hasMore: Bool
    var tabs: [String]
    var errors: [DiscoverFeedError]

    enum CodingKeys: String, CodingKey { case creator, items, nextCursor, hasMore, tabs, errors }

    init(
        creator: DiscoverCreator? = nil, items: [DiscoverItem] = [], nextCursor: String? = nil,
        hasMore: Bool = false, tabs: [String] = ["videos"], errors: [DiscoverFeedError] = []
    ) {
        self.creator = creator; self.items = items; self.nextCursor = nextCursor
        self.hasMore = hasMore; self.tabs = tabs; self.errors = errors
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creator = c.dec(.creator)
        self.items = c.arr(.items)
        self.nextCursor = c.optStr(.nextCursor)
        self.hasMore = c.bool(.hasMore)
        self.tabs = c.dec(.tabs) ?? ["videos"]
        self.errors = c.arr(.errors)
    }
}

private struct DiscoverCreatorsListResponse: Decodable {
    var creators: [DiscoverCreator]
    enum CodingKeys: String, CodingKey { case creators }
    init(from decoder: Decoder) throws {
        self.creators = (try decoder.container(keyedBy: CodingKeys.self)).arr(.creators)
    }
}

// MARK: - Inline Save Feedback

enum InlineSaveState: Equatable {
    case idle, saving, saved(String), failed(String)
}

// MARK: - Loopback HTTP API Client

struct LoopbackApi {
    let baseURL: URL
    private let session: URLSession
    private let transportProvider: () -> WorkerRPCTransport?

    init(
        baseURL: URL,
        session: URLSession = .shared,
        transportProvider: @escaping () -> WorkerRPCTransport? = { WorkerRPCTransport.current }
    ) {
        self.baseURL = baseURL
        self.session = session
        self.transportProvider = transportProvider
    }

    func identify(url: String) async throws -> IdentifyResult {
        try await postJSON("v1/identify", body: ["url": url], timeout: 60)
    }

    func acquire(id: String, title: String, url: String, page: Bool, audio: Bool, music: MusicMeta? = nil) async throws -> AcquireJob {
        var source: [String: Any] = ["url": url, "page": page]
        if audio { source["audio"] = true }
        var payload: [String: Any] = ["id": id, "title": title, "source": source]
        if let music {
            var musicDict: [String: Any] = [:]
            if let t = music.title, !t.isEmpty { musicDict["title"] = t }
            if let a = music.artist, !a.isEmpty { musicDict["artist"] = a }
            if !musicDict.isEmpty { payload["music"] = musicDict }
        }
        return try await postJSON("v1/acquire", body: payload, timeout: 30)
    }

    func listJobs() async throws -> [AcquireJob] {
        (try await getJSON("v1/jobs", timeout: 15) as JobsResponse).jobs
    }

    func cancelJob(jobId: String) async throws {
        let encoded = jobId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? jobId
        _ = try await requestRaw(method: "DELETE", path: "v1/jobs/\(encoded)", body: nil, timeout: 15)
    }

    func retryJob(jobId: String) async throws -> AcquireJob {
        let encoded = jobId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? jobId
        return try await postJSON("v1/jobs/\(encoded)/retry", body: [:], timeout: 15)
    }

    func resumeJobs() async throws -> Int {
        struct ResumeResponse: Decodable { var resumed: Int? }
        return (try await postJSON("v1/jobs/resume", body: [:], timeout: 10) as ResumeResponse).resumed ?? 0
    }

    func searchSources(query: String, sources: [MediaSourceKind]) async throws -> SourceSearchResponse {
        try await postJSON("v1/search/sources", body: ["query": query, "sources": sources.map(\.rawValue), "stream": false], timeout: 45)
    }

    func browseSoulseek(peer: String, refresh: Bool = false) async throws -> SoulseekShelf {
        var payload: [String: Any] = ["peer": peer, "username": peer]
        if refresh { payload["refresh"] = true }
        return try await postJSON("v1/providers/soulseek/browse", body: payload, timeout: 45)
    }

    func mirrorSoulseek(peer: String, files: [[String: Any]], title: String? = nil) async throws -> AcquireJob {
        var payload: [String: Any] = ["peer": peer, "username": peer, "files": files]
        if let title, !title.isEmpty { payload["title"] = title }
        return try await postJSON("v1/providers/soulseek/mirror", body: payload, timeout: 30)
    }

    func mirrorYouTube(artist: String, album: String, year: String? = nil, tracks: [[String: Any]]) async throws -> AcquireJob {
        var payload: [String: Any] = ["artist": artist, "album": album, "tracks": tracks]
        if let year, !year.isEmpty { payload["year"] = year }
        return try await postJSON("v1/providers/youtube/mirror", body: payload, timeout: 30)
    }

    func mirrorSoundCloud(artist: String, album: String, tracks: [[String: Any]]) async throws -> AcquireJob {
        try await postJSON("v1/providers/soundcloud/mirror", body: ["artist": artist, "album": album, "tracks": tracks], timeout: 30)
    }

    func mirrorRumble(title: String, url: String, rumbleId: String?, audio: Bool) async throws -> AcquireJob {
        var payload: [String: Any] = ["title": title, "url": url, "audio": audio]
        if let rumbleId, !rumbleId.isEmpty { payload["rumbleId"] = rumbleId }
        return try await postJSON("v1/providers/rumble/mirror", body: payload, timeout: 30)
    }

    func getSettings() async throws -> SoulseekSettings {
        SoulseekSettings.decode(from: try await requestRaw(method: "GET", path: "v1/settings", body: nil, timeout: 15))
    }

    func updateSoulseekSettings(user: String, password: String?, share: Bool) async throws -> SoulseekSettings {
        var payload: [String: Any] = ["slskUser": user, "slskShare": share]
        if let password, !password.isEmpty { payload["slskPass"] = password }
        return SoulseekSettings.decode(from: try await requestRaw(method: "PUT", path: "v1/settings", body: payload, timeout: 20))
    }

    func getRelaySettings() async throws -> RelaySettingsSnapshot {
        RelaySettingsSnapshot.decode(from: try await requestRaw(method: "GET", path: "v1/settings", body: nil, timeout: 15))
    }

    func updateRelaySettings(_ payload: [String: Any]) async throws -> RelaySettingsSnapshot {
        RelaySettingsSnapshot.decode(from: try await requestRaw(method: "PUT", path: "v1/settings", body: payload, timeout: 20))
    }

    // MARK: - Discover v2

    func listDiscoverCreators() async throws -> [DiscoverCreator] {
        (try await getJSON("v1/discover/creators", timeout: 15) as DiscoverCreatorsListResponse).creators
    }

    func followDiscoverCreator(url: String, name: String? = nil) async throws -> DiscoverFollowResponse {
        var payload: [String: Any] = ["url": url]
        if let trimmed = name?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty { payload["name"] = trimmed }
        return try await postJSON("v1/discover/creators", body: payload, timeout: 30)
    }

    func unfollowDiscoverCreator(id: String) async throws -> DiscoverUnfollowResponse {
        let data = try await requestRaw(method: "DELETE", path: "v1/discover/creators", percentEncodedTail: percentEncodePathSegment(id), body: nil, timeout: 15)
        return try decode(DiscoverUnfollowResponse.self, from: data)
    }

    func getDiscoverFeed(source: String? = nil, creatorId: String? = nil, refresh: Bool = false, limit: Int = 40) async throws -> DiscoverFeed {
        var queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        if let s = source?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { queryItems.append(URLQueryItem(name: "source", value: s)) }
        if let c = creatorId?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty { queryItems.append(URLQueryItem(name: "creator", value: c)) }
        if refresh { queryItems.append(URLQueryItem(name: "refresh", value: "1")) }
        return try await getJSON("v1/discover/feed", queryItems: queryItems, timeout: 30)
    }

    func creatorChannel(url: String, source: String? = nil, creatorId: String? = nil, tab: String? = nil, cursor: String? = nil) async throws -> CreatorChannelPage {
        var payload: [String: Any] = ["url": url]
        if let source, !source.isEmpty { payload["source"] = source }
        if let creatorId, !creatorId.isEmpty { payload["creatorId"] = creatorId }
        if let tab, !tab.isEmpty { payload["tab"] = tab }
        if let cursor, !cursor.isEmpty { payload["cursor"] = cursor }
        return try await postJSON("v1/discover/channel", body: payload, timeout: 45)
    }

    func browseDiscover(query: String, sources: [String] = ["youtube", "soundcloud", "rumble"], limit: Int = 12) async throws -> DiscoverBrowseResult {
        try await postJSON("v1/discover/browse", body: ["query": query, "sources": sources, "limit": limit], timeout: 45)
    }

    func discoverStoryboard(url: String) async throws -> DiscoverStoryboard? {
        let data = try await requestRaw(method: "POST", path: "v1/discover/watch", body: ["url": url, "storyboardOnly": true], timeout: 20)
        let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        return DiscoverStoryboard(json: obj?["storyboard"] as? [String: Any])
    }

    func watchDiscover(url: String, source: String, audioOnly: Bool = false) async throws -> DiscoverWatchPayload {
        let data = try await requestRaw(method: "POST", path: "v1/discover/watch", body: ["url": url, "source": source, "audioOnly": audioOnly], timeout: 45)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AppFailure("Unexpected response from stream resolver.")
        }
        let resolved = resolveStreamURL(obj["streamUrl"] as? String ?? "")
        guard !resolved.isEmpty else {
            throw AppFailure(obj["error"] as? String ?? "No playable stream URL returned.")
        }
        func trim(_ dict: [String: Any], _ key: String) -> String {
            (dict[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }
        func num(_ dict: [String: Any], _ keys: [String]) -> Double? {
            for k in keys { if let v = (dict[k] as? NSNumber)?.doubleValue { return v } }
            return nil
        }
        func posDur(_ dict: [String: Any]) -> Double? {
            num(dict, ["duration", "durationSec"]).flatMap { ($0.isFinite && $0 > 0) ? $0 : nil }
        }
        func creator(_ dict: [String: Any], nestedFirst: Bool) -> String {
            let nested = (dict["creator"] as? [String: Any]).map { trim($0, "name") } ?? ""
            let flat = trim(dict, "creatorName")
            return nestedFirst ? (nested.isEmpty ? flat : nested) : (flat.isEmpty ? nested : flat)
        }

        let webpage = trim(obj, "webpageUrl")
        let src = trim(obj, "source")
        let resolvedSource = src.isEmpty ? source : src

        let chapters: [DiscoverVideoChapter] = (obj["chapters"] as? [[String: Any]] ?? []).enumerated().compactMap { idx, item in
            guard let start = num(item, ["startSec", "startTime", "start_time"]), start.isFinite, start >= 0 else { return nil }
            let endSec = num(item, ["endSec", "endTime", "end_time"]).flatMap { ($0.isFinite && $0 > start) ? $0 : nil }
            let t = trim(item, "title")
            return DiscoverVideoChapter(title: t.isEmpty ? "Chapter \(idx + 1)" : t, startSec: start, endSec: endSec)
        }

        let related: [DiscoverRelatedItem] = (obj["related"] as? [[String: Any]] ?? []).compactMap { item in
            let itemUrl = trim(item, "url"), itemTitle = trim(item, "title")
            guard !itemUrl.isEmpty, !itemTitle.isEmpty else { return nil }
            let itemId = trim(item, "id"), itemSrc = trim(item, "source")
            return DiscoverRelatedItem(
                id: itemId.isEmpty ? itemUrl : itemId,
                source: itemSrc.isEmpty ? resolvedSource : itemSrc,
                title: itemTitle,
                creatorName: creator(item, nestedFirst: false),
                url: itemUrl,
                thumbnail: trim(item, "thumbnail"),
                durationSec: posDur(item),
                isLive: (item["isLive"] as? NSNumber)?.boolValue ?? false
            )
        }

        return DiscoverWatchPayload(
            streamUrl: resolved,
            title: trim(obj, "title"),
            webpageUrl: webpage.isEmpty ? url : webpage,
            source: resolvedSource,
            creatorName: creator(obj, nestedFirst: true),
            thumbnail: trim(obj, "thumbnail"),
            durationSec: posDur(obj),
            chapters: chapters,
            related: related,
            storyboard: DiscoverStoryboard(json: obj["storyboard"] as? [String: Any])
        )
    }

    // MARK: - Transport

    func resolveStreamURL(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if trimmed.hasPrefix("/") {
            return URL(string: trimmed, relativeTo: baseURL)?.absoluteURL.absoluteString ?? trimmed
        }
        return trimmed
    }

    func getJSON<T: Decodable>(_ path: String, queryItems: [URLQueryItem] = [], percentEncodedTail: String? = nil, timeout: TimeInterval) async throws -> T {
        let data = try await requestRaw(method: "GET", path: path, queryItems: queryItems, percentEncodedTail: percentEncodedTail, body: nil, timeout: timeout)
        return try decode(T.self, from: data)
    }

    func postJSON<T: Decodable>(_ path: String, body: [String: Any], timeout: TimeInterval) async throws -> T {
        try decode(T.self, from: try await requestRaw(method: "POST", path: path, body: body, timeout: timeout))
    }

    func putJSON<T: Decodable>(_ path: String, body: [String: Any], timeout: TimeInterval) async throws -> T {
        try decode(T.self, from: try await requestRaw(method: "PUT", path: path, body: body, timeout: timeout))
    }

    func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do { return try JSONDecoder().decode(type, from: data) } catch {
            throw AppFailure("Unexpected response from peer engine: \(error.localizedDescription)")
        }
    }

    func makeURL(path: String, queryItems: [URLQueryItem] = [], percentEncodedTail: String? = nil) throws -> URL {
        guard var components = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false) else {
            throw AppFailure("Invalid peer engine URL.")
        }
        if let tail = percentEncodedTail {
            let prefix = components.percentEncodedPath.hasSuffix("/") ? components.percentEncodedPath : components.percentEncodedPath + "/"
            components.percentEncodedPath = prefix + tail
        }
        if !queryItems.isEmpty { components.queryItems = queryItems }
        guard let url = components.url else { throw AppFailure("Invalid peer engine URL.") }
        return url
    }

    func requestRaw(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        percentEncodedTail: String? = nil,
        body: [String: Any]?,
        timeout: TimeInterval
    ) async throws -> Data {
        if session === URLSession.shared,
           let transport = transportProvider(),
           let ipcResult = try await Self.dispatchViaHRPC(
               transport: transport, method: method, path: path,
               queryItems: queryItems, percentEncodedTail: percentEncodedTail, body: body
           ) {
            return ipcResult
        }
        let url = try makeURL(path: path, queryItems: queryItems, percentEncodedTail: percentEncodedTail)
        if session === URLSession.shared, url.host?.lowercased() == "peartube.ipc" {
            throw WorkerError(message: "The P2P worker is closed.")
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if let errObj = decodeJSONObject(data), let msg = errObj["error"] as? String, !msg.isEmpty {
                throw AppFailure(msg)
            }
            throw AppFailure("Peer engine answered HTTP \(http.statusCode)")
        }
        return data
    }

    private static func dispatchViaHRPC(
        transport: WorkerRPCTransport,
        method: String,
        path: String,
        queryItems: [URLQueryItem],
        percentEncodedTail: String?,
        body: [String: Any]?
    ) async throws -> Data? {
        let normalized = normalizeLoopbackPath(path, percentEncodedTail: percentEncodedTail)
        if method.uppercased() == "POST" && normalized == "/v1/search/sources" {
            do {
                let stream = try await transport.controlStream("search.sources", params: body ?? [:])
                var doneData: Any?
                for try await chunk in stream {
                    if let frame = decodeJSONObject(chunk), (frame["event"] as? String) == "done", let dataObj = frame["data"] {
                        doneData = dataObj
                    }
                }
                guard let doneData else { throw AppFailure("Source search ended without summary.") }
                return try JSONSerialization.data(withJSONObject: doneData)
            } catch let err as AppFailure {
                throw err
            } catch {
                throw AppFailure(error.localizedDescription)
            }
        }
        guard let mapped = mapLoopbackRouteToHRPC(
            method: method, path: path, queryItems: queryItems, percentEncodedTail: percentEncodedTail, body: body
        ) else { return nil }
        do { return try await transport.controlCallRaw(mapped.method, params: mapped.params) } catch {
            throw AppFailure(error.localizedDescription)
        }
    }
}

func normalizeLoopbackPath(_ path: String, percentEncodedTail: String? = nil) -> String {
    var out = path.hasPrefix("/") ? path : "/\(path)"
    if let tail = percentEncodedTail, !tail.isEmpty {
        if !out.hasSuffix("/") { out += "/" }
        out += tail
    }
    return out
}

private func queryItemsToParams(_ queryItems: [URLQueryItem]) -> [String: Any] {
    var out: [String: Any] = [:]
    for item in queryItems {
        let val = item.value ?? ""
        if item.name == "refresh" {
            out[item.name] = (val == "1" || val.lowercased() == "true")
        } else if (item.name == "limit" || item.name == "skip"), let n = Int(val) {
            out[item.name] = n
        } else {
            out[item.name] = val
        }
    }
    return out
}

func mapLoopbackRouteToHRPC(
    method: String,
    path: String,
    queryItems: [URLQueryItem] = [],
    percentEncodedTail: String? = nil,
    body: [String: Any]? = nil
) -> (method: String, params: [String: Any])? {
    let verb = method.uppercased()
    let fullPath = normalizeLoopbackPath(path, percentEncodedTail: percentEncodedTail)
    let payload = body ?? [:]

    switch (verb, fullPath) {
    case ("GET", "/v1/settings"): return ("settings.get", [:])
    case ("PUT", "/v1/settings"): return ("settings.update", payload)
    case ("POST", "/v1/identify"): return ("identify", payload)
    case ("POST", "/v1/acquire"): return ("acquire", payload)
    case ("GET", "/v1/jobs"): return ("jobs.list", [:])
    case ("POST", "/v1/jobs/resume"): return ("jobs.resume", [:])
    case ("GET", "/v1/plugins"): return ("plugins.list", [:])
    case ("POST", "/v1/mirror"): return ("mirror.run", payload)
    case ("GET", "/v1/discover/creators"): return ("discover.creators.list", [:])
    case ("POST", "/v1/discover/creators"): return ("discover.creators.add", payload)
    case ("GET", "/v1/discover/feed"): return ("discover.feed", queryItemsToParams(queryItems))
    case ("POST", "/v1/discover/browse"): return ("discover.browse", payload)
    case ("POST", "/v1/discover/watch"): return ("discover.watch", payload)
    case ("POST", "/v1/discover/channel"): return ("discover.channel", payload)
    case ("GET", "/v1/external/config"): return ("external.config.get", [:])
    case ("PUT", "/v1/external/config"): return ("external.config.put", payload)
    case ("POST", "/v1/external/test"): return ("external.test", payload)
    case ("POST", "/v1/external/search"): return ("external.search", payload)
    case ("POST", "/v1/external/resolve"): return ("external.resolve", payload)
    case ("POST", "/v1/external/refresh"): return ("external.refresh", payload)
    case ("POST", "/v1/external/play"): return ("external.play", payload)
    case ("POST", "/v1/external/prewarm"): return ("external.prewarm", payload)
    case ("POST", "/v1/external/save"): return ("external.save", payload)
    case ("GET", "/v1/catalog/browse"): return ("catalog.browse", queryItemsToParams(queryItems))
    case ("GET", "/v1/meta/sources"): return ("meta.sources.list", [:])
    case ("POST", "/v1/meta/sources"): return ("meta.sources.add", payload)
    case ("GET", "/v1/meta/search"): return ("meta.search", queryItemsToParams(queryItems))
    case ("POST", "/v1/meta/cache"): return ("meta.cache", payload)
    case ("GET", "/v1/chromecast/devices"): return ("chromecast.devices", [:])
    case ("POST", "/v1/chromecast/discover"): return ("chromecast.discover", payload)
    case ("GET", "/v1/chromecast/status"): return ("chromecast.status", [:])
    case ("POST", "/v1/chromecast/play"): return ("chromecast.play", payload)
    case ("POST", "/v1/chromecast/control"): return ("chromecast.control", payload)
    case ("POST", "/v1/chromecast/stop"): return ("chromecast.stop", [:])
    default: break
    }

    func segment(_ expectedVerb: String, prefix: String, suffix: String = "") -> String? {
        guard verb == expectedVerb, fullPath.hasPrefix(prefix), suffix.isEmpty || fullPath.hasSuffix(suffix) else { return nil }
        let raw = String(fullPath.dropFirst(prefix.count).dropLast(suffix.count))
        return raw.isEmpty ? nil : (raw.removingPercentEncoding ?? raw)
    }

    if let id = segment("DELETE", prefix: "/v1/jobs/") { return ("jobs.delete", ["id": id]) }
    if let id = segment("POST", prefix: "/v1/jobs/", suffix: "/retry") { return ("jobs.retry", ["id": id]) }
    if let name = segment("POST", prefix: "/v1/plugins/", suffix: "/run") { return ("plugins.run", ["name": name, "params": payload]) }
    if let rest = segment("POST", prefix: "/v1/providers/"), let slash = rest.firstIndex(of: "/") {
        let name = String(rest[..<slash]), op = String(rest[rest.index(after: slash)...])
        if ["search", "browse", "mirror"].contains(op), !name.isEmpty {
            var merged = payload; merged["name"] = name
            return ("providers.\(op)", merged)
        }
    }
    if let id = segment("DELETE", prefix: "/v1/discover/creators/") { return ("discover.creators.delete", ["id": id]) }
    if let id = segment("GET", prefix: "/v1/catalog/title/") {
        var params = queryItemsToParams(queryItems); params["id"] = id
        return ("catalog.title", params)
    }
    if let id = segment("GET", prefix: "/v1/catalog/similar/") {
        var params = queryItemsToParams(queryItems); params["id"] = id
        return ("catalog.similar", params)
    }
    if let key = segment("DELETE", prefix: "/v1/meta/sources/") { return ("meta.sources.delete", ["key": key]) }
    if let id = segment("GET", prefix: "/v1/meta/card/") { return ("meta.card", ["id": id]) }
    if let id = segment("GET", prefix: "/v1/meta/detail/") { return ("meta.detail", ["id": id]) }
    if verb == "GET", fullPath.hasPrefix("/v1/meta/list/") {
        let rest = String(fullPath.dropFirst("/v1/meta/list/".count))
        if let slash = rest.firstIndex(of: "/") {
            let kind = String(rest[..<slash]), slug = String(rest[rest.index(after: slash)...])
            if !kind.isEmpty, !slug.isEmpty {
                return ("meta.list", ["kind": kind.removingPercentEncoding ?? kind, "slug": slug.removingPercentEncoding ?? slug])
            }
        }
    }
    return nil
}

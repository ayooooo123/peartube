import Foundation

// MARK: - Shared URL & Link Extraction

/// Extracts a supported URL, PearTube URI, or 64-hex channel key from raw text
/// (e.g., SoundCloud share sheets, YouTube/Rumble links, `peartube://add?url=…`, or bare keys).
func extractSharedURL(from text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }

    // 1. Unwrap `peartube://add?url=<encoded>` deep link first.
    if let unwrapped = extractAddDeepLinkTarget(from: trimmed) {
        return unwrapped
    }

    // 2. Look for an embedded `peartube://add?url=...` inside share text.
    if let range = trimmed.range(of: "peartube://[^\\s]+", options: [.regularExpression, .caseInsensitive]) {
        let candidate = stripTrailingPunctuation(String(trimmed[range]))
        if let unwrapped = extractAddDeepLinkTarget(from: candidate) {
            return unwrapped
        }
        return candidate
    }

    // 3. Look for an http(s):// URL anywhere in the text (SoundCloud, YouTube, Rumble, direct links).
    if let range = trimmed.range(of: "https?://[^\\s<>\"'\\u{200B}-\\u{200D}\\u{FEFF}]+", options: [.regularExpression, .caseInsensitive]) {
        let candidate = stripTrailingPunctuation(String(trimmed[range]))
        if let url = URL(string: candidate), let host = url.host, !host.isEmpty {
            return candidate
        }
    }

    // 4. Bare 64-character hex channel key (or standalone 64-hex token in text).
    if trimmed.count == 64 && trimmed.allSatisfy(\.isHexDigit) {
        return trimmed.lowercased()
    }
    if let range = trimmed.range(of: "(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])", options: .regularExpression) {
        return String(trimmed[range]).lowercased()
    }

    return nil
}

/// If `raw` is a `peartube://add?url=<encoded>` deep link, returns the decoded target URL/key.
func extractAddDeepLinkTarget(from raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.lowercased().hasPrefix("peartube://add") else { return nil }
    guard let components = URLComponents(string: trimmed) else { return nil }
    guard components.scheme?.lowercased() == "peartube",
          components.host?.lowercased() == "add" else { return nil }
    guard let rawParam = components.queryItems?.first(where: { $0.name == "url" })?.value else { return nil }
    let value = rawParam.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { return nil }
    if value.lowercased().hasPrefix("peartube://add") { return nil }
    return extractSharedURL(from: value) ?? value
}

/// Returns true when a trimmed string is an http(s) web or file URL.
func isHTTPURL(_ raw: String) -> Bool {
    let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return lower.hasPrefix("http://") || lower.hasPrefix("https://")
}

/// Builds a `peartube://add?url=<encoded>` deep link for forwarding from Share Extensions.
func makeAddDeepLink(for target: String) -> URL? {
    let allowed = CharacterSet.urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+#?"))
    guard let encoded = target.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
    return URL(string: "peartube://add?url=\(encoded)")
}

private func stripTrailingPunctuation(_ raw: String) -> String {
    var result = raw
    let trimChars: Set<Character> = [".", ",", ";", ":", "!", "?", "\"", "'", ">", "»", "”", "’"]
    while let last = result.last {
        if trimChars.contains(last) {
            result.removeLast()
        } else if last == ")" {
            let opens = result.filter { $0 == "(" }.count
            let closes = result.filter { $0 == ")" }.count
            if closes > opens { result.removeLast() } else { break }
        } else if last == "]" {
            let opens = result.filter { $0 == "[" }.count
            let closes = result.filter { $0 == "]" }.count
            if closes > opens { result.removeLast() } else { break }
        } else {
            break
        }
    }
    return result
}

// MARK: - Source Kinds

enum MediaSourceKind: String, CaseIterable, Codable, Hashable, Identifiable {
    case soulseek
    case youtube
    case soundcloud
    case rumble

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

struct FlexibleString: Decodable {
    let value: String?
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { value = nil; return }
        if let s = try? c.decode(String.self) { value = s; return }
        if let i = try? c.decode(Int.self) { value = String(i); return }
        if let d = try? c.decode(Double.self) { value = String(d); return }
        value = nil
    }
}

struct FlexibleDouble: Decodable {
    let value: Double?
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { value = nil; return }
        if let d = try? c.decode(Double.self) { value = d; return }
        if let i = try? c.decode(Int.self) { value = Double(i); return }
        if let s = try? c.decode(String.self), let d = Double(s) { value = d; return }
        value = nil
    }
}

struct FlexibleInt: Decodable {
    let value: Int?
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { value = nil; return }
        if let i = try? c.decode(Int.self) { value = i; return }
        if let d = try? c.decode(Double.self) { value = Int(d); return }
        if let s = try? c.decode(String.self), let i = Int(s) { value = i; return }
        value = nil
    }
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
        var kind: String?
        var site: String?
        var name: String?
        var uploader: String?
        var author: String?
        var duration: FlexibleDouble?
        var thumbnail: String?
        var size: FlexibleDouble?
        var audioOnly: Bool?
    }

    private struct LegacyPlain: Decodable {
        var id: String?
        var title: String?
    }

    private struct LegacyCandidate: Decodable {
        var id: String?
        var title: String?
    }

    enum CodingKeys: String, CodingKey {
        case kind, site, title, author, uploader, duration, audioOnly, id, music, match, thumbnail, size
        case link, plain, candidates
    }

    init(
        kind: String = "page",
        site: String = "",
        title: String = "",
        author: String = "",
        duration: Double? = nil,
        audioOnly: Bool = false,
        id: String = "",
        music: MusicMeta? = nil,
        match: IdentifyMatch? = nil,
        thumbnail: String? = nil,
        size: Double? = nil
    ) {
        self.kind = kind
        self.site = site
        self.title = title
        self.author = author
        self.duration = duration
        self.audioOnly = audioOnly
        self.id = id
        self.music = music
        self.match = match
        self.thumbnail = thumbnail
        self.size = size
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let legacyLink = try c.decodeIfPresent(LegacyLink.self, forKey: .link)
        let legacyPlain = try c.decodeIfPresent(LegacyPlain.self, forKey: .plain)
        let legacyCandidates = try c.decodeIfPresent([LegacyCandidate].self, forKey: .candidates) ?? []

        let decodedMatchObj = try? c.decodeIfPresent(IdentifyMatch.self, forKey: .match)
        let decodedMatchStr = (decodedMatchObj == nil) ? (try? c.decodeIfPresent(String.self, forKey: .match)) : nil
        let resolvedMatch: IdentifyMatch?
        if let m = decodedMatchObj {
            resolvedMatch = m
        } else if let mID = decodedMatchStr, !mID.isEmpty {
            let candTitle = legacyCandidates.first(where: { $0.id == mID })?.title ?? legacyPlain?.title ?? ""
            resolvedMatch = IdentifyMatch(id: mID, title: candTitle)
        } else {
            resolvedMatch = nil
        }

        let musicVal = try c.decodeIfPresent(MusicMeta.self, forKey: .music)
        let siteVal = (try c.decodeIfPresent(String.self, forKey: .site)) ?? legacyLink?.site ?? ""
        let kindVal = (try c.decodeIfPresent(String.self, forKey: .kind)) ?? legacyLink?.kind ?? "page"
        let titleVal = (try c.decodeIfPresent(String.self, forKey: .title))
            ?? resolvedMatch?.title
            ?? legacyPlain?.title
            ?? legacyLink?.name
            ?? ""
        let rawAuthor = try c.decodeIfPresent(String.self, forKey: .author)
        let rawUploader = try c.decodeIfPresent(String.self, forKey: .uploader)
        let authorVal = rawAuthor
            ?? rawUploader
            ?? musicVal?.artist
            ?? legacyLink?.author
            ?? legacyLink?.uploader
            ?? ""
        let durationVal = (try c.decodeIfPresent(FlexibleDouble.self, forKey: .duration))?.value
            ?? legacyLink?.duration?.value
        let idVal = (try c.decodeIfPresent(String.self, forKey: .id))
            ?? resolvedMatch?.id
            ?? legacyPlain?.id
            ?? ""
        let explicitAudio = (try c.decodeIfPresent(Bool.self, forKey: .audioOnly)) ?? legacyLink?.audioOnly
        let inferredAudio = siteVal.lowercased().contains("soundcloud") || siteVal.lowercased().contains("bandcamp")

        self.kind = kindVal
        self.site = siteVal
        self.title = titleVal
        self.author = authorVal
        self.duration = durationVal
        self.audioOnly = explicitAudio ?? inferredAudio
        self.id = idVal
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
    /// The files are saved: the job only waits for its import, so a Retry cannot start it again.
    var saved: Bool = false
    var created: Double

    var id: String { jobId }

    var isActive: Bool {
        switch status.lowercased() {
        case "queued", "copying", "running", "transferring", "announcing":
            return true
        default:
            return false
        }
    }

    var isFailed: Bool { status.lowercased() == "failed" }
    var isDone: Bool { status.lowercased() == "done" }

    var canRetry: Bool {
        isFailed && !saved && (retryable || plugin.lowercased() == "soulseek")
    }

    /// Why a Retry reply did not start the job again, or nil when it runs again.
    var retryRefusal: String? {
        if isActive { return nil }
        if let error, !error.isEmpty { return error }
        return "This download cannot be retried."
    }

    var progress: Double? {
        if let total, total > 0 {
            return min(1, max(0, bytes / total))
        }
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
        jobId: String,
        mediaId: String = "",
        title: String,
        plugin: String = "",
        sourceName: String = "",
        status: String,
        phase: String? = nil,
        bytes: Double = 0,
        total: Double? = nil,
        speed: Double = 0,
        peer: String? = nil,
        queuePlace: Int? = nil,
        file: String? = nil,
        fileIndex: Int? = nil,
        fileCount: Int? = nil,
        error: String? = nil,
        note: String? = nil,
        retryable: Bool = false,
        saved: Bool = false,
        created: Double = 0
    ) {
        self.jobId = jobId
        self.mediaId = mediaId
        self.title = title
        self.plugin = plugin
        self.sourceName = sourceName
        self.status = status
        self.phase = phase
        self.bytes = bytes
        self.total = total
        self.speed = speed
        self.peer = peer
        self.queuePlace = queuePlace
        self.file = file
        self.fileIndex = fileIndex
        self.fileCount = fileCount
        self.error = error
        self.note = note
        self.retryable = retryable
        self.saved = saved
        self.created = created
    }

    init(from decoder: Decoder) throws {
        let root = try decoder.container(keyedBy: CodingKeys.self)
        let c = (try? root.nestedContainer(keyedBy: CodingKeys.self, forKey: .job)) ?? root
        let idField = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.jobId = (try? c.decodeIfPresent(String.self, forKey: .jobId)) ?? (idField.isEmpty ? UUID().uuidString : idField)
        self.mediaId = idField
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "Untitled"
        self.plugin = (try? c.decodeIfPresent(String.self, forKey: .plugin)) ?? ""
        // `source` is a String on provider jobs and omitted (or an object) on generic acquirer jobs.
        self.sourceName = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "queued"
        self.phase = try? c.decodeIfPresent(String.self, forKey: .phase)
        self.bytes = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .bytes))?.value ?? 0
        self.total = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .total))?.value
        self.speed = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .speed))?.value ?? 0
        self.peer = try? c.decodeIfPresent(String.self, forKey: .peer)
        self.queuePlace = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .queuePlace))?.value
        self.file = try? c.decodeIfPresent(String.self, forKey: .file)
        self.fileIndex = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .fileIndex))?.value
        self.fileCount = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .fileCount))?.value
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
        self.note = try? c.decodeIfPresent(String.self, forKey: .note)
        self.retryable = (try? c.decodeIfPresent(Bool.self, forKey: .retryable)) ?? false
        self.saved = try c.decodeIfPresent(Bool.self, forKey: .saved) ?? false
        self.created = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .created))?.value ?? 0
    }
}

struct JobsResponse: Decodable {
    var jobs: [AcquireJob]
}

// MARK: - Plugins

struct PluginInfo: Identifiable, Decodable, Hashable {
    var name: String
    var description: String
    var searchable: Bool
    var available: Bool?
    var configured: Bool?

    var id: String { name }

    enum CodingKeys: String, CodingKey {
        case name, description, searchable, available, configured
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        self.description = (try? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
        self.searchable = (try? c.decodeIfPresent(Bool.self, forKey: .searchable)) ?? false
        self.available = try? c.decodeIfPresent(Bool.self, forKey: .available)
        self.configured = try? c.decodeIfPresent(Bool.self, forKey: .configured)
    }
}

struct PluginsResponse: Decodable {
    var plugins: [PluginInfo]
}

// MARK: - Unified Source Search

struct SourceCandidate: Identifiable, Decodable, Hashable {
    var source: String
    var title: String
    var url: String?
    // Soulseek fields
    var username: String?
    var filename: String?
    var slots: Bool
    var queue: Int
    var size: Double?
    var bitrate: Int?
    var sampleRate: Int?
    var bitDepth: Int?
    // Media & streaming provider fields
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
        source: String,
        title: String,
        url: String? = nil,
        artist: String? = nil,
        channel: String? = nil,
        length: Double? = nil,
        thumbnail: String? = nil
    ) {
        self.source = source
        self.title = title
        self.url = url
        self.slots = false
        self.queue = 0
        self.length = length
        self.artist = artist
        self.channel = channel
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
            if let value = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
                return value
            }
        }
        return ""
    }

    var fileExtension: String {
        guard let filename else { return "" }
        let normalized = filename.replacingOccurrences(of: "\\", with: "/")
        return URL(fileURLWithPath: normalized).pathExtension.uppercased()
    }

    var folderPath: String {
        guard let filename else { return "" }
        let normalized = filename.replacingOccurrences(of: "\\", with: "/")
        guard let lastSlash = normalized.lastIndex(of: "/") else { return "" }
        return String(normalized[..<lastSlash])
    }

    var folderDisplayName: String {
        let path = folderPath
        if path.isEmpty { return title }
        let parts = path.split(separator: "/").map(String.init).filter { !$0.hasPrefix("@@") }
        return parts.last ?? path
    }

    var qualityLabel: String {
        var parts: [String] = []
        let ext = fileExtension
        if !ext.isEmpty { parts.append(ext) }
        if let depth = bitDepth, let rate = sampleRate, depth > 0, rate > 0 {
            let khz = rate % 1000 == 0 ? "\(rate / 1000)" : String(format: "%.1f", Double(rate) / 1000.0)
            parts.append("\(depth)-bit/\(khz)kHz")
        } else if let br = bitrate, br > 0 {
            parts.append("\(br) kbps")
        }
        return parts.joined(separator: " · ")
    }

    enum CodingKeys: String, CodingKey {
        case source, title, url, username, peer, filename, slots, queue, size, bitrate
        case sampleRate, sample_rate, bitDepth, bit_depth, length, duration, lossy
        case videoId, trackId, rumbleId, id, artist, album, channel, author, uploader, thumbnail
    }

    init(
        source: String,
        title: String,
        url: String? = nil,
        username: String? = nil,
        filename: String? = nil,
        slots: Bool = false,
        queue: Int = 0,
        size: Double? = nil,
        bitrate: Int? = nil,
        sampleRate: Int? = nil,
        bitDepth: Int? = nil,
        length: Double? = nil,
        lossy: Bool? = nil,
        videoId: String? = nil,
        trackId: String? = nil,
        rumbleId: String? = nil,
        artist: String? = nil,
        album: String? = nil,
        channel: String? = nil,
        thumbnail: String? = nil
    ) {
        self.source = source
        self.title = title
        self.url = url
        self.username = username
        self.filename = filename
        self.slots = slots
        self.queue = queue
        self.size = size
        self.bitrate = bitrate
        self.sampleRate = sampleRate
        self.bitDepth = bitDepth
        self.length = length
        self.lossy = lossy
        self.videoId = videoId
        self.trackId = trackId
        self.rumbleId = rumbleId
        self.artist = artist
        self.album = album
        self.channel = channel
        self.thumbnail = thumbnail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let src = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        let fname = try? c.decodeIfPresent(String.self, forKey: .filename)
        let fallbackTitle = fname?.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? ""
        let rawTitle = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.source = src
        self.title = rawTitle.isEmpty ? fallbackTitle : rawTitle
        self.url = try? c.decodeIfPresent(String.self, forKey: .url)
        self.username = (try? c.decodeIfPresent(String.self, forKey: .username))
            ?? (try? c.decodeIfPresent(String.self, forKey: .peer))
        self.filename = fname
        self.slots = (try? c.decodeIfPresent(Bool.self, forKey: .slots)) ?? false
        self.queue = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .queue))?.value ?? 0
        self.size = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .size))?.value
        self.bitrate = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .bitrate))?.value
        self.sampleRate = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .sampleRate))?.value
            ?? (try? c.decodeIfPresent(FlexibleInt.self, forKey: .sample_rate))?.value
        self.bitDepth = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .bitDepth))?.value
            ?? (try? c.decodeIfPresent(FlexibleInt.self, forKey: .bit_depth))?.value
        self.length = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .length))?.value
            ?? (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .duration))?.value
        self.lossy = try? c.decodeIfPresent(Bool.self, forKey: .lossy)

        let genericID = (try? c.decodeIfPresent(FlexibleString.self, forKey: .id))?.value
        self.videoId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .videoId))?.value
            ?? (src == "youtube" ? genericID : nil)
        self.trackId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .trackId))?.value
            ?? (src == "soundcloud" ? genericID : nil)
        self.rumbleId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .rumbleId))?.value
            ?? (src == "rumble" ? genericID : nil)

        self.artist = (try? c.decodeIfPresent(String.self, forKey: .artist))
            ?? (try? c.decodeIfPresent(String.self, forKey: .author))
            ?? (try? c.decodeIfPresent(String.self, forKey: .uploader))
        self.album = try? c.decodeIfPresent(String.self, forKey: .album)
        self.channel = (try? c.decodeIfPresent(String.self, forKey: .channel))
            ?? (try? c.decodeIfPresent(String.self, forKey: .author))
            ?? (try? c.decodeIfPresent(String.self, forKey: .uploader))
        self.thumbnail = try? c.decodeIfPresent(String.self, forKey: .thumbnail)
    }
}

/// Groups Soulseek file hits from the same peer and folder into one album card.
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
            let peer = item.username ?? "peer"
            let folder = item.folderPath
            let key = "\(peer)|\(folder)"
            if buckets[key] == nil { order.append(key) }
            buckets[key, default: []].append(item)
        }
        return order.compactMap { key in
            guard let list = buckets[key], let first = list.first else { return nil }
            let peer = first.username ?? "peer"
            let total = list.reduce(0.0) { $0 + ($1.size ?? 0) }
            let quality = list.map(\.qualityLabel).first(where: { !$0.isEmpty }) ?? ""
            return SoulseekAlbumGroup(
                peer: peer,
                folderPath: first.folderPath,
                folderName: first.folderDisplayName,
                files: list,
                totalSize: total,
                slots: list.contains(where: \.slots),
                queue: list.map(\.queue).min() ?? 0,
                qualityLabel: quality
            )
        }
    }
}

struct SourceSearchResponse: Decodable {
    var query: String
    var sources: [String]
    var grouped: [String: [SourceCandidate]]
    var errors: [String: String]

    var totalResults: Int {
        grouped.values.reduce(0) { $0 + $1.count }
    }

    func results(for source: MediaSourceKind) -> [SourceCandidate] {
        grouped[source.rawValue] ?? []
    }

    /// This answer with `source`'s own answer merged in as it lands: its rows replace any earlier ones for it, and its
    /// error (the engine's per-source deadline included) is kept, so merging every source leaves each one's rows once.
    func merging(_ part: SourceSearchResponse?, from source: MediaSourceKind, error: String?) -> SourceSearchResponse {
        var merged = self
        let key = source.rawValue
        merged.grouped[key] = nil
        merged.errors[key] = nil
        if let part {
            let items = part.results(for: source)
            if !items.isEmpty { merged.grouped[key] = items }
            if let srcErr = part.errors[key], !srcErr.isEmpty { merged.errors[key] = srcErr }
        } else if let error, !error.isEmpty {
            merged.errors[key] = error
        }
        return merged
    }

    private struct ErrorItem: Decodable {
        var source: String?
        var message: String?
    }

    private struct ErrorObject: Decodable {
        var message: String?
        var error: String?
    }

    private struct BySourceObject: Decodable {
        var results: [SourceCandidate]?
        var candidates: [SourceCandidate]?
        var error: String?
    }

    enum CodingKeys: String, CodingKey {
        case query, sources, results, bySource, errors
    }

    init(query: String = "", sources: [String] = [], grouped: [String: [SourceCandidate]] = [:], errors: [String: String] = [:]) {
        self.query = query
        self.sources = sources
        self.grouped = grouped
        self.errors = errors
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.query = (try? c.decodeIfPresent(String.self, forKey: .query)) ?? ""
        self.sources = (try? c.decodeIfPresent([String].self, forKey: .sources)) ?? []

        var groupedMap: [String: [SourceCandidate]] = [:]
        var errorMap: [String: String] = [:]

        // Support `bySource` as `{ source: [SourceCandidate] }`, `{ source: { results: [...] } }`, or `{ source: Int }` with top-level `results`.
        if let dictArrays = try? c.decodeIfPresent([String: [SourceCandidate]].self, forKey: .bySource) {
            for (src, items) in dictArrays {
                groupedMap[src] = items.map { item in
                    var copy = item
                    if copy.source.isEmpty { copy.source = src }
                    return copy
                }
            }
        } else if let dictObjs = try? c.decodeIfPresent([String: BySourceObject].self, forKey: .bySource) {
            for (src, obj) in dictObjs {
                let list = obj.results ?? obj.candidates ?? []
                groupedMap[src] = list.map { item in
                    var copy = item
                    if copy.source.isEmpty { copy.source = src }
                    return copy
                }
                if let err = obj.error, !err.isEmpty {
                    errorMap[src] = err
                }
            }
        }

        if groupedMap.isEmpty, let flat = try? c.decodeIfPresent([SourceCandidate].self, forKey: .results) {
            for item in flat {
                let key = item.source.isEmpty ? "unknown" : item.source
                groupedMap[key, default: []].append(item)
            }
        }

        // Support `errors` as `{ source: "message" }`, `{ source: { message: "..." } }`, or `[{ source, message }]`.
        if let dictStr = try? c.decodeIfPresent([String: String].self, forKey: .errors) {
            for (k, v) in dictStr where !v.isEmpty { errorMap[k] = v }
        } else if let dictObj = try? c.decodeIfPresent([String: ErrorObject].self, forKey: .errors) {
            for (k, v) in dictObj {
                if let msg = v.message ?? v.error, !msg.isEmpty { errorMap[k] = msg }
            }
        } else if let list = try? c.decodeIfPresent([ErrorItem].self, forKey: .errors) {
            for item in list {
                if let src = item.source, !src.isEmpty, let msg = item.message, !msg.isEmpty {
                    errorMap[src] = msg
                }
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

    var leafName: String {
        let normalized = filename.replacingOccurrences(of: "\\", with: "/")
        return normalized.split(separator: "/").last.map(String.init) ?? filename
    }

    var folderPath: String {
        let normalized = filename.replacingOccurrences(of: "\\", with: "/")
        guard let slash = normalized.lastIndex(of: "/") else { return "" }
        return String(normalized[..<slash])
    }

    var folderName: String {
        let path = folderPath
        if path.isEmpty { return "Root" }
        let parts = path.split(separator: "/").map(String.init).filter { !$0.hasPrefix("@@") }
        return parts.last ?? path
    }

    var qualityLabel: String {
        let ext = URL(fileURLWithPath: filename.replacingOccurrences(of: "\\", with: "/")).pathExtension.uppercased()
        var parts: [String] = ext.isEmpty ? [] : [ext]
        if let depth = bitDepth, let rate = sampleRate, depth > 0, rate > 0 {
            let khz = rate % 1000 == 0 ? "\(rate / 1000)" : String(format: "%.1f", Double(rate) / 1000.0)
            parts.append("\(depth)-bit/\(khz)kHz")
        } else if let br = bitrate, br > 0 {
            parts.append("\(br) kbps")
        }
        return parts.joined(separator: " · ")
    }

    enum CodingKeys: String, CodingKey {
        case filename, path, size, bitrate, sampleRate, sample_rate, bitDepth, bit_depth, length, duration
    }

    init(filename: String, size: Double = 0, bitrate: Int? = nil, sampleRate: Int? = nil, bitDepth: Int? = nil, length: Double? = nil) {
        self.filename = filename
        self.size = size
        self.bitrate = bitrate
        self.sampleRate = sampleRate
        self.bitDepth = bitDepth
        self.length = length
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.filename = (try? c.decodeIfPresent(String.self, forKey: .filename))
            ?? (try? c.decodeIfPresent(String.self, forKey: .path))
            ?? ""
        self.size = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .size))?.value ?? 0
        self.bitrate = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .bitrate))?.value
        self.sampleRate = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .sampleRate))?.value
            ?? (try? c.decodeIfPresent(FlexibleInt.self, forKey: .sample_rate))?.value
        self.bitDepth = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .bitDepth))?.value
            ?? (try? c.decodeIfPresent(FlexibleInt.self, forKey: .bit_depth))?.value
        self.length = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .length))?.value
            ?? (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .duration))?.value
    }
}

struct SoulseekFolder: Identifiable, Decodable, Hashable {
    var path: String
    var name: String
    var files: [SoulseekFile]
    var totalSize: Double

    var id: String { path.isEmpty ? name : path }

    var qualityLabel: String {
        files.map(\.qualityLabel).first(where: { !$0.isEmpty }) ?? ""
    }

    enum CodingKeys: String, CodingKey {
        case path, folder, name, title, files, size, totalSize
    }

    init(path: String, name: String, files: [SoulseekFile], totalSize: Double? = nil) {
        self.path = path
        self.name = name
        self.files = files
        self.totalSize = totalSize ?? files.reduce(0) { $0 + $1.size }
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let pathVal = (try? c.decodeIfPresent(String.self, forKey: .path))
            ?? (try? c.decodeIfPresent(String.self, forKey: .folder))
            ?? ""
        let filesVal = (try? c.decodeIfPresent([SoulseekFile].self, forKey: .files)) ?? []
        let fallbackName = pathVal.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? "Album"
        let nameVal = (try? c.decodeIfPresent(String.self, forKey: .name))
            ?? (try? c.decodeIfPresent(String.self, forKey: .title))
            ?? fallbackName
        let sizeVal = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .totalSize))?.value
            ?? (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .size))?.value
            ?? filesVal.reduce(0) { $0 + $1.size }
        self.path = pathVal
        self.name = nameVal
        self.files = filesVal
        self.totalSize = sizeVal
    }
}

struct SoulseekShelf: Decodable, Hashable {
    var peer: String
    var files: [SoulseekFile]
    var folders: [SoulseekFolder]
    var tracks: Int
    var size: Double
    var cached: Bool

    enum CodingKeys: String, CodingKey {
        case peer, username, files, folders, tracks, size, cached
    }

    init(peer: String, files: [SoulseekFile] = [], folders: [SoulseekFolder]? = nil, tracks: Int? = nil, size: Double? = nil, cached: Bool = false) {
        self.peer = peer
        self.files = files
        self.folders = folders ?? Self.groupFolders(files)
        self.tracks = tracks ?? files.count
        self.size = size ?? files.reduce(0) { $0 + $1.size }
        self.cached = cached
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let peerVal = (try? c.decodeIfPresent(String.self, forKey: .peer))
            ?? (try? c.decodeIfPresent(String.self, forKey: .username))
            ?? ""
        let decodedFiles = (try? c.decodeIfPresent([SoulseekFile].self, forKey: .files)) ?? []
        let decodedFolders = try? c.decodeIfPresent([SoulseekFolder].self, forKey: .folders)
        let finalFolders: [SoulseekFolder]
        let finalFiles: [SoulseekFile]
        if let decodedFolders, !decodedFolders.isEmpty {
            finalFolders = decodedFolders
            finalFiles = decodedFiles.isEmpty ? decodedFolders.flatMap(\.files) : decodedFiles
        } else {
            finalFiles = decodedFiles
            finalFolders = Self.groupFolders(decodedFiles)
        }
        self.peer = peerVal
        self.files = finalFiles
        self.folders = finalFolders
        self.tracks = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .tracks))?.value ?? finalFiles.count
        self.size = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .size))?.value ?? finalFiles.reduce(0) { $0 + $1.size }
        self.cached = (try? c.decodeIfPresent(Bool.self, forKey: .cached)) ?? false
    }

    static func groupFolders(_ files: [SoulseekFile]) -> [SoulseekFolder] {
        var order: [String] = []
        var buckets: [String: [SoulseekFile]] = [:]
        for file in files {
            let folder = file.folderPath
            if buckets[folder] == nil { order.append(folder) }
            buckets[folder, default: []].append(file)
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
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return SoulseekSettings()
        }
        let nested = root["settings"] as? [String: Any]

        func readString(_ keys: [String]) -> String {
            for key in keys {
                if let s = root[key] as? String { return s }
                if let entry = nested?[key] as? [String: Any], let s = entry["value"] as? String { return s }
                if let s = nested?[key] as? String { return s }
            }
            return ""
        }

        func readBool(_ keys: [String]) -> Bool {
            for key in keys {
                if let b = root[key] as? Bool { return b }
                if let entry = nested?[key] as? [String: Any] {
                    if let b = entry["value"] as? Bool { return b }
                    if let b = entry["set"] as? Bool { return b }
                }
                if let b = nested?[key] as? Bool { return b }
            }
            return false
        }

        let user = readString(["soulseekUser", "slskUser"])
        let passStr = readString(["soulseekPassword", "slskPass"])
        let passSet = !passStr.isEmpty || readBool(["soulseekPasswordSet", "slskPassSet", "soulseekPassword", "slskPass"])
        let share = readBool(["soulseekShare", "slskShare"])
        return SoulseekSettings(user: user, passwordSet: passSet, share: share)
    }
}

// MARK: - Discover v2 Models

func discoverSourceLabel(_ source: String) -> String {
    switch source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "youtube": return "YouTube"
    case "soundcloud": return "SoundCloud"
    case "rumble": return "Rumble"
    case "soulseek": return "Soulseek"
    case "": return "Source"
    default:
        let s = source.trimmingCharacters(in: .whitespacesAndNewlines)
        return s.prefix(1).uppercased() + s.dropFirst()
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
    var displayName: String {
        if !name.isEmpty { return name }
        if !handle.isEmpty { return handle }
        return id
    }

    enum CodingKeys: String, CodingKey {
        case id, source, handle, name, url, channelId, avatar, banner, description, subscriberText, verified, followedAt, followed
    }

    init(
        id: String,
        source: String,
        handle: String = "",
        name: String = "",
        url: String = "",
        channelId: String = "",
        avatar: String = "",
        banner: String = "",
        description: String = "",
        subscriberText: String = "",
        verified: Bool = false,
        followedAt: Double = 0,
        followed: Bool? = nil
    ) {
        self.id = id
        self.source = source
        self.handle = handle
        self.name = name
        self.url = url
        self.channelId = channelId
        self.avatar = avatar
        self.banner = banner
        self.description = description
        self.subscriberText = subscriberText
        self.verified = verified
        self.followedAt = followedAt
        self.followed = followed
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .id))?.value ?? ""
        let rawSource = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        let rawHandle = (try? c.decodeIfPresent(String.self, forKey: .handle)) ?? ""
        let rawName = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        let rawUrl = (try? c.decodeIfPresent(String.self, forKey: .url)) ?? ""
        let rawChannelId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .channelId))?.value ?? ""
        self.id = rawId.isEmpty ? "\(rawSource):\(rawChannelId.isEmpty ? rawUrl : rawChannelId)" : rawId
        self.source = rawSource
        self.handle = rawHandle
        self.name = rawName.isEmpty ? (rawHandle.isEmpty ? self.id : rawHandle) : rawName
        self.url = rawUrl
        self.channelId = rawChannelId
        self.avatar = (try? c.decodeIfPresent(String.self, forKey: .avatar)) ?? ""
        self.banner = (try? c.decodeIfPresent(String.self, forKey: .banner)) ?? ""
        self.description = (try? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
        self.subscriberText = (try? c.decodeIfPresent(String.self, forKey: .subscriberText)) ?? ""
        self.verified = (try? c.decodeIfPresent(Bool.self, forKey: .verified)) ?? false
        self.followedAt = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .followedAt))?.value ?? 0
        self.followed = try? c.decodeIfPresent(Bool.self, forKey: .followed)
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
    var durationText: String? {
        guard let duration, duration > 0 else { return nil }
        return clock(duration * 1000)
    }

    enum CodingKeys: String, CodingKey {
        case id, source, kind, itemId, title, creatorId, creatorName, creatorUrl
        case url, thumbnail, duration, publishedAt, acquireId, audioOnly, music, inLibrary
    }

    init(
        id: String,
        source: String,
        kind: String = "video",
        itemId: String = "",
        title: String,
        creatorId: String = "",
        creatorName: String = "",
        creatorUrl: String = "",
        url: String = "",
        thumbnail: String = "",
        duration: Double? = nil,
        publishedAt: Double = 0,
        acquireId: String = "",
        audioOnly: Bool = false,
        music: MusicMeta? = nil,
        inLibrary: Bool = false
    ) {
        self.id = id
        self.source = source
        self.kind = kind
        self.itemId = itemId
        self.title = title
        self.creatorId = creatorId
        self.creatorName = creatorName
        self.creatorUrl = creatorUrl
        self.url = url
        self.thumbnail = thumbnail
        self.duration = duration
        self.publishedAt = publishedAt
        self.acquireId = acquireId
        self.audioOnly = audioOnly
        self.music = music
        self.inLibrary = inLibrary
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let src = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        let rawItemId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .itemId))?.value ?? ""
        let rawUrl = (try? c.decodeIfPresent(String.self, forKey: .url)) ?? ""
        let rawId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .id))?.value ?? ""
        let resolvedAudio = (try? c.decodeIfPresent(Bool.self, forKey: .audioOnly)) ?? (src.lowercased() == "soundcloud")
        let rawKind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? (resolvedAudio ? "audio" : "video")
        let rawTitle = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""

        self.id = rawId.isEmpty ? "\(src):\(rawItemId.isEmpty ? rawUrl : rawItemId)" : rawId
        self.source = src
        self.kind = rawKind
        self.itemId = rawItemId
        self.title = rawTitle.isEmpty ? "Untitled" : rawTitle
        self.creatorId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .creatorId))?.value ?? ""
        self.creatorName = (try? c.decodeIfPresent(String.self, forKey: .creatorName)) ?? discoverSourceLabel(src)
        self.creatorUrl = (try? c.decodeIfPresent(String.self, forKey: .creatorUrl)) ?? ""
        self.url = rawUrl
        self.thumbnail = (try? c.decodeIfPresent(String.self, forKey: .thumbnail)) ?? ""
        self.duration = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .duration))?.value
        self.publishedAt = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .publishedAt))?.value ?? 0
        self.acquireId = (try? c.decodeIfPresent(String.self, forKey: .acquireId)) ?? ""
        self.audioOnly = resolvedAudio
        self.music = try? c.decodeIfPresent(MusicMeta.self, forKey: .music)
        self.inLibrary = (try? c.decodeIfPresent(Bool.self, forKey: .inLibrary)) ?? false
    }
}

struct DiscoverFeedError: Codable, Identifiable, Hashable {
    var creatorId: String?
    var source: String
    var name: String
    var message: String
    var status: Int?

    var id: String { "\(source)|\(creatorId ?? "")|\(name)|\(message)" }
    var displayLabel: String {
        if !name.isEmpty { return name }
        return discoverSourceLabel(source)
    }

    enum CodingKeys: String, CodingKey {
        case creatorId, source, name, message, status
    }

    init(creatorId: String? = nil, source: String = "", name: String = "", message: String = "", status: Int? = nil) {
        self.creatorId = creatorId
        self.source = source
        self.name = name
        self.message = message
        self.status = status
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creatorId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .creatorId))?.value
        self.source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        self.message = (try? c.decodeIfPresent(String.self, forKey: .message)) ?? ""
        self.status = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .status))?.value
    }
}

struct DiscoverFeed: Codable, Hashable {
    var creators: [DiscoverCreator]
    var items: [DiscoverItem]
    var errors: [DiscoverFeedError]
    var updatedAt: Double

    enum CodingKeys: String, CodingKey {
        case creators, items, errors, updatedAt
    }

    init(
        creators: [DiscoverCreator] = [],
        items: [DiscoverItem] = [],
        errors: [DiscoverFeedError] = [],
        updatedAt: Double = 0
    ) {
        self.creators = creators
        self.items = items
        self.errors = errors
        self.updatedAt = updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creators = (try? c.decodeIfPresent([DiscoverCreator].self, forKey: .creators)) ?? []
        self.items = (try? c.decodeIfPresent([DiscoverItem].self, forKey: .items)) ?? []
        self.errors = (try? c.decodeIfPresent([DiscoverFeedError].self, forKey: .errors)) ?? []
        self.updatedAt = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .updatedAt))?.value ?? 0
    }
}

struct DiscoverBrowseResult: Codable, Hashable {
    var query: String
    var sources: [String]
    var creators: [DiscoverCreator]
    var items: [DiscoverItem]
    var errors: [DiscoverFeedError]

    enum CodingKeys: String, CodingKey {
        case query, sources, creators, items, errors
    }

    init(
        query: String = "",
        sources: [String] = [],
        creators: [DiscoverCreator] = [],
        items: [DiscoverItem] = [],
        errors: [DiscoverFeedError] = []
    ) {
        self.query = query
        self.sources = sources
        self.creators = creators
        self.items = items
        self.errors = errors
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.query = (try? c.decodeIfPresent(String.self, forKey: .query)) ?? ""
        self.sources = (try? c.decodeIfPresent([String].self, forKey: .sources)) ?? []
        self.creators = (try? c.decodeIfPresent([DiscoverCreator].self, forKey: .creators)) ?? []
        self.items = (try? c.decodeIfPresent([DiscoverItem].self, forKey: .items)) ?? []
        self.errors = (try? c.decodeIfPresent([DiscoverFeedError].self, forKey: .errors)) ?? []
    }
}

struct DiscoverVideoChapter: Equatable, Hashable {
    let title: String
    let startSec: Double
    let endSec: Double?
}

/// Sprite sheets of small frames at a fixed interval (YouTube storyboards). `sheets` are loopback
/// `/v1/discover/thumb/:token` paths, so frames take the same private route as Discover thumbnails.
struct DiscoverStoryboard: Equatable, Hashable {
    let width: Int
    let height: Int
    let cols: Int
    let rows: Int
    let count: Int
    let intervalMs: Double
    let sheets: [String]

    init?(json: [String: Any]?) {
        guard let json else { return nil }
        let int = { (key: String) in (json[key] as? NSNumber)?.intValue ?? 0 }
        width = int("width")
        height = int("height")
        cols = int("cols")
        rows = int("rows")
        count = int("count")
        intervalMs = (json["intervalMs"] as? NSNumber)?.doubleValue ?? 0
        sheets = (json["sheets"] as? [String] ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard width > 0, height > 0, cols > 0, rows > 0, count > 0, intervalMs > 0,
              !sheets.isEmpty, !sheets.contains(where: \.isEmpty) else { return nil }
    }

    init(width: Int, height: Int, cols: Int, rows: Int, count: Int, intervalMs: Double, sheets: [String]) {
        self.width = width
        self.height = height
        self.cols = cols
        self.rows = rows
        self.count = count
        self.intervalMs = intervalMs
        self.sheets = sheets
    }
}

struct DiscoverRelatedItem: Identifiable, Equatable, Hashable {
    let id: String
    let source: String
    let title: String
    let creatorName: String
    let url: String
    let thumbnail: String
    let durationSec: Double?
    let isLive: Bool
}

struct DiscoverWatchPayload: Equatable {
    let streamUrl: String
    let title: String
    let webpageUrl: String
    let source: String
    let creatorName: String
    let thumbnail: String
    let durationSec: Double?
    let chapters: [DiscoverVideoChapter]
    let related: [DiscoverRelatedItem]
    var storyboard: DiscoverStoryboard? = nil
}

struct DiscoverFollowResponse: Codable, Hashable {
    var creator: DiscoverCreator?
    var creators: [DiscoverCreator]

    enum CodingKeys: String, CodingKey {
        case creator, creators
    }

    init(creator: DiscoverCreator? = nil, creators: [DiscoverCreator] = []) {
        self.creator = creator
        self.creators = creators
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creator = try? c.decodeIfPresent(DiscoverCreator.self, forKey: .creator)
        self.creators = (try? c.decodeIfPresent([DiscoverCreator].self, forKey: .creators)) ?? []
    }
}

struct DiscoverUnfollowResponse: Codable, Hashable {
    var removed: Bool
    var creators: [DiscoverCreator]

    enum CodingKeys: String, CodingKey {
        case removed, creators
    }

    init(removed: Bool = false, creators: [DiscoverCreator] = []) {
        self.removed = removed
        self.creators = creators
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.removed = (try? c.decodeIfPresent(Bool.self, forKey: .removed)) ?? false
        self.creators = (try? c.decodeIfPresent([DiscoverCreator].self, forKey: .creators)) ?? []
    }
}

struct CreatorChannelPage: Decodable {
    var creator: DiscoverCreator?
    var items: [DiscoverItem]
    var nextCursor: String?
    var hasMore: Bool
    var tabs: [String]
    var errors: [DiscoverFeedError]

    enum CodingKeys: String, CodingKey {
        case creator, items, nextCursor, hasMore, tabs, errors
    }

    init(
        creator: DiscoverCreator? = nil,
        items: [DiscoverItem] = [],
        nextCursor: String? = nil,
        hasMore: Bool = false,
        tabs: [String] = ["videos"],
        errors: [DiscoverFeedError] = []
    ) {
        self.creator = creator
        self.items = items
        self.nextCursor = nextCursor
        self.hasMore = hasMore
        self.tabs = tabs
        self.errors = errors
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creator = try? c.decodeIfPresent(DiscoverCreator.self, forKey: .creator)
        self.items = (try? c.decodeIfPresent([DiscoverItem].self, forKey: .items)) ?? []
        self.nextCursor = try? c.decodeIfPresent(String.self, forKey: .nextCursor)
        self.hasMore = (try? c.decodeIfPresent(Bool.self, forKey: .hasMore)) ?? false
        self.tabs = (try? c.decodeIfPresent([String].self, forKey: .tabs)) ?? ["videos"]
        self.errors = (try? c.decodeIfPresent([DiscoverFeedError].self, forKey: .errors)) ?? []
    }
}

private struct DiscoverCreatorsListResponse: Decodable {
    var creators: [DiscoverCreator]

    enum CodingKeys: String, CodingKey {
        case creators
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.creators = (try? c.decodeIfPresent([DiscoverCreator].self, forKey: .creators)) ?? []
    }
}

// MARK: - Inline Save Feedback

enum InlineSaveState: Equatable {
    case idle
    case saving
    case saved(String)
    case failed(String)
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

    func acquire(
        id: String,
        title: String,
        url: String,
        page: Bool,
        audio: Bool,
        music: MusicMeta? = nil
    ) async throws -> AcquireJob {
        var source: [String: Any] = ["url": url, "page": page]
        if audio { source["audio"] = true }
        var payload: [String: Any] = [
            "id": id,
            "title": title,
            "source": source
        ]
        if let music {
            var musicDict: [String: Any] = [:]
            if let t = music.title, !t.isEmpty { musicDict["title"] = t }
            if let a = music.artist, !a.isEmpty { musicDict["artist"] = a }
            if !musicDict.isEmpty { payload["music"] = musicDict }
        }
        return try await postJSON("v1/acquire", body: payload, timeout: 30)
    }

    func listJobs() async throws -> [AcquireJob] {
        let response: JobsResponse = try await getJSON("v1/jobs", timeout: 15)
        return response.jobs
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
        let res: ResumeResponse = try await postJSON("v1/jobs/resume", body: [:], timeout: 10)
        return res.resumed ?? 0
    }

    func listPlugins() async throws -> [PluginInfo] {
        let response: PluginsResponse = try await getJSON("v1/plugins", timeout: 15)
        return response.plugins
    }

    func searchSources(query: String, sources: [MediaSourceKind]) async throws -> SourceSearchResponse {
        let payload: [String: Any] = [
            "query": query,
            "sources": sources.map(\.rawValue),
            "stream": false
        ]
        return try await postJSON("v1/search/sources", body: payload, timeout: 45)
    }

    func browseSoulseek(peer: String, refresh: Bool = false) async throws -> SoulseekShelf {
        var payload: [String: Any] = ["peer": peer, "username": peer]
        if refresh { payload["refresh"] = true }
        return try await postJSON("v1/providers/soulseek/browse", body: payload, timeout: 45)
    }

    func mirrorSoulseek(peer: String, files: [[String: Any]], title: String? = nil) async throws -> AcquireJob {
        var payload: [String: Any] = [
            "peer": peer,
            "username": peer,
            "files": files
        ]
        if let title, !title.isEmpty { payload["title"] = title }
        return try await postJSON("v1/providers/soulseek/mirror", body: payload, timeout: 30)
    }

    func mirrorYouTube(artist: String, album: String, year: String? = nil, tracks: [[String: Any]]) async throws -> AcquireJob {
        var payload: [String: Any] = [
            "artist": artist,
            "album": album,
            "tracks": tracks
        ]
        if let year, !year.isEmpty { payload["year"] = year }
        return try await postJSON("v1/providers/youtube/mirror", body: payload, timeout: 30)
    }

    func mirrorSoundCloud(artist: String, album: String, tracks: [[String: Any]]) async throws -> AcquireJob {
        let payload: [String: Any] = [
            "artist": artist,
            "album": album,
            "tracks": tracks
        ]
        return try await postJSON("v1/providers/soundcloud/mirror", body: payload, timeout: 30)
    }

    func mirrorRumble(title: String, url: String, rumbleId: String?, audio: Bool) async throws -> AcquireJob {
        var payload: [String: Any] = [
            "title": title,
            "url": url,
            "audio": audio
        ]
        if let rumbleId, !rumbleId.isEmpty { payload["rumbleId"] = rumbleId }
        return try await postJSON("v1/providers/rumble/mirror", body: payload, timeout: 30)
    }

    func getSettings() async throws -> SoulseekSettings {
        let data = try await requestRaw(method: "GET", path: "v1/settings", body: nil, timeout: 15)
        return SoulseekSettings.decode(from: data)
    }

    func updateSoulseekSettings(user: String, password: String?, share: Bool) async throws -> SoulseekSettings {
        var payload: [String: Any] = [
            "slskUser": user,
            "slskShare": share
        ]
        if let password, !password.isEmpty {
            payload["slskPass"] = password
        }
        let data = try await requestRaw(method: "PUT", path: "v1/settings", body: payload, timeout: 20)
        return SoulseekSettings.decode(from: data)
    }

    func getRelaySettings() async throws -> RelaySettingsSnapshot {
        let data = try await requestRaw(method: "GET", path: "v1/settings", body: nil, timeout: 15)
        return RelaySettingsSnapshot.decode(from: data)
    }

    func updateRelaySettings(_ payload: [String: Any]) async throws -> RelaySettingsSnapshot {
        let data = try await requestRaw(method: "PUT", path: "v1/settings", body: payload, timeout: 20)
        return RelaySettingsSnapshot.decode(from: data)
    }

    // MARK: - Discover v2

    func listDiscoverCreators() async throws -> [DiscoverCreator] {
        let response: DiscoverCreatorsListResponse = try await getJSON("v1/discover/creators", timeout: 15)
        return response.creators
    }

    func followDiscoverCreator(url: String, name: String? = nil) async throws -> DiscoverFollowResponse {
        var payload: [String: Any] = ["url": url]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["name"] = name.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return try await postJSON("v1/discover/creators", body: payload, timeout: 30)
    }

    func unfollowDiscoverCreator(id: String) async throws -> DiscoverUnfollowResponse {
        let unreserved = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        let encoded = id.addingPercentEncoding(withAllowedCharacters: unreserved) ?? id
        let data = try await requestRaw(
            method: "DELETE",
            path: "v1/discover/creators",
            percentEncodedTail: encoded,
            body: nil,
            timeout: 15
        )
        return try decode(DiscoverUnfollowResponse.self, from: data)
    }

    func getDiscoverFeed(
        source: String? = nil,
        creatorId: String? = nil,
        refresh: Bool = false,
        limit: Int = 40
    ) async throws -> DiscoverFeed {
        var queryItems: [URLQueryItem] = [URLQueryItem(name: "limit", value: String(limit))]
        if let source, !source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            queryItems.append(URLQueryItem(name: "source", value: source.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
        if let creatorId, !creatorId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            queryItems.append(URLQueryItem(name: "creator", value: creatorId.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
        if refresh {
            queryItems.append(URLQueryItem(name: "refresh", value: "1"))
        }
        let data = try await requestRaw(
            method: "GET",
            path: "v1/discover/feed",
            queryItems: queryItems,
            body: nil,
            timeout: 30
        )
        return try decode(DiscoverFeed.self, from: data)
    }

    func creatorChannel(
        url: String,
        source: String? = nil,
        creatorId: String? = nil,
        tab: String? = nil,
        cursor: String? = nil
    ) async throws -> CreatorChannelPage {
        var payload: [String: Any] = ["url": url]
        if let source, !source.isEmpty { payload["source"] = source }
        if let creatorId, !creatorId.isEmpty { payload["creatorId"] = creatorId }
        if let tab, !tab.isEmpty { payload["tab"] = tab }
        if let cursor, !cursor.isEmpty { payload["cursor"] = cursor }
        return try await postJSON("v1/discover/channel", body: payload, timeout: 45)
    }

    func browseDiscover(
        query: String,
        sources: [String] = ["youtube", "soundcloud", "rumble"],
        limit: Int = 12
    ) async throws -> DiscoverBrowseResult {
        let payload: [String: Any] = [
            "query": query,
            "sources": sources,
            "limit": limit
        ]
        return try await postJSON("v1/discover/browse", body: payload, timeout: 45)
    }

    /// Chapter frames for a YouTube title, fetched after the watch reply so playback never waits for them.
    /// The relay answers `{storyboard: null}` while a privacy mode blocks clearnet metadata.
    func discoverStoryboard(url: String) async throws -> DiscoverStoryboard? {
        let payload: [String: Any] = ["url": url, "storyboardOnly": true]
        let data = try await requestRaw(method: "POST", path: "v1/discover/watch", body: payload, timeout: 20)
        let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        return DiscoverStoryboard(json: obj?["storyboard"] as? [String: Any])
    }

    func watchDiscover(
        url: String,
        source: String,
        audioOnly: Bool = false
    ) async throws -> DiscoverWatchPayload {
        let payload: [String: Any] = [
            "url": url,
            "source": source,
            "audioOnly": audioOnly
        ]
        let data = try await requestRaw(method: "POST", path: "v1/discover/watch", body: payload, timeout: 45)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AppFailure("Unexpected response from stream resolver.")
        }
        let rawStream = obj["streamUrl"] as? String ?? ""
        let resolved = resolveStreamURL(rawStream)
        guard !resolved.isEmpty else {
            let errMsg = obj["error"] as? String ?? "No playable stream URL returned."
            throw AppFailure(errMsg)
        }
        let title = (obj["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawWebpage = (obj["webpageUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let webpageUrl = rawWebpage.isEmpty ? url : rawWebpage
        let rawSource = (obj["source"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolvedSource = rawSource.isEmpty ? source : rawSource
        let creatorObj = obj["creator"] as? [String: Any]
        let creatorName = ((creatorObj?["name"] as? String) ?? (obj["creatorName"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let thumbnail = (obj["thumbnail"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawDuration = (obj["duration"] as? NSNumber)?.doubleValue ?? (obj["durationSec"] as? NSNumber)?.doubleValue
        let durationSec: Double? = rawDuration.flatMap { ($0.isFinite && $0 > 0) ? $0 : nil }

        let rawChapters = obj["chapters"] as? [[String: Any]] ?? []
        let chapters: [DiscoverVideoChapter] = rawChapters.enumerated().compactMap { idx, item in
            let start = (item["startSec"] as? NSNumber)?.doubleValue
                ?? (item["startTime"] as? NSNumber)?.doubleValue
                ?? (item["start_time"] as? NSNumber)?.doubleValue
            guard let start, start.isFinite, start >= 0 else { return nil }
            let rawEnd = (item["endSec"] as? NSNumber)?.doubleValue
                ?? (item["endTime"] as? NSNumber)?.doubleValue
                ?? (item["end_time"] as? NSNumber)?.doubleValue
            let endSec: Double? = rawEnd.flatMap { ($0.isFinite && $0 > start) ? $0 : nil }
            let rawTitle = (item["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let chTitle = rawTitle.isEmpty ? "Chapter \(idx + 1)" : rawTitle
            return DiscoverVideoChapter(title: chTitle, startSec: start, endSec: endSec)
        }

        let rawRelated = obj["related"] as? [[String: Any]] ?? []
        let related: [DiscoverRelatedItem] = rawRelated.compactMap { item in
            let itemUrl = (item["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !itemUrl.isEmpty else { return nil }
            let itemTitle = (item["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !itemTitle.isEmpty else { return nil }
            let itemId = (item["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let itemSrc = (item["source"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let relCreatorObj = item["creator"] as? [String: Any]
            let relCreator = ((item["creatorName"] as? String) ?? (relCreatorObj?["name"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let relThumb = (item["thumbnail"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let relDur = (item["duration"] as? NSNumber)?.doubleValue ?? (item["durationSec"] as? NSNumber)?.doubleValue
            let relDurationSec: Double? = relDur.flatMap { ($0.isFinite && $0 > 0) ? $0 : nil }
            let isLive = (item["isLive"] as? NSNumber)?.boolValue ?? false
            return DiscoverRelatedItem(
                id: (itemId?.isEmpty == false) ? (itemId ?? itemUrl) : itemUrl,
                source: (itemSrc?.isEmpty == false) ? (itemSrc ?? resolvedSource) : resolvedSource,
                title: itemTitle,
                creatorName: relCreator,
                url: itemUrl,
                thumbnail: relThumb,
                durationSec: relDurationSec,
                isLive: isLive
            )
        }

        return DiscoverWatchPayload(
            streamUrl: resolved,
            title: title,
            webpageUrl: webpageUrl,
            source: resolvedSource,
            creatorName: creatorName,
            thumbnail: thumbnail,
            durationSec: durationSec,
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
        let data = try await requestRaw(method: "POST", path: path, body: body, timeout: timeout)
        return try decode(T.self, from: data)
    }

    func putJSON<T: Decodable>(_ path: String, body: [String: Any], timeout: TimeInterval) async throws -> T {
        let data = try await requestRaw(method: "PUT", path: path, body: body, timeout: timeout)
        return try decode(T.self, from: data)
    }

    func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw AppFailure("Unexpected response from peer engine: \(error.localizedDescription)")
        }
    }

    func makeURL(path: String, queryItems: [URLQueryItem] = [], percentEncodedTail: String? = nil) throws -> URL {
        let base = baseURL.appendingPathComponent(path)
        guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            throw AppFailure("Invalid peer engine URL.")
        }
        if let tail = percentEncodedTail {
            let prefix = components.percentEncodedPath.hasSuffix("/") ? components.percentEncodedPath : components.percentEncodedPath + "/"
            components.percentEncodedPath = prefix + tail
        }
        if !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url else {
            throw AppFailure("Invalid peer engine URL.")
        }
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
               transport: transport,
               method: method,
               path: path,
               queryItems: queryItems,
               percentEncodedTail: percentEncodedTail,
               body: body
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
            if let errObj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let msg = errObj["error"] as? String, !msg.isEmpty {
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
                    if let frame = (try? JSONSerialization.jsonObject(with: chunk)) as? [String: Any],
                       (frame["event"] as? String) == "done",
                       let dataObj = frame["data"] {
                        doneData = dataObj
                    }
                }
                guard let doneData else {
                    throw AppFailure("Source search ended without summary.")
                }
                return try JSONSerialization.data(withJSONObject: doneData)
            } catch let err as AppFailure {
                throw err
            } catch {
                throw AppFailure(error.localizedDescription)
            }
        }
        guard let mapped = mapLoopbackRouteToHRPC(
            method: method,
            path: path,
            queryItems: queryItems,
            percentEncodedTail: percentEncodedTail,
            body: body
        ) else {
            return nil
        }
        do {
            return try await transport.controlCallRaw(mapped.method, params: mapped.params)
        } catch {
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

/// Pure route mapper translating `/v1/*` local peer routes onto HRPC `controlCall` methods.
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

    if verb == "DELETE", fullPath.hasPrefix("/v1/jobs/") {
        let rawId = String(fullPath.dropFirst("/v1/jobs/".count))
        if !rawId.isEmpty {
            return ("jobs.delete", ["id": rawId.removingPercentEncoding ?? rawId])
        }
    }
    if verb == "POST", fullPath.hasPrefix("/v1/jobs/"), fullPath.hasSuffix("/retry") {
        let trimmed = String(fullPath.dropFirst("/v1/jobs/".count).dropLast("/retry".count))
        if !trimmed.isEmpty {
            return ("jobs.retry", ["id": trimmed.removingPercentEncoding ?? trimmed])
        }
    }
    if verb == "POST", fullPath.hasPrefix("/v1/plugins/"), fullPath.hasSuffix("/run") {
        let name = String(fullPath.dropFirst("/v1/plugins/".count).dropLast("/run".count))
        if !name.isEmpty {
            return ("plugins.run", ["name": name.removingPercentEncoding ?? name, "params": payload])
        }
    }
    if verb == "POST", fullPath.hasPrefix("/v1/providers/") {
        let rest = String(fullPath.dropFirst("/v1/providers/".count))
        if let slash = rest.firstIndex(of: "/") {
            let name = String(rest[..<slash])
            let op = String(rest[rest.index(after: slash)...])
            let rpcMethod: String?
            switch op {
            case "search": rpcMethod = "providers.search"
            case "browse": rpcMethod = "providers.browse"
            case "mirror": rpcMethod = "providers.mirror"
            default: rpcMethod = nil
            }
            if let rpcMethod, !name.isEmpty {
                var merged = payload
                merged["name"] = name.removingPercentEncoding ?? name
                return (rpcMethod, merged)
            }
        }
    }
    if verb == "DELETE", fullPath.hasPrefix("/v1/discover/creators/") {
        let rawId = String(fullPath.dropFirst("/v1/discover/creators/".count))
        if !rawId.isEmpty {
            return ("discover.creators.delete", ["id": rawId.removingPercentEncoding ?? rawId])
        }
    }
    if verb == "GET", fullPath.hasPrefix("/v1/catalog/title/") {
        let rawId = String(fullPath.dropFirst("/v1/catalog/title/".count))
        if !rawId.isEmpty {
            var params = queryItemsToParams(queryItems)
            params["id"] = rawId.removingPercentEncoding ?? rawId
            return ("catalog.title", params)
        }
    }
    if verb == "GET", fullPath.hasPrefix("/v1/catalog/similar/") {
        let rawId = String(fullPath.dropFirst("/v1/catalog/similar/".count))
        if !rawId.isEmpty {
            var params = queryItemsToParams(queryItems)
            params["id"] = rawId.removingPercentEncoding ?? rawId
            return ("catalog.similar", params)
        }
    }
    if verb == "DELETE", fullPath.hasPrefix("/v1/meta/sources/") {
        let rawKey = String(fullPath.dropFirst("/v1/meta/sources/".count))
        if !rawKey.isEmpty {
            return ("meta.sources.delete", ["key": rawKey.removingPercentEncoding ?? rawKey])
        }
    }
    if verb == "GET", fullPath.hasPrefix("/v1/meta/card/") {
        let rawId = String(fullPath.dropFirst("/v1/meta/card/".count))
        if !rawId.isEmpty {
            return ("meta.card", ["id": rawId.removingPercentEncoding ?? rawId])
        }
    }
    if verb == "GET", fullPath.hasPrefix("/v1/meta/detail/") {
        let rawId = String(fullPath.dropFirst("/v1/meta/detail/".count))
        if !rawId.isEmpty {
            return ("meta.detail", ["id": rawId.removingPercentEncoding ?? rawId])
        }
    }
    if verb == "GET", fullPath.hasPrefix("/v1/meta/list/") {
        let rest = String(fullPath.dropFirst("/v1/meta/list/".count))
        if let slash = rest.firstIndex(of: "/") {
            let kind = String(rest[..<slash])
            let slug = String(rest[rest.index(after: slash)...])
            if !kind.isEmpty, !slug.isEmpty {
                return ("meta.list", [
                    "kind": kind.removingPercentEncoding ?? kind,
                    "slug": slug.removingPercentEncoding ?? slug
                ])
            }
        }
    }
    return nil
}

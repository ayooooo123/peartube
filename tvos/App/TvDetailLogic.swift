import Foundation

// MARK: - One request at a time, with a deadline

/// Runs the newest request only. `finish` runs once per request: with the answer, or with nil when
/// nothing answered in time. A request that was replaced, cancelled or timed out never reports.
@MainActor
final class TvLatestRequest {
    nonisolated static let answerDeadline: Duration = .seconds(15)

    private var token = 0
    private var work: Task<Void, Never>?
    private var deadline: Task<Void, Never>?

    func start<Value>(
        deadline limit: Duration = TvLatestRequest.answerDeadline,
        operation: @escaping @Sendable () async -> Value?,
        finish: @escaping @MainActor (Value?) -> Void
    ) {
        cancel()
        let current = token
        work = Task { [weak self] in
            let value = await operation()
            self?.settle(current, value, finish)
        }
        deadline = Task { [weak self] in
            try? await Task.sleep(for: limit)
            self?.settle(current, nil, finish)
        }
    }

    func cancel() {
        token += 1
        work?.cancel()
        deadline?.cancel()
        work = nil
        deadline = nil
    }

    private func settle<Value>(_ current: Int, _ value: Value?, _ finish: @MainActor (Value?) -> Void) {
        guard current == token else { return }
        cancel()
        finish(value)
    }
}

// MARK: - Optional JSON facts

/// Reads title facts that a relay or Cinemeta may leave out. A missing fact is empty, never a placeholder.
enum TvFacts {
    static func text(_ raw: Any?) -> String {
        let value = ((raw as? String) ?? (raw as? NSNumber)?.stringValue ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return value.caseInsensitiveCompare("n/a") == .orderedSame ? "" : value
    }

    /// Accepts a list of strings, one string, or Cinemeta's `[{ "source": id }]` trailers.
    static func list(_ raw: Any?) -> [String] {
        guard let rows = raw as? [Any] else {
            let single = text(raw)
            return single.isEmpty ? [] : [single]
        }
        return rows.compactMap { row in
            let value = text((row as? [String: Any])?["source"] ?? row)
            return value.isEmpty ? nil : value
        }
    }

    static func score(_ raw: Any?) -> String {
        guard let value = Double(text(raw)), value > 0, value <= 10 else { return "" }
        return String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), value)
    }
}

// MARK: - Title page

enum TvEpisodeMark: Equatable {
    case none
    case watched
    case resume(positionMs: Int64, fraction: Double)
    case upNext
}

enum TvDetailLogic {
    static func shortCode(season: Int, episode: Int) -> String {
        "S\(season) E\(episode)"
    }

    /// The facts after the score: years, status, runtime and genres.
    static func facts(detail: TvCatalogDetail?, isSeries: Bool, fallbackYear: Int?) -> [String] {
        var parts: [String] = []
        let years = (detail?.releaseInfo ?? "").replacingOccurrences(of: "-", with: "–")
        if !years.isEmpty {
            parts.append(years)
        } else if let year = detail?.year ?? fallbackYear {
            parts.append(String(year))
        }
        if isSeries {
            if let status = detail?.status, !status.isEmpty { parts.append(status) }
        } else if let runtime = TvClockLogic.parseRuntimeMs(detail?.runtime) {
            parts.append(TvClockLogic.formatDurationShort(runtime))
        }
        if let genres = detail?.genres, !genres.isEmpty {
            parts.append(genres.prefix(3).joined(separator: ", "))
        }
        return parts
    }

    /// "Aug 1, 2011" from an ISO date. Dates are the supplied UTC day.
    static func releaseDate(_ released: String) -> String {
        let parse = DateFormatter()
        parse.locale = Locale(identifier: "en_US_POSIX")
        parse.timeZone = TimeZone(identifier: "UTC")
        parse.dateFormat = "yyyy-MM-dd"
        guard let date = parse.date(from: String(released.prefix(10))) else { return "" }
        parse.dateFormat = "MMM d, yyyy"
        return parse.string(from: date)
    }

    static func isFinished(_ item: TvRecentWatchItem) -> Bool {
        item.durationMs > 0 && item.positionMs >= 5_000
            && !TvRecentWatchLogic.isResumable(positionMs: item.positionMs, durationMs: item.durationMs)
    }

    /// The episode after the newest one in the history. Specials never follow a normal episode.
    static func nextEpisode(after item: TvRecentWatchItem?, in episodes: [TvCatalogEpisode]) -> TvCatalogEpisode? {
        guard let season = item?.season, let episode = item?.episode else { return nil }
        return episodes
            .filter { ($0.season == 0) == (season == 0) && ($0.season, $0.episode) > (season, episode) }
            .min { ($0.season, $0.episode) < ($1.season, $1.episode) }
    }

    /// Where Play or Resume starts: the asked episode, the one in progress, the one after a finished
    /// one, or the first.
    static func startEpisode(
        in episodes: [TvCatalogEpisode],
        asked: (season: Int?, episode: Int?),
        latest: TvRecentWatchItem?
    ) -> TvCatalogEpisode? {
        func find(_ season: Int?, _ episode: Int?) -> TvCatalogEpisode? {
            guard let season, let episode else { return nil }
            return episodes.first { $0.season == season && $0.episode == episode }
        }
        if let match = find(asked.season, asked.episode) { return match }
        if let latest {
            if isFinished(latest), let next = nextEpisode(after: latest, in: episodes) { return next }
            if let match = find(latest.season, latest.episode) { return match }
        }
        return episodes.first { $0.season > 0 } ?? episodes.first
    }

    static func mark(
        for episode: TvCatalogEpisode,
        history: [TvRecentWatchItem],
        imdbId: String,
        upNextId: String?
    ) -> TvEpisodeMark {
        let title = TvRecentWatchLogic.normalizeImdbId(imdbId)
        if let item = history.first(where: {
            $0.season == episode.season && $0.episode == episode.episode
                && TvRecentWatchLogic.normalizeImdbId($0.imdbId) == title
        }) {
            if isFinished(item) { return .watched }
            let position = TvRecentWatchLogic.resumePositionMs(item: item)
            if position > 0 { return .resume(positionMs: position, fraction: item.progressFraction) }
        }
        return episode.id == upNextId ? .upNext : .none
    }

    /// Episodes a shuffle may pick: no specials, and none that has not come out yet.
    static func shuffleable(_ episodes: [TvCatalogEpisode], now: Date) -> [TvCatalogEpisode] {
        let today = ISO8601DateFormatter.string(
            from: now,
            timeZone: TimeZone(identifier: "UTC") ?? .current,
            formatOptions: [.withFullDate]
        )
        return episodes.filter { $0.season > 0 && ($0.released.isEmpty || String($0.released.prefix(10)) <= today) }
    }
}

// MARK: - Source descriptions

enum TvSourceLogic {
    private static let languages: [String: String] = [
        "english": "English", "eng": "English",
        "french": "French", "truefrench": "French", "vff": "French", "vfq": "French",
        "vostfr": "French subtitles",
        "german": "German", "deutsch": "German", "ger": "German",
        "spanish": "Spanish", "castellano": "Spanish", "latino": "Spanish", "spa": "Spanish",
        "italian": "Italian", "ita": "Italian",
        "portuguese": "Portuguese", "dublado": "Portuguese",
        "russian": "Russian", "rus": "Russian",
        "hindi": "Hindi", "japanese": "Japanese", "jpn": "Japanese",
        "korean": "Korean", "kor": "Korean", "chinese": "Chinese", "chi": "Chinese",
        "polish": "Polish", "dutch": "Dutch", "turkish": "Turkish", "arabic": "Arabic",
        "multi": "Several languages", "dual": "Two languages"
    ]

    /// The languages a release names. Words before the year, episode code or resolution belong to
    /// the title ("The Italian Job"), so only later words count. Empty when the release names none.
    static func language(inRelease name: String) -> String {
        let words = name.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
        let marker = #"^((19|20)\d{2}|s\d{1,2}(e\d{1,3})?|\d{3,4}p|4k)$"#
        guard let start = words.lastIndex(where: { $0.range(of: #"^(19|20)\d{2}$"#, options: .regularExpression) != nil })
            ?? words.firstIndex(where: { $0.range(of: marker, options: .regularExpression) != nil }) else { return "" }
        var found: [String] = []
        for word in words[(start + 1)...] {
            if let language = languages[word], !found.contains(language) { found.append(language) }
        }
        return found.joined(separator: ", ")
    }

    static func quality(resolution: String, quality: String) -> String {
        if resolution.isEmpty || quality.localizedCaseInsensitiveContains(resolution) { return quality }
        return quality.isEmpty ? resolution : "\(resolution) · \(quality)"
    }

    /// How soon a source can play, from what the relay reports about it.
    static func availability(kind: String, cached: Bool, rejected: Bool, relays: Int, seeders: Int) -> String {
        if rejected { return "May not play" }
        if cached || kind == "direct" { return "Ready to play" }
        if relays > 0 { return relays == 1 ? "On 1 relay" : "On \(relays) relays" }
        if seeders > 0 { return seeders == 1 ? "Shared by 1 person" : "Shared by \(seeders) people" }
        return ""
    }
}

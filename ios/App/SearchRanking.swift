import Foundation

enum SearchSectionKind: String, Hashable {
    case library
    case catalog
    case creators
    case media
    case streams
}

/// Cross-platform port of SearchRanking (feat/search-v2):
/// Unicode folding, article stripping, Damerau-Levenshtein typo tolerance,
/// phonetic matching, character trigrams, spam/compilation penalties,
/// popularity/verified bonuses, and dynamic intent-based section ordering.
enum SearchRanking {
    private static let leadingArticles = ["the ", "a ", "an "]

    private static let spamTerms = [
        "greatest hits", "top 100", "top 50", "best of", "full album compilation",
        "1 hour", "10 hours", "loop", "karaoke", "instrumental cover",
        "nightcore", "slowed + reverb", "slowed and reverb", "8d audio",
        "reaction", "lyrics video", "type beat"
    ]

    private static let officialBoostTerms = [
        "official video", "official hd video", "official music video", "official audio", "vevo"
    ]

    static func normalize(_ raw: String) -> String {
        let folded = raw.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current)
        let parts = folded.components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
        return parts.joined(separator: " ")
    }

    static func stripArticle(_ normalized: String) -> String {
        for art in leadingArticles where normalized.hasPrefix(art) {
            return String(normalized.dropFirst(art.count))
        }
        return normalized
    }

    static func phoneticKey(_ token: String) -> String {
        guard !token.isEmpty else { return "" }
        var s = token
            .replacingOccurrences(of: "ph", with: "f")
            .replacingOccurrences(of: "ck", with: "k")
            .replacingOccurrences(of: "qu", with: "k")
            .replacingOccurrences(of: "x", with: "ks")
            .replacingOccurrences(of: "c", with: "k")
            .replacingOccurrences(of: "z", with: "s")
            .replacingOccurrences(of: "w", with: "v")
        // Collapse repeated letters and drop interior vowels for typo tolerance.
        var out = ""
        var prev: Character?
        for (idx, ch) in s.enumerated() {
            if ch == prev { continue }
            prev = ch
            if idx > 0 && "aeiouy".contains(ch) { continue }
            out.append(ch)
        }
        s = out
        return s.isEmpty ? token : s
    }

    static func damerauLevenshtein(_ a: String, _ b: String, maxDist: Int = 2) -> Int {
        let ac = Array(a)
        let bc = Array(b)
        let m = ac.count
        let n = bc.count
        if abs(m - n) > maxDist { return maxDist + 1 }
        if m == 0 { return n }
        if n == 0 { return m }

        var d = Array(repeating: Array(repeating: 0, count: n + 1), count: m + 1)
        for i in 0...m { d[i][0] = i }
        for j in 0...n { d[0][j] = j }

        for i in 1...m {
            var rowMin = maxDist + 1
            for j in 1...n {
                let cost = ac[i - 1] == bc[j - 1] ? 0 : 1
                var val = min(
                    d[i - 1][j] + 1,
                    d[i][j - 1] + 1,
                    d[i - 1][j - 1] + cost
                )
                if i > 1 && j > 1 && ac[i - 1] == bc[j - 2] && ac[i - 2] == bc[j - 1] {
                    val = min(val, d[i - 2][j - 2] + 1)
                }
                d[i][j] = val
                if val < rowMin { rowMin = val }
            }
            if rowMin > maxDist { return maxDist + 1 }
        }
        return d[m][n]
    }

    static func trigramSimilarity(_ a: String, _ b: String) -> Double {
        guard a.count >= 3 && b.count >= 3 else { return 0 }
        let ta = trigrams(a)
        let tb = trigrams(b)
        guard !ta.isEmpty && !tb.isEmpty else { return 0 }
        let inter = ta.intersection(tb).count
        let union = ta.union(tb).count
        return union > 0 ? Double(inter) / Double(union) : 0
    }

    private static func trigrams(_ s: String) -> Set<String> {
        let chars = Array("  \(s) ")
        guard chars.count >= 3 else { return [] }
        var set = Set<String>()
        for i in 0...(chars.count - 3) {
            set.insert(String(chars[i...(i + 2)]))
        }
        return set
    }

    private static func tokenScore(_ qt: String, _ qp: String, _ tokens: [String], _ phons: [String]) -> Double {
        var best = 0.0
        for idx in tokens.indices {
            let t = tokens[idx]
            if t == qt { return 1.0 }
            if t.hasPrefix(qt) && qt.count >= 2 {
                best = max(best, 0.88)
            } else if qt.count >= 4 && t.contains(qt) {
                best = max(best, 0.72)
            } else if qt.count >= 4 && damerauLevenshtein(qt, t, maxDist: 1) <= 1 {
                best = max(best, 0.84)
            } else if qt.count >= 6 && damerauLevenshtein(qt, t, maxDist: 2) <= 2 {
                best = max(best, 0.68)
            } else if qp.count >= 3 && phons[idx] == qp {
                best = max(best, 0.78)
            }
        }
        return best
    }

    static func relevanceScore(query: String, primary: String, secondary: String = "") -> Double {
        let qNorm = normalize(query)
        let pNorm = normalize(primary)
        guard !qNorm.isEmpty && !pNorm.isEmpty else { return 0 }
        let sNorm = normalize(secondary)
        let qStrip = stripArticle(qNorm)
        let pStrip = stripArticle(pNorm)
        let qCompact = qNorm.replacingOccurrences(of: " ", with: "")
        let pCompact = pNorm.replacingOccurrences(of: " ", with: "")

        var base = 0.0
        if pNorm == qNorm || (qStrip.count >= 3 && pStrip == qStrip) {
            base = 100.0
        } else if qCompact.count >= 4 && pCompact == qCompact {
            base = 94.0
        } else if qCompact.count >= 6 && pCompact.count >= 6 && damerauLevenshtein(qCompact, pCompact, maxDist: 1) <= 1 {
            base = 92.0
        } else if pNorm.hasPrefix("\(qNorm) ") || pStrip.hasPrefix("\(qStrip) ") {
            base = 88.0
        } else if pNorm.hasPrefix(qNorm) || (qStrip.count >= 3 && pStrip.hasPrefix(qStrip)) {
            base = 82.0
        } else if qNorm.count >= 4 && pNorm.contains(qNorm) {
            base = 74.0
        } else if qCompact.count >= 5 && pCompact.contains(qCompact) {
            base = 72.0
        }

        let qTokens = qNorm.split(separator: " ").map(String.init)
        let pTokens = pNorm.split(separator: " ").map(String.init)
        let sTokens = sNorm.split(separator: " ").map(String.init)
        let allTokens = sTokens.isEmpty ? pTokens : pTokens + sTokens
        guard !qTokens.isEmpty && !allTokens.isEmpty else { return base }

        let pPhons = pTokens.map(phoneticKey)
        let allPhons = allTokens.map(phoneticKey)

        var primarySum = 0.0
        var combinedSum = 0.0
        var matchedTokens = 0
        for qt in qTokens {
            let qp = phoneticKey(qt)
            let pScore = tokenScore(qt, qp, pTokens, pPhons)
            let cScore = sTokens.isEmpty ? pScore : max(pScore, tokenScore(qt, qp, allTokens, allPhons) * 0.90)
            primarySum += pScore
            combinedSum += cScore
            if cScore >= 0.65 { matchedTokens += 1 }
        }

        let primaryAvg = primarySum / Double(qTokens.count)
        let combinedAvg = combinedSum / Double(qTokens.count)
        let coverage = Double(matchedTokens) / Double(qTokens.count)
        let triSim = max(trigramSimilarity(qNorm, pNorm), trigramSimilarity(qCompact, pCompact))

        let minCoverage = qTokens.count == 1 ? 1.0 : (qTokens.count == 2 ? 0.5 : 0.6)
        if base == 0.0 && coverage < minCoverage && triSim < 0.52 {
            return 0.0
        }

        var tokenBased = (primaryAvg * 58.0) + (combinedAvg * 24.0) + (triSim * 18.0)
        if matchedTokens == qTokens.count {
            tokenBased += 10.0
        } else {
            tokenBased *= (0.55 + 0.45 * coverage)
        }
        let trigramFloor = triSim >= 0.52 ? triSim * 76.0 : 0.0
        let lengthPenalty = pTokens.count > qTokens.count + 4
            ? min(8.0, Double(pTokens.count - qTokens.count - 4) * 1.1)
            : 0.0
        return max(0.0, max(base, max(tokenBased, trigramFloor)) - lengthPenalty)
    }

    static func parseSubscriberCount(_ raw: String) -> Double {
        let lower = raw.lowercased().replacingOccurrences(of: ",", with: "")
        guard let range = lower.range(of: #"[0-9]+(?:\.[0-9]+)?\s*[kmb]?"#, options: .regularExpression) else {
            return 0
        }
        let token = String(lower[range]).replacingOccurrences(of: " ", with: "")
        let mult: Double
        let numStr: String
        if token.hasSuffix("b") {
            mult = 1_000_000_000
            numStr = String(token.dropLast())
        } else if token.hasSuffix("m") {
            mult = 1_000_000
            numStr = String(token.dropLast())
        } else if token.hasSuffix("k") {
            mult = 1_000
            numStr = String(token.dropLast())
        } else {
            mult = 1
            numStr = token
        }
        return (Double(numStr) ?? 0) * mult
    }

    static func creatorPopularityBonus(creator: DiscoverCreator, followed: Bool, query: String) -> Double {
        var bonus = followed ? 14.0 : 0.0
        if creator.verified { bonus += 10.0 }
        let subs = parseSubscriberCount(creator.subscriberText)
        if subs > 0 {
            bonus += min(16.0, log10(subs + 10.0) * 2.2)
        }
        let qNorm = normalize(query)
        let nameNorm = normalize(creator.displayName)
        let handleNorm = normalize(creator.handle)
        if !qNorm.isEmpty && (nameNorm == qNorm || handleNorm == qNorm) {
            bonus += 12.0
        }
        return bonus
    }

    private static func isYearWord(_ w: String) -> Bool {
        w.count == 4 && (w.hasPrefix("19") || w.hasPrefix("20")) && w.allSatisfy(\.isASCII) && Int(w) != nil
    }

    /// Drops a leading "the"/"an" from a phrase of more than one word.
    private static func bareWords(_ ws: [String]) -> [String] {
        ws.count > 1 && (ws[0] == "the" || ws[0] == "an") ? Array(ws.dropFirst()) : ws
    }

    /// Title rank for catalog search, following #1043's JS `rankTitle` tiers:
    /// exact > starts with > phrase > all words > partial (×1000). Year words (1900-2099) in any
    /// position are left out of the comparison; a title whose year is a query year gets +100, one with
    /// only other years -100. Fewer extra words win (-1 each, max 99). Leading "the"/"an" is ignored
    /// only in phrases of more than one word. Unlike JS, `item.year` counts as a title year.
    static func catalogTitleRank(query: String, item: CatalogItem) -> Int {
        let ws = normalize(query).split(separator: " ").map(String.init)
        guard !ws.isEmpty else { return 0 }
        let onlyYears = ws.allSatisfy(isYearWord)
        let core = onlyYears ? ws : ws.filter { !isYearWord($0) }
        let all = normalize(item.title).split(separator: " ").map(String.init)
        let t = bareWords(onlyYears ? all : all.filter { !isYearWord($0) })
        let q = bareWords(core)
        func startsAt(_ i: Int) -> Bool {
            i + q.count <= t.count && Array(t[i..<(i + q.count)]) == q
        }
        let level: Int
        if t.count == q.count && startsAt(0) {
            level = 5
        } else if startsAt(0) {
            level = 4
        } else if t.indices.dropFirst().contains(where: startsAt) {
            level = 3
        } else if q.allSatisfy(t.contains) {
            level = 2
        } else {
            level = 1
        }
        var year = 0
        let asked = onlyYears ? [] : ws.filter(isYearWord)
        if !asked.isEmpty {
            var has = all.filter(isYearWord)
            if let y = item.year { has.append(String(y)) }
            if has.contains(where: asked.contains) {
                year = 1
            } else if !has.isEmpty {
                year = -1
            }
        }
        return level * 1000 + year * 100 - min(99, max(0, t.count - q.count))
    }

    /// Orders Movies & TV results by `catalogTitleRank` before any cap. Equal ranks fall back to
    /// `catalogPopularityBonus`, then input order (JS keeps input order only), so a series is not
    /// pushed under movies just because movie results arrive first.
    static func rankCatalogItems(query: String, items: [CatalogItem]) -> [CatalogItem] {
        guard items.count > 1 else { return items }
        return items.enumerated()
            .map { idx, item in
                (item, catalogTitleRank(query: query, item: item),
                 catalogPopularityBonus(item: item, inLibrary: item.inLibrary), idx)
            }
            .sorted { a, b in
                if a.1 != b.1 { return a.1 > b.1 }
                if a.2 != b.2 { return a.2 > b.2 }
                return a.3 < b.3
            }
            .map(\.0)
    }

    static func catalogPopularityBonus(item: CatalogItem, inLibrary: Bool) -> Double {
        var bonus = inLibrary ? 12.0 : 0.0
        if let rating = Double(item.rating), rating > 0 {
            bonus += min(12.0, max(0.0, (rating - 4.0) * 2.2))
        }
        if !item.poster.isEmpty { bonus += 4.0 }
        if let year = item.year, year >= 1980 { bonus += 2.0 }
        return bonus
    }

    static func mediaQualityBonus(title: String, author: String, durationSeconds: Double?, query: String) -> Double {
        let lowerTitle = title.lowercased()
        let lowerQuery = query.lowercased()
        var bonus = 0.0

        // Penalize clickbait / spammy compilations unless the user explicitly asked for them.
        for term in spamTerms where lowerTitle.contains(term) && !lowerQuery.contains(term) {
            bonus -= 22.0
        }
        // Penalize obfuscated dotted titles like "S.y.s.t.e.m o.f a D.o.w.n".
        if title.range(of: #"(?:[A-Za-z]\.){4,}"#, options: .regularExpression) != nil {
            bonus -= 35.0
        }
        // Reward official videos/tracks.
        for term in officialBoostTerms where lowerTitle.contains(term) {
            bonus += 10.0
            break
        }
        if !author.isEmpty {
            bonus += 4.0
        }
        // Penalize ultra-long compilation dumps (> 20 min) for short music/song queries unless requested.
        if let dur = durationSeconds, dur > 1200 && !lowerQuery.contains("full") && !lowerQuery.contains("podcast") && !lowerQuery.contains("live") {
            bonus -= 12.0
        }
        return bonus
    }

    static func rankSections(
        libraryBest: Double,
        catalogBest: Double,
        creatorsBest: Double,
        mediaBest: Double,
        streamsBest: Double
    ) -> [SearchSectionKind] {
        var scored: [(SearchSectionKind, Double)] = []
        if libraryBest > 0 { scored.append((.library, libraryBest + 10.0)) }
        if catalogBest > 0 { scored.append((.catalog, catalogBest)) }
        if creatorsBest > 0 { scored.append((.creators, creatorsBest)) }
        if mediaBest > 0 { scored.append((.media, mediaBest)) }
        if streamsBest > 0 { scored.append((.streams, streamsBest - 5.0)) }
        return scored.sorted { $0.1 > $1.1 }.map(\.0)
    }

    /// Suggests a likely spelling correction when `query` has a strong fuzzy/phonetic match
    /// against one of `candidates` whose normalized text differs from `query`.
    /// Returns `nil` immediately when any candidate is an exact normalized match.
    static func didYouMean(query: String, candidates: [String]) -> String? {
        let qNorm = normalize(query)
        guard qNorm.count >= 4 else { return nil }
        if candidates.contains(where: { normalize($0) == qNorm }) {
            return nil
        }
        var bestTitle: String?
        var bestScore = 0.0
        for raw in candidates {
            let cNorm = normalize(raw)
            if cNorm.isEmpty || cNorm == qNorm || cNorm.contains(qNorm) || qNorm.contains(cNorm) {
                continue
            }
            let dist = damerauLevenshtein(qNorm, cNorm, maxDist: 2)
            let tri = trigramSimilarity(qNorm, cNorm)
            let phonMatch = phoneticKey(qNorm) == phoneticKey(cNorm) && qNorm.count >= 4
            if dist <= 2 || (tri >= 0.62 && abs(qNorm.count - cNorm.count) <= 3) || phonMatch {
                let score = (dist <= 2 ? 100.0 - Double(dist) * 15.0 : 0.0)
                    + tri * 50.0
                    + (phonMatch ? 20.0 : 0.0)
                if score > bestScore {
                    bestScore = score
                    bestTitle = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
        }
        return bestTitle
    }
}

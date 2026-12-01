#![forbid(unsafe_code)]

//! Zero-model, offline smart search & popularity ranking engine for PearTube Desktop.
//!
//! Combines:
//! - Diacritic/punctuation folding + possessive stripping
//! - Damerau-Levenshtein edit distance (catches typos & adjacent transpositions)
//! - Compact Metaphone-style phonetic key (catches sound-alike misspellings)
//! - Character trigram Dice similarity (catches partial / merged / split words)
//! - Weighted token coverage + title/subtitle field weights + domain synonyms
//! - Popularity scoring (IMDb rating, subscriber/view counts, poster quality, in-library boost)
//! - "Did you mean" spelling recovery

use std::collections::HashSet;

const SYNONYMS: &[(&str, &[&str])] = &[
    ("scifi", &["sci", "fi", "science", "fiction"]),
    ("sci", &["science", "scifi"]),
    ("doc", &["documentary", "documentaries"]),
    ("docs", &["documentary", "documentaries"]),
    ("anime", &["animation", "japanese"]),
    ("ep", &["episode"]),
    ("ost", &["soundtrack", "score"]),
    ("soundtrack", &["ost", "score"]),
    ("live", &["concert", "stream"]),
    ("hiphop", &["hip", "hop", "rap"]),
    ("rnb", &["soul", "rhythm"]),
    ("tv", &["series", "show"]),
    ("movie", &["film"]),
    ("film", &["movie"]),
    ("nick", &["nicholas", "nicolas"]),
    ("nicholas", &["nick"]),
    ("mike", &["michael"]),
    ("michael", &["mike"]),
    ("dave", &["david"]),
    ("david", &["dave"]),
    ("chris", &["christopher"]),
    ("joe", &["joseph"]),
    ("alex", &["alexander", "alexandra"]),
    ("matt", &["matthew"]),
    ("rob", &["robert"]),
    ("bob", &["robert"]),
    ("bill", &["william"]),
    ("dan", &["daniel"]),
    ("tom", &["thomas"]),
    ("ben", &["benjamin"]),
    ("sam", &["samuel"]),
    ("tim", &["timothy"]),
    ("steve", &["stephen", "steven"]),
    ("jim", &["james"]),
    ("jon", &["jonathan"]),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueryIntent {
    General,
    Creator,
    MovieOrTv,
    Music,
}

/// Detects explicit category intent from lightweight structural query cues.
pub fn detect_query_intent(query: &str) -> QueryIntent {
    let trimmed = query.trim();
    if trimmed.starts_with('@') {
        return QueryIntent::Creator;
    }
    let tokens = tokenize(trimmed);
    if tokens.is_empty() {
        return QueryIntent::General;
    }
    if tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "channel" | "creator" | "streamer" | "podcast" | "rumble" | "youtube" | "odysee" | "peertube"
        )
    }) {
        return QueryIntent::Creator;
    }
    if tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "movie" | "film" | "series" | "show" | "season" | "episode" | "episodes" | "trailer"
        ) || (t.len() == 4
            && t.bytes().all(|b| b.is_ascii_digit())
            && t.parse::<u32>().is_ok_and(|y| (1950..=2028).contains(&y)))
            || (t.len() >= 3
                && t.starts_with('s')
                && t[1..].bytes().take(2).all(|b| b.is_ascii_digit())
                && (t.len() == 3 || t.as_bytes().get(3) == Some(&b'e')))
    }) {
        return QueryIntent::MovieOrTv;
    }
    if tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "song"
                | "album"
                | "track"
                | "lyrics"
                | "ost"
                | "soundtrack"
                | "score"
                | "remix"
                | "discography"
                | "flac"
                | "mp3"
        )
    }) {
        return QueryIntent::Music;
    }
    QueryIntent::General
}

fn fold_char(ch: char) -> char {
    match ch {
        'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'ā' => 'a',
        'é' | 'è' | 'ê' | 'ë' | 'ē' => 'e',
        'í' | 'ì' | 'î' | 'ï' | 'ī' => 'i',
        'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'ø' | 'ō' => 'o',
        'ú' | 'ù' | 'û' | 'ü' | 'ū' => 'u',
        'ñ' => 'n',
        'ç' => 'c',
        'ý' | 'ÿ' => 'y',
        'ž' => 'z',
        'š' => 's',
        'č' => 'c',
        _ => ch,
    }
}

pub fn normalize(raw: &str) -> String {
    let lower = raw.to_lowercase();
    let stripped = lower.replace("'s", "").replace('\u{2019}', "'").replace("'s", "");
    let mut out = String::with_capacity(stripped.len());
    let mut last_space = true;
    for ch in stripped.chars() {
        let folded = fold_char(ch);
        if folded.is_ascii_alphanumeric() {
            out.push(folded);
            last_space = false;
        } else if !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub fn tokenize(raw: &str) -> Vec<String> {
    normalize(raw)
        .split(' ')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

fn strip_leading_article(norm: &str) -> &str {
    for prefix in ["the ", "a ", "an "] {
        if let Some(rest) = norm.strip_prefix(prefix) {
            return rest;
        }
    }
    norm
}

/// Compact English phonetic key so sound-alike typos ("fuentas"/"fuentes",
/// "fantom"/"phantom", "kris"/"chris") collide cleanly.
pub fn phonetic_key(token: &str) -> String {
    let s = normalize(token).replace(' ', "");
    if s.len() < 3 {
        return s;
    }
    let work = s
        .replace("ph", "f")
        .replace("gh", "f")
        .replace("ck", "k")
        .replace("qu", "k")
        .replace("ch", "k")
        .replace("sh", "s")
        .replace("sch", "sk")
        .replace("th", "t")
        .replace("wr", "r")
        .replace("kn", "n")
        .replace("gn", "n")
        .replace("wh", "w")
        .replace('c', "k")
        .replace('z', "s")
        .replace('x', "ks")
        .replace('v', "f")
        .replace('y', "i");

    let mut out = String::with_capacity(8);
    let mut prev = '\0';
    for (i, ch) in work.chars().enumerate() {
        if ch == prev {
            continue;
        }
        prev = ch;
        if i == 0 || !matches!(ch, 'a' | 'e' | 'i' | 'o' | 'u' | 'h') {
            out.push(ch);
            if out.len() >= 8 {
                break;
            }
        }
    }
    out
}

/// Optimal string alignment (Damerau-Levenshtein) distance with early exit above `max_dist`.
pub fn damerau_levenshtein(a: &str, b: &str, max_dist: usize) -> usize {
    if a == b {
        return 0;
    }
    let ca: Vec<char> = a.chars().collect();
    let cb: Vec<char> = b.chars().collect();
    let la = ca.len();
    let lb = cb.len();
    if la.abs_diff(lb) > max_dist {
        return max_dist + 1;
    }
    if la == 0 {
        return lb;
    }
    if lb == 0 {
        return la;
    }

    let mut d = vec![vec![0usize; lb + 1]; la + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }

    for i in 1..=la {
        let mut row_min = usize::MAX;
        for j in 1..=lb {
            let cost = usize::from(ca[i - 1] != cb[j - 1]);
            let mut best = (d[i - 1][j] + 1)
                .min(d[i][j - 1] + 1)
                .min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && ca[i - 1] == cb[j - 2] && ca[i - 2] == cb[j - 1] {
                best = best.min(d[i - 2][j - 2] + 1);
            }
            d[i][j] = best;
            row_min = row_min.min(best);
        }
        if row_min > max_dist {
            return max_dist + 1;
        }
    }
    d[la][lb]
}

fn trigrams(text: &str) -> HashSet<String> {
    let chars: Vec<char> = format!(" {text} ").chars().collect();
    if chars.len() < 3 {
        let mut s = HashSet::new();
        if !text.is_empty() {
            s.insert(text.to_string());
        }
        return s;
    }
    let mut out = HashSet::with_capacity(chars.len());
    for win in chars.windows(3) {
        out.insert(win.iter().collect());
    }
    out
}

/// Dice coefficient over character trigrams in `[0.0, 1.0]`.
pub fn trigram_similarity(a: &str, b: &str) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    let ta = trigrams(a);
    let tb = trigrams(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let common = ta.iter().filter(|g| tb.contains(*g)).count();
    (2.0 * common as f64) / ((ta.len() + tb.len()) as f64)
}

fn max_edits_for(len: usize) -> usize {
    if len <= 3 {
        0
    } else if len <= 6 {
        1
    } else {
        2
    }
}

fn token_score(q_tok: &str, q_phon: &str, cand_tokens: &[String], cand_phons: &[String]) -> f64 {
    let mut best = 0.0_f64;
    let max_dist = max_edits_for(q_tok.len());

    for (i, c_tok) in cand_tokens.iter().enumerate() {
        if c_tok == q_tok {
            return 1.0;
        }
        if c_tok.starts_with(q_tok) {
            best = best.max(if q_tok.len() >= 3 { 0.92 } else { 0.78 });
            continue;
        }
        if q_tok.len() >= 4 && c_tok.contains(q_tok) {
            best = best.max(0.80);
            continue;
        }
        if max_dist > 0 {
            let dist = damerau_levenshtein(q_tok, c_tok, max_dist);
            if dist <= max_dist {
                let denom = q_tok.len().max(c_tok.len()) as f64;
                let sim = 1.0 - (dist as f64 / denom);
                best = best.max((0.68 + sim * 0.22).min(0.90));
                continue;
            }
            if c_tok.len() > q_tok.len() && q_tok.len() >= 4 {
                let prefix: String = c_tok.chars().take(q_tok.chars().count()).collect();
                if damerau_levenshtein(q_tok, &prefix, 1) <= 1 {
                    best = best.max(0.78);
                    continue;
                }
            }
        }
        if q_phon.len() >= 3 && cand_phons[i] == q_phon {
            best = best.max(0.74);
        }
    }

    if best < 0.85 {
        for &(key, syns) in SYNONYMS {
            if key == q_tok {
                for &syn in syns {
                    if cand_tokens.iter().any(|c| c == syn || c.starts_with(syn)) {
                        best = best.max(0.86);
                    }
                }
            }
        }
    }
    best
}

/// Computes relevance in `[0.0, 130.0]` for `primary` title + optional `secondary` subtitle/creator.
/// Returns `0.0` when unrelated.
pub fn text_relevance(query: &str, primary: &str, secondary: &str) -> f64 {
    let q_norm = normalize(query);
    if q_norm.is_empty() {
        return 0.0;
    }
    let p_norm = normalize(primary);
    let s_norm = normalize(secondary);
    if p_norm.is_empty() && s_norm.is_empty() {
        return 0.0;
    }

    let q_strip = strip_leading_article(&q_norm);
    let p_strip = strip_leading_article(&p_norm);

    let q_compact = q_norm.replace(' ', "");
    let p_compact = p_norm.replace(' ', "");

    let mut base = 0.0_f64;
    if p_norm == q_norm || (q_strip.len() >= 3 && p_strip == q_strip) {
        base = 100.0;
    } else if q_compact.len() >= 4 && p_compact == q_compact {
        base = 94.0;
    } else if q_compact.len() >= 6
        && p_compact.len() >= 6
        && damerau_levenshtein(&q_compact, &p_compact, 1) <= 1
    {
        // Catches middle-initial handles like "nickfuentes" vs "nickjfuentes".
        base = 92.0;
    } else if p_norm.starts_with(&format!("{q_norm} "))
        || (q_strip.len() >= 3 && p_strip.starts_with(&format!("{q_strip} ")))
    {
        base = 88.0;
    } else if p_norm.starts_with(&q_norm) || (q_strip.len() >= 3 && p_strip.starts_with(q_strip)) {
        base = 82.0;
    } else if q_norm.len() >= 4 && p_norm.contains(&q_norm) {
        base = 74.0;
    } else if q_compact.len() >= 5 && p_compact.contains(&q_compact) {
        base = 72.0;
    }

    let q_tokens: Vec<String> = q_norm.split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect();
    let p_tokens: Vec<String> = p_norm.split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect();
    let s_tokens: Vec<String> = s_norm.split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect();
    let mut all_tokens = p_tokens.clone();
    all_tokens.extend(s_tokens.iter().cloned());
    if q_tokens.is_empty() || all_tokens.is_empty() {
        return base;
    }

    let p_phons: Vec<String> = p_tokens.iter().map(|t| phonetic_key(t)).collect();
    let all_phons: Vec<String> = all_tokens.iter().map(|t| phonetic_key(t)).collect();

    let mut primary_sum = 0.0;
    let mut combined_sum = 0.0;
    let mut matched_tokens = 0usize;

    for qt in &q_tokens {
        let qp = phonetic_key(qt);
        let p_score = token_score(qt, &qp, &p_tokens, &p_phons);
        let c_score = if s_tokens.is_empty() {
            p_score
        } else {
            p_score.max(token_score(qt, &qp, &all_tokens, &all_phons) * 0.90)
        };
        primary_sum += p_score;
        combined_sum += c_score;
        if c_score >= 0.65 {
            matched_tokens += 1;
        }
    }

    let q_len = q_tokens.len() as f64;
    let primary_avg = primary_sum / q_len;
    let combined_avg = combined_sum / q_len;
    let coverage = matched_tokens as f64 / q_len;

    let tri_sim = trigram_similarity(&q_norm, &p_norm).max(trigram_similarity(&q_compact, &p_compact));

    let min_coverage = match q_tokens.len() {
        1 => 1.0,
        2 => 0.5,
        _ => 0.6,
    };
    if base == 0.0 && coverage < min_coverage && tri_sim < 0.52 {
        return 0.0;
    }

    let mut token_based = (primary_avg * 58.0) + (combined_avg * 24.0) + (tri_sim * 18.0);
    if matched_tokens == q_tokens.len() {
        token_based += 10.0;
    } else {
        token_based *= 0.55 + 0.45 * coverage;
    }
    let trigram_floor = if tri_sim >= 0.52 { tri_sim * 76.0 } else { 0.0 };

    let length_penalty = if p_tokens.len() > q_tokens.len() + 4 {
        ((p_tokens.len() - q_tokens.len() - 4) as f64 * 1.1).min(8.0)
    } else {
        0.0
    };

    let combined = base.max(token_based).max(trigram_floor) - length_penalty;
    if combined < 22.0 {
        0.0
    } else {
        combined.clamp(0.0, 130.0)
    }
}

pub fn matches(query: &str, primary: &str, secondary: &str) -> bool {
    text_relevance(query, primary, secondary) >= 28.0
}

/// Parses compact subscriber/follower counts like "733,409 followers", "187K", "2.1M".
pub fn parse_compact_count(raw: &str) -> u64 {
    let cleaned = raw.replace(',', "");
    let bytes = cleaned.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && !bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i >= bytes.len() {
        return 0;
    }
    let start = i;
    let mut saw_dot = false;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            i += 1;
        } else if bytes[i] == b'.' && !saw_dot {
            saw_dot = true;
            i += 1;
        } else {
            break;
        }
    }
    let Ok(num) = cleaned[start..i].parse::<f64>() else {
        return 0;
    };
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let mult = match bytes.get(i).map(|b| b.to_ascii_lowercase()) {
        Some(b'k') => 1_000.0,
        Some(b'm') => 1_000_000.0,
        Some(b'b') => 1_000_000_000.0,
        _ => 1.0,
    };
    (num * mult).max(0.0) as u64
}

/// True for auto-generated YouTube "- Topic" channels (e.g. "Nick Fuentes - Topic").
pub fn is_auto_topic_channel(name: &str) -> bool {
    let trimmed = name.trim().to_ascii_lowercase();
    trimmed.ends_with(" - topic") || trimmed.ends_with(" – topic") || trimmed.ends_with(" — topic")
}

/// True for secondary fan, archive, clip, reaction, or update mirror channels
/// unless the user's query explicitly asked for that qualifier.
pub fn is_secondary_fan_channel(query: &str, name: &str, handle: &str) -> bool {
    let q_low = normalize(query);
    let combined = format!("{} {}", normalize(name), normalize(handle));
    const MARKERS: &[&str] = &[
        "updates",
        "clips",
        "archive",
        "archives",
        "fan page",
        "fanpage",
        "reactions",
        "highlights",
        "best of",
        "reupload",
        "reuploads",
        "mirror",
        "unofficial",
    ];
    MARKERS
        .iter()
        .any(|m| combined.contains(m) && !q_low.contains(m))
}

/// Popularity & authority bonus for a Creator channel in `[-46.0, 56.0]`.
///
/// Strongly demotes YouTube auto-generated `"- Topic"` channels and tiny stubs,
/// penalizes secondary clip/updates/fan pages, and gives verified / high-follower
/// official creator channels authority over third-party commentary videos.
pub fn creator_popularity_bonus(
    query: &str,
    name: &str,
    handle: &str,
    subscriber_text: &str,
    verified: bool,
    has_avatar: bool,
    followed: bool,
) -> f64 {
    let mut bonus = 0.0;
    let is_topic = is_auto_topic_channel(name);
    let is_fan = is_secondary_fan_channel(query, name, handle);
    let subs = parse_compact_count(subscriber_text);

    if is_topic {
        bonus -= 34.0;
    }
    if is_fan {
        bonus -= 16.0;
    }

    if subs >= 1_000 {
        bonus += ((subs as f64 / 1_000.0 + 1.0).ln() * 3.0).min(20.0);
    } else if subs > 0 {
        bonus -= 16.0;
    } else if !verified && !followed {
        bonus -= 6.0;
    }

    if verified {
        bonus += 12.0;
    }
    // Official creator authority: real verified or well-followed creator channels
    // should beat third-party reaction/commentary videos about that creator.
    if !is_topic && !is_fan {
        if verified || subs >= 50_000 {
            bonus += 18.0;
        } else if subs >= 10_000 {
            bonus += 10.0;
        }
    }
    if has_avatar {
        bonus += 3.0;
    }
    if followed {
        bonus += 8.0;
    }
    if detect_query_intent(query) == QueryIntent::Creator {
        bonus += 16.0;
    }
    bonus
}

/// Popularity & authority bonus for a Movies & TV catalog title in `[-16.0, 46.0]`.
pub fn catalog_popularity_bonus(
    rating: Option<&str>,
    has_poster: bool,
    has_backdrop: bool,
    year: Option<u32>,
    in_library: bool,
    saved_locally: bool,
) -> f64 {
    let mut bonus = 0.0;
    let parsed_rating = rating.and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
    if parsed_rating > 0.0 {
        bonus += ((parsed_rating - 4.0).max(0.0) * 4.0).min(20.0);
        if parsed_rating >= 6.0 && has_poster {
            // Mainstream movie/show authority over soundtrack tracks and random clips.
            bonus += 12.0;
        }
    } else if !in_library {
        bonus -= if has_poster { 6.0 } else { 16.0 };
    }
    if has_poster {
        bonus += 5.0;
    }
    if has_backdrop {
        bonus += 2.0;
    }
    if let Some(y) = year
        && (1970..=2028).contains(&y)
    {
        bonus += 2.0;
    }
    if in_library {
        bonus += 10.0;
    }
    if saved_locally {
        bonus += 4.0;
    }
    bonus
}

/// Demotes movie/game soundtrack tracks ("Stay (From 'Interstellar')", "Main Theme", "OST")
/// unless the user explicitly asked for music/soundtrack.
pub fn soundtrack_penalty(query: &str, title: &str, subtitle: &str) -> f64 {
    if detect_query_intent(query) == QueryIntent::Music {
        return 0.0;
    }
    let combined = format!("{} {}", title.to_ascii_lowercase(), subtitle.to_ascii_lowercase());
    if combined.contains("(from ")
        || combined.contains("soundtrack")
        || combined.contains("main theme")
        || combined.contains("original motion picture")
        || combined.contains(" ost")
        || combined.ends_with(" ost")
    {
        -18.0
    } else {
        0.0
    }
}

/// True when `candidate` from autocomplete/spellcheck is a genuine spelling correction of
/// `raw_query` (e.g. `"nivk fuentes"` -> `"nick fuentes"`, `"interstelar"` -> `"interstellar"`),
/// and NOT merely a longer query completion (`"nick fuentes"` -> `"nick fuentes debate"`).
pub fn is_spelling_correction(raw_query: &str, candidate: &str) -> bool {
    let q_norm = normalize(raw_query);
    let c_norm = normalize(candidate);
    if q_norm.len() < 4 || c_norm.len() < 4 || q_norm == c_norm {
        return false;
    }
    // Reject completions that merely append extra words onto a valid prefix.
    if c_norm.starts_with(&format!("{q_norm} ")) || q_norm.starts_with(&format!("{c_norm} ")) {
        return false;
    }
    let q_toks = tokenize(&q_norm);
    let c_toks = tokenize(&c_norm);
    if q_toks.is_empty() || c_toks.is_empty() || q_toks.len().abs_diff(c_toks.len()) > 1 {
        return false;
    }
    let max_edits = if q_norm.len() <= 7 { 1 } else { 2 };
    let dist = damerau_levenshtein(&q_norm, &c_norm, max_edits);
    if dist <= max_edits {
        return true;
    }
    // Same word count where every token is either identical or within 1-2 edits / phonetic match.
    if q_toks.len() == c_toks.len() {
        let mut total_edits = 0usize;
        for (qt, ct) in q_toks.iter().zip(c_toks.iter()) {
            if qt == ct {
                continue;
            }
            let d = damerau_levenshtein(qt, ct, 2);
            let phon = qt.len() >= 4 && phonetic_key(qt) == phonetic_key(ct);
            if d > 2 && !phon {
                return false;
            }
            total_edits += d.min(2);
        }
        return total_edits > 0 && total_edits <= 3;
    }
    false
}

/// Suggests a likely spelling correction when `query` has a strong fuzzy or phonetic match
/// against one of `candidates` whose normalized text differs from `query`.
pub fn did_you_mean(query: &str, candidates: &[String]) -> Option<String> {
    let q_norm = normalize(query);
    if q_norm.len() < 4 {
        return None;
    }
    let q_strip = strip_leading_article(&q_norm);
    // If any candidate is already an exact normalized match (ignoring leading article),
    // never emit a bogus "Did you mean?" suggestion for a near-neighbor candidate.
    if candidates.iter().any(|raw| {
        let c_norm = normalize(raw);
        !c_norm.is_empty()
            && (c_norm == q_norm || (q_strip.len() >= 3 && strip_leading_article(&c_norm) == q_strip))
    }) {
        return None;
    }

    let q_phon = phonetic_key(&q_norm);
    let mut best_title: Option<String> = None;
    let mut best_score = 0.0_f64;

    for raw in candidates {
        let c_norm = normalize(raw);
        if c_norm.is_empty()
            || c_norm == q_norm
            || c_norm.contains(&q_norm)
            || q_norm.contains(&c_norm)
        {
            continue;
        }
        let dist = damerau_levenshtein(&q_norm, &c_norm, 2);
        let tri = trigram_similarity(&q_norm, &c_norm);
        let phon_match = q_norm.len() >= 4 && phonetic_key(&c_norm) == q_phon;
        if dist <= 2 || (tri >= 0.62 && q_norm.len().abs_diff(c_norm.len()) <= 3) || phon_match {
            let score = (if dist <= 2 { 100.0 - (dist as f64) * 15.0 } else { 0.0 })
                + tri * 50.0
                + if phon_match { 20.0 } else { 0.0 };
            if score > best_score {
                best_score = score;
                best_title = Some(raw.trim().to_string());
            }
        }
    }
    best_title
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catches_typos_transpositions_and_merged_words() {
        assert!(matches("interstelar", "Interstellar", ""));
        assert!(matches("batamn", "The Batman", ""));
        assert!(matches("nick fuentse", "Nick Fuentes Explains", ""));
        assert!(matches("nickfuentes", "Nick Fuentes", ""));
        assert!(matches("radiohed", "Radiohead", ""));
        assert!(!matches("interstelar", "Cooking with Gordon Ramsay", ""));
    }

    #[test]
    fn catches_phonetic_lookalikes() {
        assert_eq!(phonetic_key("phantom"), phonetic_key("fantom"));
        assert_eq!(phonetic_key("chris"), phonetic_key("kris"));
        assert!(matches("fantom thread", "Phantom Thread", ""));
        assert!(matches("nick fuentas", "Nick Fuentes", ""));
    }

    #[test]
    fn ranks_mainstream_rated_above_obscure_docs() {
        let obscure = text_relevance("batman", "Batman Unmasked Fan Documentary", "")
            + catalog_popularity_bonus(None, false, false, Some(2019), false, false);
        let mainstream = text_relevance("batman", "The Batman", "")
            + catalog_popularity_bonus(Some("7.8"), true, true, Some(2022), false, false);
        assert!(mainstream > obscure + 20.0, "mainstream={mainstream} vs obscure={obscure}");
    }

    #[test]
    fn suggests_did_you_mean_for_typos() {
        let pool = vec![
            "The Godfather".to_string(),
            "Interstellar".to_string(),
            "Inception".to_string(),
        ];
        assert_eq!(did_you_mean("interstelar", &pool).as_deref(), Some("Interstellar"));
        assert_eq!(did_you_mean("interstellar", &pool), None);
    }

    #[test]
    fn ranks_official_rumble_creator_above_topic_and_reaction_videos() {
        let q = "nick fuentes";
        let rumble_rel = text_relevance(q, "Nicholas J. Fuentes", "@nickjfuentes")
            .max(text_relevance(q, "nickjfuentes", "Nicholas J. Fuentes"));
        let rumble_score = rumble_rel
            + creator_popularity_bonus(
                q,
                "Nicholas J. Fuentes",
                "@nickjfuentes",
                "733,409 followers",
                true,
                true,
                false,
            );

        let topic_rel = text_relevance(q, "Nick Fuentes - Topic", "");
        let topic_score = topic_rel
            + creator_popularity_bonus(q, "Nick Fuentes - Topic", "", "120 subscribers", false, true, false);

        let updates_rel = text_relevance(q, "Nick Fuentes Updates", "@NickFuentesUpdates");
        let updates_score = updates_rel
            + creator_popularity_bonus(
                q,
                "Nick Fuentes Updates",
                "@NickFuentesUpdates",
                "187,563 followers",
                true,
                true,
                false,
            );

        let reaction_video_score =
            text_relevance(q, "Nick Fuentes EXPLODES On Tucker Carlson...", "Bless God Studios") + 7.0;

        assert!(
            rumble_score > topic_score + 50.0,
            "official rumble ({rumble_score}) must crush - Topic ({topic_score})"
        );
        assert!(
            rumble_score > updates_score + 10.0,
            "official rumble ({rumble_score}) must beat updates mirror ({updates_score})"
        );
        assert!(
            rumble_score > reaction_video_score + 20.0,
            "official rumble ({rumble_score}) must beat commentary clip ({reaction_video_score})"
        );
    }

    #[test]
    fn ranks_interstellar_movie_above_soundtrack() {
        let q = "interstellar";
        let movie_score = text_relevance(q, "Interstellar", "2014")
            + catalog_popularity_bonus(Some("8.7"), true, true, Some(2014), false, false);
        let ost_score = text_relevance(q, "Interstellar Main Theme", "Hans Zimmer")
            + soundtrack_penalty(q, "Interstellar Main Theme", "Hans Zimmer")
            + 12.0;
        assert!(
            movie_score > ost_score + 30.0,
            "movie ({movie_score}) must beat soundtrack ({ost_score})"
        );
    }

    #[test]
    fn validates_preflight_spelling_corrections_strictly() {
        assert!(is_spelling_correction("nivk fuentes", "nick fuentes"));
        assert!(is_spelling_correction("interstelar", "interstellar"));
        assert!(is_spelling_correction("radiohed", "radiohead"));
        assert!(!is_spelling_correction("nick fuentes", "nick fuentes"));
        assert!(!is_spelling_correction("nick fuentes", "nick fuentes debate"));
        assert!(!is_spelling_correction("batman", "batman begins"));
    }

    #[test]
    fn did_you_mean_suppresses_suggestion_when_exact_normalized_match_exists() {
        let pool = vec![
            "Interstellar".to_string(),
            "Interstellars".to_string(),
            "The Batman".to_string(),
            "Batmen".to_string(),
        ];
        assert_eq!(did_you_mean("interstellar", &pool), None);
        assert_eq!(did_you_mean("Interstellar!", &pool), None);
        assert_eq!(did_you_mean("batman", &pool), None);
        assert_eq!(did_you_mean("interstelar", &pool).as_deref(), Some("Interstellar"));
    }
}

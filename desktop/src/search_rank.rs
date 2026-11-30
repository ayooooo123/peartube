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
];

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

    if best < 0.65 {
        for &(key, syns) in SYNONYMS {
            if key == q_tok {
                for &syn in syns {
                    if cand_tokens.iter().any(|c| c == syn || c.starts_with(syn)) {
                        best = best.max(0.68);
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

/// Popularity bonus for a Movies & TV catalog title in `[0.0, 34.0]`.
pub fn catalog_popularity_bonus(
    rating: Option<&str>,
    has_poster: bool,
    has_backdrop: bool,
    year: Option<u32>,
    in_library: bool,
    saved_locally: bool,
) -> f64 {
    let mut bonus = 0.0;
    if let Some(r) = rating.and_then(|s| s.trim().parse::<f64>().ok())
        && r > 0.0
    {
        bonus += ((r - 4.0).max(0.0) * 4.0).min(20.0);
    }
    if has_poster {
        bonus += 5.0;
    }
    if has_backdrop {
        bonus += 2.0;
    }
    if let Some(y) = year
        && (1970..=2027).contains(&y)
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

/// Suggests a likely spelling correction when `query` has a strong fuzzy or phonetic match
/// against one of `candidates` whose normalized text differs from `query`.
pub fn did_you_mean(query: &str, candidates: &[String]) -> Option<String> {
    let q_norm = normalize(query);
    if q_norm.len() < 4 {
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
}

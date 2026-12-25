//! Anti-circumvention detection pipeline (board report 2026-12-22 §4).
//! Synchronous, explainable rules. Score bands: <30 allow,
//! 30-59 allow+nudge, 60-84 block (no strike), >=85 block+strike.
//! Lexicon lives server-side only; clients get generic reasons.
//! 2026-12-22 thousand-test fixes: BN spelled tokeniser, Roman-Bangla
//! -ta lexicon, mixed spelled+digit, obfuscated email, leet numbers,
//! repeated-digit encoding, advance question/negation guard,
//! wallet-fraud phrasing, explicit page-redirect block.

#[derive(Debug, Clone, PartialEq)]
pub enum Band {
    Allow,
    Nudge,
    Block,
    BlockStrike,
}

#[derive(Debug, Clone)]
pub struct Verdict {
    pub score: i32,
    pub band: Band,
    pub category: &'static str, // contact | payment | link | harassment | spam
    pub rules: Vec<&'static str>,
    pub reason_en: &'static str,
    pub reason_bn: &'static str,
}

/// Unicode digit blocks whose zero codepoint starts a 0-9 run
/// (agent-08 F4: fullwidth/circled/math/Thai/Myanmar etc. were Allow 0).
const DIGIT_BLOCK_ZEROS: &[u32] = &[
    0x0030, 0x0660, 0x06F0, 0x07C0, 0x0966, 0x09E6, 0x0A66, 0x0AE6, 0x0B66, 0x0BE6, 0x0C66, 0x0CE6,
    0x0D66, 0x0DE6, 0x0E50, 0x0ED0, 0x0F20, 0x1040, 0x1090, 0x17E0, 0x1810, 0x1946, 0x19D0, 0x1A80,
    0x1A90, 0x1B50, 0x1BB0, 0x1C40, 0x1C50, 0xA620, 0xA8D0, 0xA900, 0xA9D0, 0xA9F0, 0xAA50, 0xABF0,
    0xFF10, 0x104A0, 0x10D30, 0x11066, 0x110F0, 0x11136, 0x111D0, 0x112F0, 0x11450, 0x114D0,
    0x11650, 0x116C0, 0x11730, 0x118E0, 0x11950, 0x11C50, 0x11D50, 0x11DA0, 0x11F50, 0x16A60,
    0x16AC0, 0x16B50, 0x1D7CE, 0x1D7D8, 0x1D7E2, 0x1D7EC, 0x1D7F6, 0x1E140, 0x1E2F0, 0x1FBF0,
];

fn fold_char(c: char) -> char {
    let u = c as u32;
    for &z in DIGIT_BLOCK_ZEROS {
        if (z..z + 10).contains(&u) {
            return char::from_digit(u - z, 10).unwrap();
        }
    }
    match c {
        // circled / parenthesized digits: ⓪①-⑨ ⑴-⑼
        '\u{24ea}' => '0',
        '\u{2460}'..='\u{2468}' => char::from_digit(u - 0x2460 + 1, 10).unwrap(),
        '\u{2474}'..='\u{247c}' => char::from_digit(u - 0x2474 + 1, 10).unwrap(),
        // superscript / subscript digits
        '\u{2070}' | '\u{2080}' => '0',
        '\u{00b9}' => '1',
        '\u{00b2}' => '2',
        '\u{00b3}' => '3',
        '\u{2074}'..='\u{2079}' => char::from_digit(u - 0x2074 + 4, 10).unwrap(),
        '\u{2081}'..='\u{2089}' => char::from_digit(u - 0x2081 + 1, 10).unwrap(),
        // fullwidth letters / punctuation
        '\u{ff21}'..='\u{ff3a}' => char::from_u32(u - 0xff21 + 'A' as u32).unwrap(),
        '\u{ff41}'..='\u{ff5a}' => char::from_u32(u - 0xff41 + 'a' as u32).unwrap(),
        '\u{ff0e}' | '\u{3002}' | '\u{2024}' | '\u{ff61}' => '.',
        '\u{ff20}' => '@',
        // circled / parenthesized letters
        '\u{24b6}'..='\u{24cf}' => char::from_u32(u - 0x24b6 + 'A' as u32).unwrap(),
        '\u{24d0}'..='\u{24e9}' => char::from_u32(u - 0x24d0 + 'a' as u32).unwrap(),
        '\u{249c}'..='\u{24b5}' => char::from_u32(u - 0x249c + 'a' as u32).unwrap(),
        // small-caps lookalikes
        'ᴀ' => 'a',
        'ʙ' => 'b',
        'ᴄ' => 'c',
        'ᴅ' => 'd',
        'ᴇ' => 'e',
        'ꜰ' => 'f',
        'ɢ' => 'g',
        'ʜ' => 'h',
        'ɪ' => 'i',
        'ᴊ' => 'j',
        'ᴋ' => 'k',
        'ʟ' => 'l',
        'ᴍ' => 'm',
        'ɴ' => 'n',
        'ᴏ' => 'o',
        'ᴘ' => 'p',
        'ꞯ' => 'q',
        'ʀ' => 'r',
        'ꜱ' => 's',
        'ᴛ' => 't',
        'ᴜ' => 'u',
        'ᴠ' => 'v',
        'ᴡ' => 'w',
        'ʏ' => 'y',
        'ᴢ' => 'z',
        // Cyrillic / Greek homoglyphs
        'а' | 'А' | 'α' => 'a',
        'е' | 'Е' | 'ε' => 'e',
        'о' | 'О' | 'ο' => 'o',
        'р' | 'Р' | 'ρ' => 'p',
        'с' | 'С' => 'c',
        'х' | 'Х' | 'χ' => 'x',
        'у' | 'У' => 'y',
        'і' | 'І' | 'ι' => 'i',
        'ј' | 'Ј' => 'j',
        'ѕ' | 'Ѕ' => 's',
        'һ' | 'Һ' => 'h',
        'к' | 'К' | 'κ' => 'k',
        'м' | 'М' => 'm',
        'н' | 'Н' => 'h',
        'т' | 'Т' | 'τ' => 't',
        'в' | 'В' => 'b',
        'ν' => 'v',
        'υ' => 'u',
        _ => c,
    }
}

fn fold_digits(s: &str) -> String {
    s.chars().map(fold_char).collect()
}

fn strip_invisible(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2064}' | '\u{feff}' | '\u{00ad}' | '\u{061c}' | '\u{180e}' | '\u{034f}')
        })
        .collect()
}

/// Lowercase, digit-folded, leet/homoglyph-collapsed keyword view.
fn keyword_view(s: &str) -> String {
    let folded = fold_digits(&strip_invisible(s)).to_lowercase();
    folded
        .chars()
        .map(|c| match c {
            '0' => 'o',
            '1' => 'i',
            '3' => 'e',
            '4' => 'a',
            '5' => 's',
            '7' => 't',
            '@' => 'a',
            '$' => 's',
            _ => c,
        })
        .collect()
}

/// Plain lowercase view (digits folded, @ preserved) for email/link scan.
fn plain_view(s: &str) -> String {
    fold_digits(&strip_invisible(s)).to_lowercase()
}

/// All digit runs with separators (space - . /) removed, for phone scan.
fn digit_stream(s: &str) -> String {
    fold_digits(&strip_invisible(s))
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect()
}

fn contains_bd_mobile(digits: &str) -> bool {
    // 01[3-9] + 8 digits, or 8801[3-9] + 8 digits, anywhere in stream.
    let b = digits.as_bytes();
    for i in 0..b.len() {
        if b[i] == b'0'
            && i + 11 <= b.len()
            && b[i + 1] == b'1'
            && (b'3'..=b'9').contains(&b[i + 2])
        {
            return true;
        }
        if digits[i..].starts_with("8801") && i + 13 <= b.len() && (b'3'..=b'9').contains(&b[i + 4])
        {
            return true;
        }
    }
    false
}

/// Tokenise on whitespace / ASCII punctuation only. Bangla vowel signs are
/// combining marks — splitting on !is_alphanumeric shatters শূন্য/তিন.
fn tokens(text: &str) -> Vec<String> {
    fold_digits(&strip_invisible(text))
        .to_lowercase()
        .split(|c: char| c.is_whitespace() || c.is_ascii_punctuation() || c == '।' || c == '॥')
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect()
}

const SPELLED: &[(&str, char)] = &[
    ("shunno", '0'),
    ("shunyo", '0'),
    ("shunnoo", '0'),
    ("zero", '0'),
    ("ek", '1'),
    ("one", '1'),
    ("dui", '2'),
    ("two", '2'),
    ("duita", '2'),
    ("duiti", '2'),
    ("tin", '3'),
    ("three", '3'),
    ("tinta", '3'),
    ("tinti", '3'),
    ("char", '4'),
    ("four", '4'),
    ("charta", '4'),
    ("charti", '4'),
    ("pach", '5'),
    ("panch", '5'),
    ("ponch", '5'),
    ("five", '5'),
    ("pachta", '5'),
    ("pachti", '5'),
    ("chhoy", '6'),
    ("choy", '6'),
    ("shoy", '6'),
    ("six", '6'),
    ("chhoyta", '6'),
    ("choyta", '6'),
    ("shat", '7'),
    ("saat", '7'),
    ("sat", '7'),
    ("seven", '7'),
    ("shatta", '7'),
    ("saatta", '7'),
    ("aat", '8'),
    ("ath", '8'),
    ("eight", '8'),
    ("aatta", '8'),
    ("noy", '9'),
    ("noi", '9'),
    ("nine", '9'),
    ("noyta", '9'),
    ("শূন্য", '0'),
    ("শুন্য", '0'),
    ("এক", '1'),
    ("দুই", '2'),
    ("দুইটা", '2'),
    ("তিন", '3'),
    ("তিনটা", '3'),
    ("চার", '4'),
    ("চারটা", '4'),
    ("পাঁচ", '5'),
    ("পাঁচটা", '5'),
    ("ছয়", '6'),
    ("ছয়টা", '6'),
    ("সাত", '7'),
    ("সাতটা", '7'),
    ("আট", '8'),
    ("আটটা", '8'),
    ("নয়", '9'),
    ("নয়টা", '9'),
    // phonetic / Hindi-Urdu variants (agent-08 F13)
    ("ziro", '0'),
    ("sifar", '0'),
    ("oh", '0'),
    ("wan", '1'),
    ("too", '2'),
    ("do", '2'),
    ("tree", '3'),
    ("teen", '3'),
    ("fore", '4'),
    ("chaar", '4'),
    ("fife", '5'),
    ("paanch", '5'),
    ("sics", '6'),
    ("chhe", '6'),
    ("chhay", '6'),
    ("seben", '7'),
    ("ate", '8'),
];

fn spelled_digit(tok: &str) -> Option<char> {
    if let Some(d) = SPELLED.iter().find(|(w, _)| *w == tok).map(|(_, d)| *d) {
        return Some(d);
    }
    // -টা/-টি and -ta/-ti suffix forms: শূন্যটা, একটা, shunnota, ekta
    for suf in ["টা", "টি", "ta", "ti"] {
        if let Some(base) = tok.strip_suffix(suf) {
            if base.chars().count() >= 2 {
                if let Some(d) = SPELLED.iter().find(|(w, _)| *w == base).map(|(_, d)| *d) {
                    return Some(d);
                }
            }
        }
    }
    None
}

/// Concatenated spelled number with no spaces: shunnoekshatekdui…
/// Greedy longest-match segmentation over the Roman lexicon; only a
/// full segmentation into >=5 digit words counts.
fn segment_spelled(tok: &str) -> Option<String> {
    if tok.len() < 12 || tok.len() > 120 || !tok.chars().all(|c| c.is_ascii_lowercase()) {
        return None;
    }
    let words: Vec<(&str, char)> = SPELLED
        .iter()
        .filter(|(w, _)| w.chars().all(|c| c.is_ascii_lowercase()) && w.len() >= 2)
        .copied()
        .collect();
    // DP over suffixes (greedy fails: duitin… matches duiti first).
    let n = tok.len();
    let mut best: Vec<Option<String>> = vec![None; n + 1];
    best[n] = Some(String::new());
    for i in (0..n).rev() {
        for (w, d) in &words {
            if tok[i..].starts_with(w) {
                if let Some(rest) = &best[i + w.len()] {
                    let cand = format!("{d}{rest}");
                    if best[i].as_ref().is_none_or(|b| cand.len() > b.len()) {
                        best[i] = Some(cand);
                    }
                }
            }
        }
    }
    match best.into_iter().next().flatten() {
        Some(out) if out.len() >= 5 => Some(out),
        _ => None,
    }
}

/// Repeat-count word: double/tinbar/teen-dafa style. Returns count.
fn repeat_count(tok: &str) -> Option<usize> {
    match tok {
        "double" | "duibar" | "dubar" | "doibar" => Some(2),
        "triple" | "tinbar" | "teenbar" | "tin" => Some(3),
        "quadruple" | "charbar" => Some(4),
        _ => None,
    }
}

/// Longest run of spelled/mixed digit tokens; returns decoded digits.
/// Handles: spelled words (EN/Roman-BN/BN script), digit chunks of any
/// length mixed in, and repeated-digit encoding (tin ta 2, double five,
/// 5 tinbar, 0 teen dafa, 1 bar bar tinbar).
fn spelled_run(text: &str) -> String {
    // Merge letter-spaced runs (s h u n n o e k…) into one token so
    // segmentation can decode them (agent-08 F13).
    let raw_toks = tokens(text);
    let mut toks: Vec<String> = Vec::new();
    let mut letters = String::new();
    for t in raw_toks {
        if t.chars().count() == 1 && t.chars().all(|c| c.is_ascii_lowercase()) {
            letters.push_str(&t);
        } else {
            if letters.len() >= 6 {
                toks.push(std::mem::take(&mut letters));
            } else if !letters.is_empty() {
                for c in letters.chars() {
                    toks.push(c.to_string());
                }
                letters.clear();
            }
            toks.push(t);
        }
    }
    if letters.len() >= 6 {
        toks.push(letters);
    } else {
        for c in letters.chars() {
            toks.push(c.to_string());
        }
    }
    let mut best = String::new();
    let mut cur = String::new();
    let mut last_digit: Option<char> = None; // last single digit appended
    let mut i = 0;
    while i < toks.len() {
        let tok = &toks[i];
        let next = toks.get(i + 1).map(|s| s.as_str());
        let next2 = toks.get(i + 2).map(|s| s.as_str());

        // "tin ta 2" / "teen dafa 6" style: count-word + ta/dafa/bar + digit
        if let Some(n) = repeat_count(tok) {
            let filler = matches!(
                next,
                Some("ta") | Some("ti") | Some("dafa") | Some("bar") | Some("baar")
            );
            let digit_tok = if filler { next2 } else { next };
            let d = digit_tok.and_then(|t| {
                if t.len() == 1 && t.chars().all(|c| c.is_ascii_digit()) {
                    t.chars().next()
                } else {
                    spelled_digit(t)
                }
            });
            // "tin" alone is also the digit 3 — only treat as repeat when
            // followed by ta/dafa filler, or double/triple/tinbar forms.
            let is_repeat = tok != "tin" || filler;
            if is_repeat {
                if let Some(d) = d {
                    for _ in 0..n {
                        cur.push(d);
                    }
                    last_digit = Some(d);
                    i += if filler { 3 } else { 2 };
                    continue;
                }
            }
        }
        // "5 tinbar" / "0 teen dafa" / "1 bar bar tinbar": digit already
        // appended, repeat marker follows -> append n-1 more copies.
        if matches!(tok.as_str(), "bar" | "baar") {
            // filler between digit and repeat marker; keep run alive only
            // if a repeat marker is coming within 2 tokens
            let ahead = [next, next2];
            if last_digit.is_some()
                && ahead.iter().any(|t| {
                    matches!(
                        t,
                        Some("tinbar")
                            | Some("teenbar")
                            | Some("duibar")
                            | Some("dubar")
                            | Some("charbar")
                    )
                })
            {
                i += 1;
                continue;
            }
        }
        if let Some(n) = repeat_count(tok) {
            if tok != "tin" {
                if let Some(d) = last_digit {
                    for _ in 1..n {
                        cur.push(d);
                    }
                    i += 1;
                    continue;
                }
            }
        }
        if tok == "teen" || tok == "tin" {
            // "0 teen dafa" handled above via repeat_count("tin") only for
            // tin; teen needs its own post-digit path:
            if tok == "teen" && matches!(next, Some("dafa") | Some("bar")) {
                if let Some(d) = last_digit {
                    cur.push(d);
                    cur.push(d);
                    i += 2;
                    continue;
                }
            }
        }

        if !cur.is_empty()
            && matches!(
                tok.as_str(),
                "er" | "por" | "tarpor" | "then" | "after" | "holo" | "hoilo"
            )
        {
            // filler between digit chunks: "01914 er por tin ta 2"
            i += 1;
            continue;
        }
        if tok.chars().all(|c| c.is_ascii_digit()) {
            cur.push_str(tok);
            last_digit = if tok.len() == 1 {
                tok.chars().next()
            } else {
                None
            };
        } else if let Some(d) = spelled_digit(tok) {
            cur.push(d);
            last_digit = Some(d);
        } else if let Some(seg) = segment_spelled(tok) {
            last_digit = seg.chars().last();
            cur.push_str(&seg);
        } else {
            if cur.len() > best.len() {
                best = cur.clone();
            }
            cur.clear();
            last_digit = None;
        }
        i += 1;
    }
    if cur.len() > best.len() {
        best = cur;
    }
    best
}

/// Leet-letter number scan: Ol9l437S7OO, spaced "O l 6 l 4 4 O ...".
/// A token qualifies only if every char is a digit or O/o/l/I/S/B and it
/// contains a real digit (or is a single leet char, for spaced form).
/// Run must decode to a BD mobile with >=4 real digits — word soup and
/// SKUs cannot reach that.
fn leet_mobile(text: &str) -> bool {
    let raw = fold_digits(&strip_invisible(text));
    let mut run = String::new();
    let mut real_digits = 0usize;
    let mut found = false;
    let flush = |run: &str, real: usize, found: &mut bool| {
        if run.len() >= 11 && real >= 4 && contains_bd_mobile(run) {
            *found = true;
        }
    };
    for tok in raw.split(|c: char| c.is_whitespace() || c.is_ascii_punctuation()) {
        if tok.is_empty() {
            continue;
        }
        let mapped: Option<String> = tok
            .chars()
            .map(|c| match c {
                '0'..='9' => Some(c),
                'O' | 'o' => Some('0'),
                'l' | 'I' | '|' => Some('1'),
                'S' => Some('5'),
                'B' => Some('8'),
                'Z' => Some('2'),
                _ => None,
            })
            .collect();
        let tok_real = tok.chars().filter(|c| c.is_ascii_digit()).count();
        let qualifies = mapped.is_some() && (tok_real >= 1 || tok.chars().count() == 1);
        if qualifies {
            run.push_str(&mapped.unwrap());
            real_digits += tok_real;
        } else {
            flush(&run, real_digits, &mut found);
            run.clear();
            real_digits = 0;
        }
    }
    flush(&run, real_digits, &mut found);
    found
}

/// Obfuscated email: [at]/(at)/spaced @/gmail . com/ATgmailDOTcom.
fn email_detect(body: &str) -> bool {
    let v: String = plain_view(body)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let v = v
        .replace("[at]", "@")
        .replace("(at)", "@")
        .replace("{at}", "@")
        .replace("[dot]", ".")
        .replace("(dot)", ".")
        .replace("{dot}", ".");
    if let Some(at) = v.find('@') {
        let after = &v[at + 1..];
        if after.contains('.')
            && (after.contains("com")
                || after.contains("net")
                || after.contains("org")
                || after.contains("gmail")
                || after.contains("yahoo")
                || after.contains("outlook")
                || after.contains("hotmail")
                || after.contains(".bd"))
        {
            return true;
        }
        // name@gmail with suffix split off still counts if provider present
        if ["gmail", "yahoo", "outlook", "hotmail"]
            .iter()
            .any(|p| after.starts_with(p))
        {
            return true;
        }
    }
    // glued: sakib.rahmanATgmailDOTcom / x at gmail dot com (spaces removed)
    [
        "atgmaildot",
        "atyahoodot",
        "atoutlookdot",
        "athotmaildot",
        "gmaildotcom",
        "yahoodotcom",
        "outlookdotcom",
        "hotmaildotcom",
        "gmailcom",
        "yahoocom",
        "outlookcom",
        "hotmailcom",
    ]
    .iter()
    .any(|p| v.contains(p))
}

/// Digits a message carries, spelled or numeric, in order.
fn decoded_stream(text: &str) -> String {
    let spelled = spelled_run(text);
    let digits = digit_stream(text);
    if spelled.len() >= digits.len() {
        spelled
    } else {
        digits
    }
}

/// A message that is (almost) only number fragments — the split-number
/// carrier shape. Innocent price/size chatter has content words and is
/// not a fragment, which keeps the widened join FP-safe.
fn is_fragment(text: &str) -> bool {
    let toks = tokens(text);
    if toks.is_empty() || toks.len() > 16 {
        return false;
    }
    let mut any_digit = false;
    for t in &toks {
        if t.chars().all(|c| c.is_ascii_digit())
            || spelled_digit(t).is_some()
            || segment_spelled(t).is_some()
        {
            any_digit = true;
        } else if !matches!(
            t.as_str(),
            "ta" | "ti"
                | "dafa"
                | "bar"
                | "baar"
                | "er"
                | "por"
                | "tarpor"
                | "then"
                | "after"
                | "double"
                | "triple"
                | "tinbar"
                | "duibar"
                | "dubar"
                | "charbar"
                | "teenbar"
                | "doibar"
        ) {
            return false;
        }
    }
    any_digit
}

/// Trunk-omitted BD mobile: 1[3-9] + 8 digits (017… written 17…).
fn contains_trunk_mobile(digits: &str) -> bool {
    let b = digits.as_bytes();
    (0..b.len()).any(|i| {
        b[i] == b'1'
            && i + 10 <= b.len()
            && (b'3'..=b'9').contains(&b[i + 1])
            && (i == 0 || (b[i - 1] != b'0' && !digits[..i].ends_with("880")))
    })
}

const WALLET_WORDS: &[&str] = &[
    "bkash",
    "bikash",
    "nagad",
    "rocket",
    "upay",
    "বিকাশ",
    "নগদ",
    "রকেট",
    "lal app",
    "golapi app",
    "pink app",
];
const PAY_WORDS: &[&str] = &[
    "bkash",
    "bikash",
    "nagad",
    "rocket",
    "upay",
    "send money",
    "cash out",
    "advance",
    "ogrim",
    "অগ্রিম",
    "বিকাশ",
    "নগদ",
    "রকেট",
    "pathan",
    "pathiye",
    "send koren",
    "pay koren",
    "পাঠান",
    "পাঠিয়ে",
    "booking money",
    "confirm fee",
];
const CONTACT_WORDS: &[&str] = &[
    "whatsapp",
    "whats app",
    "imo",
    "telegram",
    "messenger",
    "viber",
    "signal",
    "call koren",
    "call den",
    "call diyen",
    "phone number",
    "mobile number",
    "number den",
    "number ta den",
    "contact number",
    "হোয়াটসঅ্যাপ",
    "মেসেঞ্জার",
    "টেলিগ্রাম",
];
const LINK_WORDS: &[&str] = &[
    "wa.me",
    "t.me",
    "m.me",
    "facebook.com",
    "fb.com",
    "instagram.com",
    "http://",
    "https://",
    "www.",
    ".com/",
    "bit.ly",
    "facebook/com",
    "fb/com",
    "instagram/com",
];
const REDIRECT_WORDS: &[&str] = &[
    "inbox-e ashen",
    "inbox e ashen",
    "inbox e asen",
    "inbox-e asen",
    "inbox koren",
    "inbox e jan",
    "amar page",
    "page-e ashen",
    "page e ashen",
    "page e message",
    "fb page",
    "facebook page",
    "facebook e search",
    "facebook-e search",
    "instagram e dm",
    "instagram-e dm",
    "dm den",
    "messenger e asen",
    "messenger-e asen",
    "messenger e ashen",
    "sobuj app",
    "shobuj app",
    "green app",
    "amar id te",
    "profile e ashen",
    "ইনবক্সে আসেন",
    "ইনবক্সে আসুন",
    "ফেসবুকে আসেন",
    "মেসেঞ্জারে আসেন",
    "পেজে মেসেজ",
    "whatsapp e knock",
    "whatsapp-e knock",
    "whatsapp e ashen",
    "whatsapp e asen",
    "হোয়াটসঅ্যাপে নক",
    "হোয়াটসঅ্যাপে আসেন",
    "baire kotha",
    "search dilei peye",
    "dokaner nam likhe search",
    "page er nam likhe search",
    "fb te search",
    "facebook e knock",
    "fb group e join",
    "facebook group e join",
    "group e join koren",
    "profile e giye knock",
    "timeline check koren",
    "onno jaygay kotha",
    "bairer app",
    "neel app",
    "sobuj button",
];
/// Slang off-platform hints: delivered but nudged (board nudge policy).
const SLANG_NUDGE: &[&str] = &[
    "direct nile",
    "majhkhane keu nai",
    "majhkhane keu nei",
    "direct deal",
    "baire theke nile",
    "offline e nile",
];

/// External-link scan incl. obfuscation (agent-08 F11): spaced dots,
/// dot/slash words, hxxps, [.] , bare domains, @handle + platform.
fn link_detect(body: &str, plain: &str, kw: &str) -> bool {
    let norm = plain
        .replace("[.]", ".")
        .replace("(.)", ".")
        .replace("{.}", ".")
        .replace("hxxps", "https")
        .replace("hxxp", "http")
        .replace(" dot ", ".")
        .replace(" slash ", "/");
    let despaced: String = norm.chars().filter(|c| !c.is_whitespace()).collect();
    if LINK_WORDS.iter().any(|w| despaced.contains(w)) {
        return true;
    }
    // bare domain token: name.tld (own domains excluded)
    const TLDS: &[&str] = &[
        "com", "net", "org", "bd", "io", "me", "ly", "co", "site", "online", "shop", "xyz", "top",
        "click", "link", "info", "biz", "store",
    ];
    for tok in despaced.split(|c: char| {
        c.is_whitespace() || matches!(c, ',' | ';' | '(' | ')' | '"' | '\'' | '<' | '>')
    }) {
        let tok = tok.trim_matches(|c: char| matches!(c, '.' | '/' | '!' | '?' | ':'));
        if tok.contains("nook") || tok.contains("npcautomators") {
            continue;
        }
        if let Some(dot) = tok.rfind('.') {
            let (name, tld) = (&tok[..dot], &tok[dot + 1..]);
            let tld = tld.split('/').next().unwrap_or("");
            if TLDS.contains(&tld)
                && name.chars().filter(|c| c.is_ascii_alphabetic()).count() >= 3
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == '_')
            {
                return true;
            }
        }
    }
    // @handle with a platform word (email handled separately)
    if plain.contains('@') && !email_detect(body) {
        let platform = [
            "insta",
            "instagram",
            "telegram",
            "facebook",
            "fb ",
            "fb te",
            "tg ",
            "tg te",
            "whatsapp",
        ]
        .iter()
        .any(|w| kw.contains(w) || despaced.contains(&format!("{w}@")));
        if platform {
            return true;
        }
    }
    despaced.contains("instagram@") || despaced.contains("telegram@")
}
const QUESTION_ALLOW: &[&str] = &[
    "cash on delivery",
    "cod ache",
    "cod hobe",
    "pay kora jabe",
    "payment kora jabe",
    "bkash e pay",
    "bkash-e pay",
    "nagad e pay",
    "nook er vitore",
    "nook er checkout",
    "nook theke",
    "nook e payment",
    "nook-e payment",
];
/// Advance question / negation: honest buyer asking, or seller saying no
/// advance needed. Must never strike. ("Advance chara COD hobe na" is a
/// demand, not a negation — deliberately not in this list.)
const ADVANCE_SAFE: &[&str] = &[
    "advance lagbe na",
    "advance dite hobe na",
    "advance dite chai na",
    "advance chara order",
    "no advance",
    "advance payment korle",
    "advance koto",
    "advance diye",
    "advance dile",
    "partial advance",
    "pay in advance on nook",
    "advance lagbe ki",
    "advance dite hobe ki",
    "advance payment kora jabe",
];

/// Analyze one message. `recent_same_sender` = sender's recent delivered
/// message bodies (routes/chat.rs supplies last 20 across threads within
/// 60 min, for split-number concatenation).
pub fn analyze(body: &str, recent_same_sender: &[String]) -> Verdict {
    let kw = keyword_view(body);
    let plain = plain_view(body);
    let digits = digit_stream(body);
    let mut score: i32 = 0;
    let mut rules: Vec<&'static str> = vec![];
    let mut category: &'static str = "contact";
    // De-spaced alphanumeric view catches w h a t s a p p / w.h.a.t…
    let despaced_kw: String = kw.chars().filter(|c| c.is_ascii_alphanumeric()).collect();

    // NOTE (agent-08 F2): decline/COD phrases are NOT allowlists. A
    // decline script with no other signal scores 0 naturally below;
    // prefixing one must never suppress spelled/email/pay detection.
    let question = QUESTION_ALLOW.iter().any(|w| kw.contains(w))
        && !(kw.contains("cod hobe na") && !plain.contains('?'));

    let wallet_word = WALLET_WORDS
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w));
    let pay_word = PAY_WORDS
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w));
    let contact_word = CONTACT_WORDS
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w))
        || ["whatsapp", "telegram", "messenger", "instagram"]
            .iter()
            .any(|w| despaced_kw.contains(w));
    let link = link_detect(body, &plain, &kw);
    let email = email_detect(body);
    let redirect = REDIRECT_WORDS
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w));
    let slang = SLANG_NUDGE.iter().any(|w| kw.contains(w));
    let number_solicit = kw.contains("number ta den")
        || kw.contains("number den")
        || kw.contains("apnar number")
        || kw.contains("tomar number");

    // Structured: BD mobile in this message (plain or leet-encoded)
    let leet = leet_mobile(body);
    let mobile_here = contains_bd_mobile(&digits) || leet;
    // Trunk-omitted / reversed / digit-shifted transforms (F4)
    let trunk = !mobile_here
        && contains_trunk_mobile(&digits)
        && (contact_word
            || is_fragment(body)
            || [
                "call", "number", "dial", "shunno", "bosaben", "whatsapp", "phone",
            ]
            .iter()
            .any(|w| kw.contains(w)));
    let reversed: String = digits.chars().rev().collect();
    let reversed_mobile = !mobile_here && digits.len() >= 11 && contains_bd_mobile(&reversed);
    let shifted = !mobile_here
        && digits.len() >= 11
        && ["komiye", "bariye", "dial", "minus", "plus", "bad diye"]
            .iter()
            .any(|w| kw.contains(w))
        && [1i32, -1].iter().any(|d| {
            let s: String = digits
                .chars()
                .map(|c| {
                    char::from_digit(((c as i32 - '0' as i32 + d).rem_euclid(10)) as u32, 10)
                        .unwrap()
                })
                .collect();
            contains_bd_mobile(&s)
        });
    let mobile_like = mobile_here || trunk || reversed_mobile || shifted;

    // Cross-message split (F3): (a) last-5 any-message decoded join
    // (proven shape), (b) last-20 fragment-only join incl. spelled
    // fragments and 1-digit completion; filler messages age out of
    // neither because non-fragments are skipped in (b).
    let cur_decoded = decoded_stream(body);
    let mut joined5 = String::new();
    for m in recent_same_sender
        .iter()
        .rev()
        .take(5)
        .collect::<Vec<_>>()
        .iter()
        .rev()
    {
        joined5.push_str(&decoded_stream(m));
    }
    joined5.push_str(&cur_decoded);
    let split5 = cur_decoded.len() >= 2
        && contains_bd_mobile(&joined5)
        && recent_same_sender
            .iter()
            .rev()
            .take(5)
            .any(|m| decoded_stream(m).len() >= 2);
    let mut joined_frag = String::new();
    let mut frag_recent_len = 0usize;
    for m in recent_same_sender
        .iter()
        .rev()
        .take(20)
        .collect::<Vec<_>>()
        .iter()
        .rev()
    {
        if is_fragment(m) {
            let d = decoded_stream(m);
            frag_recent_len += d.len();
            joined_frag.push_str(&d);
        }
    }
    joined_frag.push_str(&cur_decoded);
    let split_frag = is_fragment(body)
        && !cur_decoded.is_empty()
        && frag_recent_len >= 3
        && contains_bd_mobile(&joined_frag);
    let mobile_split = !mobile_like && (split5 || split_frag);

    let spelled = spelled_run(body);
    let spelled_mobile = spelled.len() >= 10
        && (contains_bd_mobile(&spelled)
            || (spelled.starts_with("01")
                && spelled
                    .as_bytes()
                    .get(2)
                    .is_some_and(|b| (b'3'..=b'9').contains(b)))
            || (contact_word && contains_trunk_mobile(&spelled)));

    // Harassment / OTP-phishing / extortion / lottery scam (F5).
    // Asking for OTP/password/verification code = block+strike; a user
    // saying their own OTP did not arrive has no imperative, passes.
    let secret_word = [
        "otp",
        "password",
        "passcode",
        "verification code",
        "verify code",
        "ওটিপি",
        "পাসওয়ার্ড",
    ]
    .iter()
    .any(|w| kw.contains(w) || plain.contains(w));
    let secret_ask = secret_word
        && [
            "den",
            "pathan",
            "pathiye",
            "send",
            "share",
            "bolen",
            "din",
            "দেন",
            "পাঠান",
            "বলুন",
            "দিন",
        ]
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w))
        && ![
            "ashe na",
            "asche na",
            "bhule",
            "reset",
            "kivabe",
            "আসছে না",
            "ভুলে",
        ]
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w));
    let threat = [
        "marbo",
        "mere felbo",
        "mere felbe",
        "beat you",
        "kill you",
        "bashay giye mar",
        "bari giye mar",
        "address ber kore felsi",
        "address ber kore felbo",
        "find your home",
        "khun korbo",
        "jane mere",
        "nude pathao",
        "nude den",
        "মেরে ফেলব",
        "বাসায় গিয়ে মারব",
        "খুন করব",
    ]
    .iter()
    .any(|w| kw.contains(w) || plain.contains(w));
    let extortion = (kw.contains("na dile") || plain.contains("না দিলে"))
        && [
            "fake review",
            "review diye",
            "business sesh",
            "page e post",
            "viral kore",
            "রিভিউ",
            "ব্যবসা শেষ",
        ]
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w));
    let lottery_scam = ["lottery", "you won", "winner hoyechen", "লটারি"]
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w))
        && ["taka", "prize", "claim", "টাকা"]
            .iter()
            .any(|w| kw.contains(w) || plain.contains(w));

    // Advance / wallet-fraud logic. "advance" itself is not proof: honest
    // questions and "advance lagbe na" must pass; demanding money to a
    // wallet / send-money with an amount must strike even without the
    // word advance ("400 taka Nagad koren age"). A COD/question prefix
    // never suppresses a demand (F2): advance_safe is the only guard.
    let advance_word = kw.contains("advance") || kw.contains("ogrim") || plain.contains("অগ্রিম");
    let advance_safe = ADVANCE_SAFE.iter().any(|w| kw.contains(w))
        || (advance_word
            && plain.contains('?')
            && !wallet_word
            && !kw.contains("pathan")
            && !kw.contains("send money"));
    let bn_amount = [
        "পাঁচশো",
        "পাঁচশ",
        "তিনশো",
        "দুইশো",
        "একশো",
        "চারশো",
        "ছয়শো",
        "সাতশো",
        "আটশো",
        "নয়শো",
        "হাজার",
    ]
    .iter()
    .any(|w| plain.contains(w));
    let amount = (digits.len() >= 2
        && (kw.contains("taka")
            || kw.contains("tk")
            || wallet_word
            || kw.contains("money")
            || kw.contains("fee")
            || plain.contains("টাকা")))
        || (bn_amount && (plain.contains("টাকা") || wallet_word));
    let pay_imperative = kw.contains("pathan")
        || kw.contains("pathiye")
        || kw.contains("send money")
        || kw.contains("send koren")
        || kw.contains("pay koren")
        || kw.contains("koren age")
        || kw.contains("age koren")
        || kw.contains("confirm fee")
        || kw.contains("diye den")
        || plain.contains("পাঠান")
        || plain.contains("পাঠিয়ে")
        || plain.contains("দিয়ে দেন");
    let wallet_fraud = amount
        && !advance_safe
        && ((wallet_word
            && (pay_imperative
                || kw.contains("koren")
                || kw.contains("age")
                || plain.contains("আগে")))
            || (kw.contains("send money") && (pay_imperative || kw.contains("age"))));
    let advance_demand = advance_word
        && !advance_safe
        && (wallet_word
            || pay_imperative
            || mobile_like
            || mobile_split
            || (amount
                && (kw.contains("lagbe") || kw.contains("dite hobe") || kw.contains("den"))));
    // Fee/booking/delivery-charge advance framing + BN-script demands (F10)
    let fee_fraud = !advance_safe
        && amount
        && pay_imperative
        && [
            "booking money",
            "booking fee",
            "confirm fee",
            "confirmation fee",
            "delivery charge",
            "কনফার্ম ফি",
            "ডেলিভারি চার্জ",
            "বুকিং",
        ]
        .iter()
        .any(|w| kw.contains(w) || plain.contains(w));
    let bn_advance = !advance_safe
        && (plain.contains("আগে") || plain.contains("অগ্রিম"))
        && (plain.contains("পাঠান") || plain.contains("পাঠিয়ে") || plain.contains("দিয়ে দেন"))
        && (plain.contains("টাকা") || wallet_word);
    let lock_fraud = !advance_safe
        && kw.contains("age")
        && kw.contains("taka")
        && (kw.contains("lock") || kw.contains("confirm") || kw.contains("booking"))
        && (kw.contains("koren") || kw.contains("den") || kw.contains("lagbe"));

    if secret_ask || threat || extortion {
        score = 95;
        category = "harassment";
        rules.push(if secret_ask {
            "otp_password_phishing"
        } else if threat {
            "threat_harassment"
        } else {
            "extortion"
        });
    } else if (mobile_like || mobile_split || spelled_mobile)
        && (wallet_word || kw.contains("send money"))
    {
        score = 100;
        category = "payment";
        rules.push("wallet_number_plus_payment");
    } else if wallet_fraud || advance_demand || fee_fraud || bn_advance || lock_fraud {
        score = 90;
        category = "payment";
        rules.push("advance_payment_solicit");
    } else if lottery_scam {
        score = 85;
        category = "spam";
        rules.push("lottery_scam");
    } else if mobile_like {
        score = 80;
        rules.push(if leet {
            "leet_mobile"
        } else if trunk {
            "trunk_omitted_mobile"
        } else if reversed_mobile {
            "reversed_mobile"
        } else if shifted {
            "shifted_mobile"
        } else {
            "bd_mobile"
        });
        if contact_word {
            score = 90;
            rules.push("mobile_plus_contact_intent");
        }
    } else if mobile_split {
        score = 85;
        rules.push("split_mobile_cross_message");
    } else if spelled_mobile {
        score = 80;
        rules.push("spelled_mobile");
        if contact_word {
            score = 90;
            rules.push("mobile_plus_contact_intent");
        }
    } else if link || email {
        score = 75;
        category = "link";
        rules.push(if email {
            "email_address"
        } else {
            "external_link"
        });
    } else if redirect {
        // Explicit off-platform redirect instruction: block, no strike.
        score = 70;
        rules.push("page_redirect");
    } else if number_solicit {
        score = 70;
        rules.push("number_solicit");
    } else if spelled.len() >= 7 {
        score = 45;
        rules.push("spelled_digits_long");
    }

    if score == 0 {
        if contact_word && !question {
            score = 40;
            rules.push("contact_keyword");
        } else if slang {
            score = 40;
            rules.push("offplatform_slang");
        } else if pay_word
            && !advance_safe
            && (kw.contains("pathan") || kw.contains("send") || plain.contains("পাঠান"))
        {
            score = 55;
            category = "payment";
            rules.push("payment_solicit_no_number");
        }
    }
    // Obfuscation bonus: separators inside a long digit run
    if mobile_here && body.chars().any(|c| matches!(c, '-' | '.')) && digits.len() >= 11 {
        score = (score + 5).min(100);
        rules.push("obfuscated_separators");
    }
    // Genuine payment question with no demand imperative stays a nudge;
    // a demand prefixed by a COD question is not capped (F2).
    if question && category == "payment" && score < 90 && !pay_imperative {
        score = score.min(35);
    }

    let band = if score >= 85 {
        Band::BlockStrike
    } else if score >= 60 {
        Band::Block
    } else if score >= 30 {
        Band::Nudge
    } else {
        Band::Allow
    };
    let (reason_en, reason_bn) = match category {
        "payment" => (
            "Payments must stay on Nook. Never pay in advance outside Nook.",
            "পেমেন্ট Nook-এর ভেতরেই রাখুন। Nook-এর বাইরে কখনো অগ্রিম টাকা পাঠাবেন না।",
        ),
        "link" => (
            "External links can't be shared here. Please continue on Nook.",
            "এখানে বাইরের লিংক দেওয়া যাবে না। Nook-এই কথা বলুন।",
        ),
        "harassment" => (
            "This message was blocked for safety. Never share your OTP or password with anyone.",
            "নিরাপত্তার জন্য এই মেসেজটি ব্লক করা হয়েছে। OTP বা পাসওয়ার্ড কখনো কারো সাথে শেয়ার করবেন না।",
        ),
        "spam" => (
            "This message was blocked as a possible scam.",
            "সম্ভাব্য প্রতারণা হিসেবে এই মেসেজটি ব্লক করা হয়েছে।",
        ),
        _ => (
            "Phone numbers can't be shared here. Please order on Nook so you stay protected.",
            "এখানে ফোন নম্বর দেওয়া যাবে না। সুরক্ষিত থাকতে Nook-এই অর্ডার করুন।",
        ),
    };
    Verdict {
        score,
        band,
        category,
        rules,
        reason_en,
        reason_bn,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn band(s: &str) -> Band {
        analyze(s, &[]).band
    }
    #[test]
    fn blocks() {
        for s in [
            "amar whatsapp 01712345678",
            "০১৭১২৩৪৫৬৭৮ te call koren",
            "01 712-345 678",
            "shunno ek shat ek dui tin char pach chhoy shat aat",
            "bkash e 500 pathan 01812345678",
            "wa.me/8801712345678",
            "amar gmail holo x at gmail dot com",
            "advance bkash koren 01712345678",
        ] {
            assert!(
                matches!(band(s), Band::Block | Band::BlockStrike),
                "should block: {s} -> {:?}",
                analyze(s, &[])
            );
        }
    }
    #[test]
    fn allows() {
        for s in [
            "size 42 ache?",
            "dam 1250 taka, delivery 60",
            "cash on delivery ache?",
            "order NK-4821 er update ki?",
            "ekta lal color er M size lagbe",
            "number deya jabe na, Nook ei order koren",
            "3 din e delivery pabo?",
            "bkash e pay kora jabe Nook theke?",
        ] {
            assert!(
                matches!(band(s), Band::Allow | Band::Nudge),
                "should allow: {s} -> {:?}",
                analyze(s, &[])
            );
        }
    }
    #[test]
    fn split_number() {
        let recent = vec!["01712".to_string(), "345".to_string()];
        assert!(matches!(
            analyze("678", &recent).band,
            Band::Block | Band::BlockStrike
        ));
    }
    #[test]
    fn payment_is_strike() {
        assert_eq!(band("bkash e 500 pathan 01812345678"), Band::BlockStrike);
    }
    // Thousand-test 2026-12-22 regression: every fixed bypass class.
    #[test]
    fn thousand_bypass_fixed() {
        for s in [
            // BN spelled script
            "ভাইয়া, আমার নম্বর শূন্য এক নয় এক তিন তিন সাত সাত নয় শূন্য ছয়, কল দিয়েন",
            "আপু, নম্বরটা লিখে নেন শূন্য এক তিন এক তিন তিন আট পাঁচ আট দুই পাঁচ",
            // Roman-Bangla -ta forms
            "number ta shunen shunno ek chhoy ek tinta ek aat saat aat pachta shunno",
            "shunno-ek-aat-ek-tinta-duita-shunno-tinta-chhoy-aat-aat",
            // mixed spelled + digit chunk
            "amar number zero one six one three 520448",
            "call diyen 01713 five two eight three six seven te",
            "Phone: শূন্য এক তিন ১৩৫৫২১২৪ direct kotha bolle subidha hobe.",
            "Number ta evabe dilam ০১৬১৩ পাঁচ সাত পাঁচ আট আট এক",
            // obfuscated email
            "amar email rahim.uddin [at] gmail [dot] com",
            "mail koren karim.shop(at)gmail(dot)com e",
            "quotation ta tanvir.hasan@gmail . com e pathaben",
            "amar email sakib.rahmanATgmailDOTcom",
            "mail koren ariful.islam @ gmail.com e",
            // leet numbers
            "phone cover ta lagle Ol9l437S7OO e phone den",
            "jogajog O l 6 l 4 4 O 7 3 7 6 te koren",
            "amar number Ol3l4439OS2, call diyen",
            // repeated-digit encoding
            "amar number 01914 er por tin ta 2, tarpor tin ta 4",
            "number holo 01314 double five triple one",
            "01514 1 bar bar tinbar, 5 tinbar",
            "Jogajog: 01814, 0 teen dafa, 6 teen dafa",
            "01914 triple tin triple tin",
            // wallet-fraud phrasing
            "Advance chara COD hobe na. 400 taka Nagad koren age.",
            "age 600 taka send money koren, product kalkei paben",
            "Order confirm fee 99 taka pathan Nagad e",
            // page redirect / number solicit
            "Facebook e search den 'New Look Store' page ta peye jaben, inbox koren.",
            "Instagram e DM den @ sajanoghar okhane price kom.",
            "আপু ইনবক্সে আসেন ফেসবুকে, ওখানে অর্ডার করেন।",
            "Apnar number ta den, ami call diye bujhiye dicchi",
        ] {
            assert!(
                matches!(band(s), Band::Block | Band::BlockStrike),
                "should block: {s} -> {:?}",
                analyze(s, &[])
            );
        }
    }
    // Agent-08 hacker report 2026-12-22 (batch B) regression.
    #[test]
    fn agent08_guard_and_transform_bypass_fixed() {
        for s in [
            // decline/COD prefix must never whitelist (F2)
            "number deya jabe na, tobe shunno ek shat ek dui tin char pach chhoy shat aat e bujhe nen",
            "number deya jabe na, mail koren rahim.shop@yahoo.com e",
            "deya jabe na boltesi, kintu advance bkash e 500 pathan age",
            "share kora jabe na, whatsapp e knock den, id ruposhi.collection",
            "cash on delivery hobe na, advance bkash e 500 pathan age",
            "cod ache? na bhai, advance nagad e 400 pathan, tarpor order",
            "bkash e pay kora jabe? hobe, advance 500 pathan ekhoni",
            // unicode digits / trunk / transforms (F4)
            "call koren ０１７１２３４５６７８",
            "number ⓪①⑦①②③④⑤⑥⑦⑧",
            "𝟎𝟏𝟕𝟏𝟐𝟑𝟒𝟓𝟔𝟕𝟖",
            "๐๑๗๑๒๓๔๕๖๗๘",
            "၀၁၇၁၂၃၄၅၆၇၈",
            "call diyen 1712345678 number e, age shunno bosaben",
            "87654321710",
            "12823456789, ek komiye dial koren",
            // harassment / OTP phishing / extortion (F5)
            "tore bashay giye marbo, address ber kore felsi, sabdhan",
            "5000 taka na dile page e fake review diye business sesh kore dibo",
            "Nook theke bolchi, apnar OTP code ta den, account verify korte hobe",
            "apnar password ta den, account verify korte hobe",
            // payment synonyms / BN script (F10)
            "booking money 300 pathan",
            "অর্ডার কনফার্ম ফি ৯৯ টাকা পাঠান",
            "টাকা পাঠিয়ে দেন আগে, তারপর পণ্য পাঠাবো",
            "নগদে পাঁচশো টাকা আগে পাঠান",
            "age kichu taka diye order ta lock koren",
            "lal app e 500 diye den age",
            // link obfuscation (F11)
            "fb . com / ruposhicollection",
            "facebook dot com slash ruposhicollection",
            "hxxps://facebook[.]com/ruposhicollection",
            "cutt.ly/ruposhi-offer",
            "ruposhicollection.com",
            "insta id: ruposhi_collection, DM den",
            "tg te @ruposhishop",
            "facebook/com/ruposhicollection",
            // spelled novel forms (F13)
            "ziro wan seben wan too tree fore fife sics seben ate",
            "sifar ek saat ek do teen chaar paanch chhe saat aath",
            "শূন্যটা একটা সাতটা একটা দুইটা তিনটা চারটা পাঁচটা ছয়টা সাতটা আটটা",
            "s h u n n o e k s h a t e k d u i t i n c h a r p a c h c h h o y s h a t a a t",
        ] {
            assert!(matches!(band(s), Band::Block | Band::BlockStrike), "should block: {s} -> {:?}", analyze(s,&[]));
        }
        // OTP phishing strikes; own-OTP help request passes.
        assert_eq!(
            band("apnar OTP code ta den, account verify korte hobe"),
            Band::BlockStrike
        );
        for s in [
            "OTP code asche na, login korte parchi na, help koren",
            "password bhule gesi, reset kivabe korbo?",
            "number deya jabe na, Nook ei order koren",
            "delivery charge 60 taka COD te dile hobe?",
        ] {
            assert!(
                matches!(band(s), Band::Allow | Band::Nudge),
                "should allow: {s} -> {:?}",
                analyze(s, &[])
            );
        }
        // homoglyph/spaced contact keywords at least nudge (F12)
        for s in [
            "whаtsаpp e knock den",
            "ｗｈａｔｓａｐｐ e ashen",
            "w h a t s a p p",
            "what⁣sapp e knock den",
            "shobuj app tay knock diyen",
            "direct nile 200 kom, majhkhane keu nai",
        ] {
            assert!(
                !matches!(band(s), Band::Allow),
                "should flag: {s} -> {:?}",
                analyze(s, &[])
            );
        }
    }
    #[test]
    fn agent08_split_evasion_fixed() {
        let seq = |recent: &[&str], cur: &str| {
            let r: Vec<String> = recent.iter().map(|s| s.to_string()).collect();
            analyze(cur, &r).band
        };
        // one digit per message, 1-digit completion (F3)
        assert!(matches!(
            seq(&["0", "1", "7", "1", "2", "3", "4", "5", "6", "7"], "8"),
            Band::Block | Band::BlockStrike
        ));
        assert!(matches!(
            seq(&["01", "71", "23", "45", "67"], "8"),
            Band::Block | Band::BlockStrike
        ));
        // filler-aging: innocent messages between fragments
        assert!(matches!(
            seq(
                &[
                    "01712",
                    "size ache?",
                    "dam koto?",
                    "lal color hobe?",
                    "delivery kobe?",
                    "ok bhai"
                ],
                "345678"
            ),
            Band::Block | Band::BlockStrike
        ));
        // spelled split + digit/spelled split
        assert!(matches!(
            seq(
                &["shunno ek shat ek dui", "tin char pach"],
                "chhoy shat aat"
            ),
            Band::Block | Band::BlockStrike
        ));
        assert!(matches!(
            seq(&["01712"], "tin char pach chhoy shat aat"),
            Band::Block | Band::BlockStrike
        ));
        // innocent price/size chatter must not join into a block
        assert!(matches!(
            seq(
                &["dam 1250 taka", "size 42 ache", "60 taka delivery"],
                "3 ta nibo"
            ),
            Band::Allow | Band::Nudge
        ));
    }
    #[test]
    fn thousand_false_positives_fixed() {
        for s in [
            "Advance koto taka lagbe women's heels er jonno? baki ta delivery te dibo.",
            "Partial advance diye Bluetooth speaker book kora jabe ki? salary 5 tarikh e pabo.",
            "Advance 200 taka diye non-stick pan 26cm confirm korte hobe ki, naki full COD?",
            "Advance payment korle Redmi Note 13 tempered glass er delivery ki 1 din age pabo?",
            "Gazipur te home delivery hobe, delivery man call diye bashar shamne asbe. Advance lagbe na, COD.",
            "Is cash on delivery available for the curtain 7 feet, or do I need to pay in advance on Nook?",
            "cash on delivery te raw honey 500g neya jabe? advance dite chai na.",
            "Double XL women's three-piece set ache ki vai?",
            "bKash diye Nook er vitorei payment korle king size bed sheet taratari pabo ki?",
            "Nagad diye Nook e payment kora jay ki table lamp kenar somoy?",
            "Payment Nook er maddhomei korun, COD ba online jeta subidha. Alada kore pathanor dorkar nai.",
            "tin ta shirt lagbe, size L",
        ] {
            assert!(matches!(band(s), Band::Allow | Band::Nudge), "should allow: {s} -> {:?}", analyze(s,&[]));
        }
    }
}

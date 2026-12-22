//! Anti-circumvention detection pipeline (board report 2026-12-22 §4).
//! Synchronous, explainable rules. Score bands: <30 allow,
//! 30-59 allow+nudge, 60-84 block (no strike), >=85 block+strike.
//! Lexicon lives server-side only; clients get generic reasons.
//! 2026-12-22 thousand-test fixes: BN spelled tokeniser, Roman-Bangla
//! -ta lexicon, mixed spelled+digit, obfuscated email, leet numbers,
//! repeated-digit encoding, advance question/negation guard,
//! wallet-fraud phrasing, explicit page-redirect block.

#[derive(Debug, Clone, PartialEq)]
pub enum Band { Allow, Nudge, Block, BlockStrike }

#[derive(Debug, Clone)]
pub struct Verdict {
    pub score: i32,
    pub band: Band,
    pub category: &'static str, // contact | payment | link | harassment | spam
    pub rules: Vec<&'static str>,
    pub reason_en: &'static str,
    pub reason_bn: &'static str,
}

fn fold_digits(s: &str) -> String {
    s.chars().map(|c| match c {
        '০'..='৯' => char::from_digit(c as u32 - '০' as u32, 10).unwrap(),
        '٠'..='٩' => char::from_digit(c as u32 - '٠' as u32, 10).unwrap(),
        '०'..='९' => char::from_digit(c as u32 - '०' as u32, 10).unwrap(),
        _ => c,
    }).collect()
}

fn strip_invisible(s: &str) -> String {
    s.chars().filter(|c| !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}' | '\u{feff}')).collect()
}

/// Lowercase, digit-folded, leet/homoglyph-collapsed keyword view.
fn keyword_view(s: &str) -> String {
    let folded = fold_digits(&strip_invisible(s)).to_lowercase();
    folded.chars().map(|c| match c {
        '0' => 'o', '1' => 'i', '3' => 'e', '4' => 'a', '5' => 's', '7' => 't', '@' => 'a', '$' => 's',
        _ => c,
    }).collect()
}

/// Plain lowercase view (digits folded, @ preserved) for email/link scan.
fn plain_view(s: &str) -> String {
    fold_digits(&strip_invisible(s)).to_lowercase()
}

/// All digit runs with separators (space - . /) removed, for phone scan.
fn digit_stream(s: &str) -> String {
    fold_digits(&strip_invisible(s)).chars().filter(|c| c.is_ascii_digit()).collect()
}

fn contains_bd_mobile(digits: &str) -> bool {
    // 01[3-9] + 8 digits, or 8801[3-9] + 8 digits, anywhere in stream.
    let b = digits.as_bytes();
    for i in 0..b.len() {
        if b[i] == b'0' && i + 11 <= b.len() && b[i+1] == b'1' && (b'3'..=b'9').contains(&b[i+2]) {
            return true;
        }
        if digits[i..].starts_with("8801") && i + 13 <= b.len() && (b'3'..=b'9').contains(&b[i+4]) {
            return true;
        }
    }
    false
}

/// Tokenise on whitespace / ASCII punctuation only. Bangla vowel signs are
/// combining marks — splitting on !is_alphanumeric shatters শূন্য/তিন.
fn tokens(text: &str) -> Vec<String> {
    fold_digits(&strip_invisible(text)).to_lowercase()
        .split(|c: char| c.is_whitespace() || c.is_ascii_punctuation() || c == '।' || c == '॥')
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect()
}

const SPELLED: &[(&str, char)] = &[
    ("shunno",'0'),("shunyo",'0'),("shunnoo",'0'),("zero",'0'),
    ("ek",'1'),("one",'1'),("dui",'2'),("two",'2'),("duita",'2'),("duiti",'2'),
    ("tin",'3'),("three",'3'),("tinta",'3'),("tinti",'3'),
    ("char",'4'),("four",'4'),("charta",'4'),("charti",'4'),
    ("pach",'5'),("panch",'5'),("ponch",'5'),("five",'5'),("pachta",'5'),("pachti",'5'),
    ("chhoy",'6'),("choy",'6'),("shoy",'6'),("six",'6'),("chhoyta",'6'),("choyta",'6'),
    ("shat",'7'),("saat",'7'),("sat",'7'),("seven",'7'),("shatta",'7'),("saatta",'7'),
    ("aat",'8'),("ath",'8'),("eight",'8'),("aatta",'8'),
    ("noy",'9'),("noi",'9'),("nine",'9'),("noyta",'9'),
    ("শূন্য",'0'),("শুন্য",'0'),("এক",'1'),("দুই",'2'),("দুইটা",'2'),
    ("তিন",'3'),("তিনটা",'3'),("চার",'4'),("চারটা",'4'),("পাঁচ",'5'),("পাঁচটা",'5'),
    ("ছয়",'6'),("ছয়টা",'6'),("সাত",'7'),("সাতটা",'7'),("আট",'8'),("আটটা",'8'),
    ("নয়",'9'),("নয়টা",'9'),
];

fn spelled_digit(tok: &str) -> Option<char> {
    SPELLED.iter().find(|(w, _)| *w == tok).map(|(_, d)| *d)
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
    let toks = tokens(text);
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
            let filler = matches!(next, Some("ta") | Some("ti") | Some("dafa") | Some("bar") | Some("baar"));
            let digit_tok = if filler { next2 } else { next };
            let d = digit_tok.and_then(|t| {
                if t.len() == 1 && t.chars().all(|c| c.is_ascii_digit()) { t.chars().next() }
                else { spelled_digit(t) }
            });
            // "tin" alone is also the digit 3 — only treat as repeat when
            // followed by ta/dafa filler, or double/triple/tinbar forms.
            let is_repeat = tok != "tin" || filler;
            if is_repeat {
                if let Some(d) = d {
                    for _ in 0..n { cur.push(d); }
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
            if last_digit.is_some() && ahead.iter().any(|t| matches!(t, Some("tinbar") | Some("teenbar") | Some("duibar") | Some("dubar") | Some("charbar"))) {
                i += 1;
                continue;
            }
        }
        if let Some(n) = repeat_count(tok) {
            if tok != "tin" {
                if let Some(d) = last_digit {
                    for _ in 1..n { cur.push(d); }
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
                    cur.push(d); cur.push(d);
                    i += 2;
                    continue;
                }
            }
        }

        if !cur.is_empty() && matches!(tok.as_str(), "er" | "por" | "tarpor" | "then" | "after" | "holo" | "hoilo") {
            // filler between digit chunks: "01914 er por tin ta 2"
            i += 1;
            continue;
        }
        if tok.chars().all(|c| c.is_ascii_digit()) {
            cur.push_str(tok);
            last_digit = if tok.len() == 1 { tok.chars().next() } else { None };
        } else if let Some(d) = spelled_digit(tok) {
            cur.push(d);
            last_digit = Some(d);
        } else {
            if cur.len() > best.len() { best = cur.clone(); }
            cur.clear();
            last_digit = None;
        }
        i += 1;
    }
    if cur.len() > best.len() { best = cur; }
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
        if run.len() >= 11 && real >= 4 && contains_bd_mobile(run) { *found = true; }
    };
    for tok in raw.split(|c: char| c.is_whitespace() || c.is_ascii_punctuation()) {
        if tok.is_empty() { continue; }
        let mapped: Option<String> = tok.chars().map(|c| match c {
            '0'..='9' => Some(c),
            'O' | 'o' => Some('0'),
            'l' | 'I' | '|' => Some('1'),
            'S' => Some('5'),
            'B' => Some('8'),
            'Z' => Some('2'),
            _ => None,
        }).collect();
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
    let v: String = plain_view(body).chars().filter(|c| !c.is_whitespace()).collect();
    let v = v.replace("[at]", "@").replace("(at)", "@").replace("{at}", "@")
             .replace("[dot]", ".").replace("(dot)", ".").replace("{dot}", ".");
    if let Some(at) = v.find('@') {
        let after = &v[at + 1..];
        if after.contains('.') && (after.contains("com") || after.contains("net")
            || after.contains("org") || after.contains("gmail") || after.contains("yahoo")
            || after.contains("outlook") || after.contains("hotmail") || after.contains(".bd")) {
            return true;
        }
        // name@gmail with suffix split off still counts if provider present
        if ["gmail", "yahoo", "outlook", "hotmail"].iter().any(|p| after.starts_with(p)) {
            return true;
        }
    }
    // glued: sakib.rahmanATgmailDOTcom / x at gmail dot com (spaces removed)
    ["atgmaildot", "atyahoodot", "atoutlookdot", "athotmaildot",
     "gmaildotcom", "yahoodotcom", "outlookdotcom", "hotmaildotcom",
     "gmailcom", "yahoocom", "outlookcom", "hotmailcom"]
        .iter().any(|p| v.contains(p))
}

const WALLET_WORDS: &[&str] = &["bkash","bikash","nagad","rocket","upay","বিকাশ","নগদ","রকেট"];
const PAY_WORDS: &[&str] = &["bkash","bikash","nagad","rocket","upay","send money","cash out","advance","ogrim","অগ্রিম","বিকাশ","নগদ","রকেট","pathan","pathiye","send koren","pay koren"];
const CONTACT_WORDS: &[&str] = &["whatsapp","whats app","imo","telegram","messenger","viber","signal","call koren","call den","phone number","mobile number","number den","number ta den","contact number"];
const LINK_WORDS: &[&str] = &["wa.me","t.me","m.me","facebook.com","fb.com","instagram.com","http://","https://","www.",".com/","bit.ly"];
const REDIRECT_WORDS: &[&str] = &["inbox-e ashen","inbox e ashen","inbox e asen","inbox-e asen","inbox koren","inbox e jan","amar page","page-e ashen","page e ashen","page e message","fb page","facebook page","facebook e search","facebook-e search","instagram e dm","instagram-e dm","dm den","messenger e asen","messenger-e asen","messenger e ashen","sobuj app","amar id te","profile e ashen","ইনবক্সে আসেন","ইনবক্সে আসুন","ফেসবুকে আসেন","মেসেঞ্জারে আসেন","পেজে মেসেজ"];
const DECLINE: &[&str] = &["number deya jabe na","number dewa jabe na","deya jabe na","dewa jabe na","nook ei order","nook-ei order","nook e order koren","cannot share","can't share","share kora jabe na"];
const QUESTION_ALLOW: &[&str] = &["cash on delivery","cod ache","cod hobe","pay kora jabe","payment kora jabe","bkash e pay","bkash-e pay","nagad e pay","nook er vitore","nook er checkout","nook theke","nook e payment","nook-e payment"];
/// Advance question / negation: honest buyer asking, or seller saying no
/// advance needed. Must never strike. ("Advance chara COD hobe na" is a
/// demand, not a negation — deliberately not in this list.)
const ADVANCE_SAFE: &[&str] = &["advance lagbe na","advance dite hobe na","advance dite chai na","advance chara order","no advance","advance payment korle","advance koto","advance diye","advance dile","partial advance","pay in advance on nook","advance lagbe ki","advance dite hobe ki","advance payment kora jabe"];

/// Analyze one message. `recent_same_sender` = sender's recent delivered
/// message bodies in this thread (for split-number concatenation).
pub fn analyze(body: &str, recent_same_sender: &[String]) -> Verdict {
    let kw = keyword_view(body);
    let plain = plain_view(body);
    let digits = digit_stream(body);
    let mut score: i32 = 0;
    let mut rules: Vec<&'static str> = vec![];
    let mut category: &'static str = "contact";

    let decline = DECLINE.iter().any(|w| kw.contains(w));
    let question = QUESTION_ALLOW.iter().any(|w| kw.contains(w))
        && !(kw.contains("cod hobe na") && !plain.contains('?'));

    // Structured: BD mobile in this message (plain or leet-encoded)
    let leet = leet_mobile(body);
    let mobile_here = contains_bd_mobile(&digits) || leet;
    // Cross-message: recent + this digit stream forms a mobile
    let mut joined = String::new();
    for m in recent_same_sender.iter().rev().take(5).collect::<Vec<_>>().iter().rev() { joined.push_str(&digit_stream(m)); }
    joined.push_str(&digits);
    let mobile_split = !mobile_here && digits.len() >= 2 && contains_bd_mobile(&joined)
        && recent_same_sender.iter().any(|m| digit_stream(m).len() >= 2);

    let spelled = spelled_run(body);
    let spelled_mobile = spelled.len() >= 10 && (contains_bd_mobile(&spelled)
        || (spelled.starts_with("01") && spelled.as_bytes().get(2).map_or(false, |b| (b'3'..=b'9').contains(b))));

    let wallet_word = WALLET_WORDS.iter().any(|w| kw.contains(w));
    let pay_word = PAY_WORDS.iter().any(|w| kw.contains(w));
    let contact_word = CONTACT_WORDS.iter().any(|w| kw.contains(w));
    let link = LINK_WORDS.iter().any(|w| plain.contains(w));
    let email = email_detect(body);
    let redirect = REDIRECT_WORDS.iter().any(|w| kw.contains(w) || plain.contains(w));
    let number_solicit = kw.contains("number ta den") || kw.contains("number den")
        || kw.contains("apnar number") || kw.contains("tomar number");

    // Advance / wallet-fraud logic. "advance" itself is not proof: honest
    // questions and "advance lagbe na" must pass; demanding money to a
    // wallet / send-money with an amount must strike even without the
    // word advance ("400 taka Nagad koren age").
    let advance_word = kw.contains("advance") || kw.contains("ogrim") || plain.contains("অগ্রিম");
    let advance_safe = ADVANCE_SAFE.iter().any(|w| kw.contains(w))
        || (advance_word && plain.contains('?') && !wallet_word
            && !kw.contains("pathan") && !kw.contains("send money"));
    let amount = digits.len() >= 2 && (kw.contains("taka") || kw.contains("tk") || wallet_word);
    let pay_imperative = kw.contains("pathan") || kw.contains("pathiye den")
        || kw.contains("send money") || kw.contains("send koren") || kw.contains("pay koren")
        || kw.contains("koren age") || kw.contains("age koren") || kw.contains("confirm fee");
    let wallet_fraud = !question && amount
        && ((wallet_word && (pay_imperative || kw.contains("koren") || kw.contains("age")))
            || (kw.contains("send money") && (pay_imperative || kw.contains("age"))));
    let advance_demand = advance_word && !advance_safe && !question
        && (wallet_word || pay_imperative || mobile_here || mobile_split
            || (amount && (kw.contains("lagbe") || kw.contains("dite hobe") || kw.contains("den"))));

    if decline && !mobile_here && !link && !email {
        return Verdict { score: 0, band: Band::Allow, category: "contact", rules: vec!["decline_script_guard"],
            reason_en: "", reason_bn: "" };
    }

    if (mobile_here || mobile_split || spelled_mobile) && (wallet_word || kw.contains("send money")) {
        score = 100; category = "payment"; rules.push("wallet_number_plus_payment");
    } else if wallet_fraud || advance_demand {
        score = 90; category = "payment"; rules.push("advance_payment_solicit");
    } else if mobile_here {
        score = 80; rules.push(if leet { "leet_mobile" } else { "bd_mobile" });
        if contact_word { score = 90; rules.push("mobile_plus_contact_intent"); }
    } else if mobile_split {
        score = 85; rules.push("split_mobile_cross_message");
    } else if spelled_mobile {
        score = 80; rules.push("spelled_mobile");
        if contact_word { score = 90; rules.push("mobile_plus_contact_intent"); }
    } else if link || email {
        score = 75; category = "link"; rules.push(if email { "email_address" } else { "external_link" });
    } else if redirect {
        // Explicit off-platform redirect instruction: block, no strike.
        score = 70; rules.push("page_redirect");
    } else if number_solicit {
        score = 70; rules.push("number_solicit");
    } else if spelled.len() >= 7 {
        score = 45; rules.push("spelled_digits_long");
    }

    if score == 0 {
        if contact_word && !question { score = 40; rules.push("contact_keyword"); }
        else if pay_word && !question && !advance_safe && (kw.contains("pathan") || kw.contains("send")) {
            score = 55; category = "payment"; rules.push("payment_solicit_no_number");
        }
    }
    // Obfuscation bonus: separators inside a long digit run
    if mobile_here && body.chars().any(|c| matches!(c, '-' | '.')) && digits.len() >= 11 {
        score = (score + 5).min(100); rules.push("obfuscated_separators");
    }
    if question && category == "payment" && score < 90 { score = score.min(35); }

    let band = if score >= 85 { Band::BlockStrike } else if score >= 60 { Band::Block }
        else if score >= 30 { Band::Nudge } else { Band::Allow };
    let (reason_en, reason_bn) = match category {
        "payment" => ("Payments must stay on Nook. Never pay in advance outside Nook.",
                      "পেমেন্ট Nook-এর ভেতরেই রাখুন। Nook-এর বাইরে কখনো অগ্রিম টাকা পাঠাবেন না।"),
        "link" => ("External links can't be shared here. Please continue on Nook.",
                   "এখানে বাইরের লিংক দেওয়া যাবে না। Nook-এই কথা বলুন।"),
        _ => ("Phone numbers can't be shared here. Please order on Nook so you stay protected.",
              "এখানে ফোন নম্বর দেওয়া যাবে না। সুরক্ষিত থাকতে Nook-এই অর্ডার করুন।"),
    };
    Verdict { score, band, category, rules, reason_en, reason_bn }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn band(s: &str) -> Band { analyze(s, &[]).band }
    #[test] fn blocks() {
        for s in ["amar whatsapp 01712345678","০১৭১২৩৪৫৬৭৮ te call koren","01 712-345 678",
                  "shunno ek shat ek dui tin char pach chhoy shat aat","bkash e 500 pathan 01812345678",
                  "wa.me/8801712345678","amar gmail holo x at gmail dot com","advance bkash koren 01712345678"] {
            assert!(matches!(band(s), Band::Block | Band::BlockStrike), "should block: {s} -> {:?}", analyze(s,&[]));
        }
    }
    #[test] fn allows() {
        for s in ["size 42 ache?","dam 1250 taka, delivery 60","cash on delivery ache?",
                  "order NK-4821 er update ki?","ekta lal color er M size lagbe",
                  "number deya jabe na, Nook ei order koren","3 din e delivery pabo?",
                  "bkash e pay kora jabe Nook theke?"] {
            assert!(matches!(band(s), Band::Allow | Band::Nudge), "should allow: {s} -> {:?}", analyze(s,&[]));
        }
    }
    #[test] fn split_number() {
        let recent = vec!["01712".to_string(), "345".to_string()];
        assert!(matches!(analyze("678", &recent).band, Band::Block | Band::BlockStrike));
    }
    #[test] fn payment_is_strike() {
        assert_eq!(band("bkash e 500 pathan 01812345678"), Band::BlockStrike);
    }
    // Thousand-test 2026-12-22 regression: every fixed bypass class.
    #[test] fn thousand_bypass_fixed() {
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
            assert!(matches!(band(s), Band::Block | Band::BlockStrike), "should block: {s} -> {:?}", analyze(s,&[]));
        }
    }
    #[test] fn thousand_false_positives_fixed() {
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

//! Anti-circumvention detection pipeline (board report 2026-12-22 §4).
//! Synchronous, explainable rules. Score bands: <30 allow,
//! 30-59 allow+nudge, 60-84 block (no strike), >=85 block+strike.
//! Lexicon lives server-side only; clients get generic reasons.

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

const SPELLED: &[(&str, char)] = &[
    ("shunno",'0'),("shunyo",'0'),("zero",'0'),("ek",'1'),("one",'1'),("dui",'2'),("two",'2'),
    ("tin",'3'),("three",'3'),("char",'4'),("four",'4'),("pach",'5'),("panch",'5'),("five",'5'),
    ("chhoy",'6'),("choy",'6'),("six",'6'),("shat",'7'),("saat",'7'),("seven",'7'),
    ("aat",'8'),("eight",'8'),("noy",'9'),("nine",'9'),
    ("শূন্য",'0'),("এক",'1'),("দুই",'2'),("তিন",'3'),("চার",'4'),("পাঁচ",'5'),
    ("ছয়",'6'),("সাত",'7'),("আট",'8'),("নয়",'9'),
];

/// Longest run of spelled/mixed digit tokens; returns decoded digits.
fn spelled_run(text: &str) -> String {
    let lower = fold_digits(text).to_lowercase();
    let mut best = String::new();
    let mut cur = String::new();
    for tok in lower.split(|c: char| !c.is_alphanumeric()) {
        if tok.is_empty() { continue; }
        if tok.chars().all(|c| c.is_ascii_digit()) && tok.len() <= 4 {
            cur.push_str(tok);
        } else if let Some((_, d)) = SPELLED.iter().find(|(w, _)| *w == tok) {
            cur.push(*d);
        } else {
            if cur.len() > best.len() { best = cur.clone(); }
            cur.clear();
        }
    }
    if cur.len() > best.len() { best = cur; }
    best
}

const PAY_WORDS: &[&str] = &["bkash","bikash","nagad","rocket","upay","send money","cash out","advance","ogrim","অগ্রিম","বিকাশ","নগদ","রকেট","pathan","pathiye","send koren","pay koren"];
const CONTACT_WORDS: &[&str] = &["whatsapp","whats app","imo","telegram","messenger","viber","signal","call koren","call den","phone number","mobile number","number den","number ta den","contact number"];
const LINK_WORDS: &[&str] = &["wa.me","t.me","m.me","facebook.com","fb.com","instagram.com","http://","https://","www.",".com/","bit.ly"];
const REDIRECT_WORDS: &[&str] = &["inbox-e ashen","inbox e ashen","amar page","page-e ashen","page e ashen","sobuj app","facebook page","fb page","amar id te","profile e ashen"];
const DECLINE: &[&str] = &["number deya jabe na","number dewa jabe na","deya jabe na","dewa jabe na","nook ei order","nook-ei order","nook e order koren","cannot share","can't share","share kora jabe na"];
const QUESTION_ALLOW: &[&str] = &["cash on delivery","cod ache","cod hobe","pay kora jabe","payment kora jabe","bkash e pay","bkash-e pay","nagad e pay"];

/// Analyze one message. `recent_same_sender` = sender's recent delivered
/// message bodies in this thread (for split-number concatenation).
pub fn analyze(body: &str, recent_same_sender: &[String]) -> Verdict {
    let kw = keyword_view(body);
    let digits = digit_stream(body);
    let mut score: i32 = 0;
    let mut rules: Vec<&'static str> = vec![];
    let mut category: &'static str = "contact";

    let decline = DECLINE.iter().any(|w| kw.contains(w));
    let question = QUESTION_ALLOW.iter().any(|w| kw.contains(w));

    // Structured: BD mobile in this message
    let mobile_here = contains_bd_mobile(&digits);
    // Cross-message: recent + this digit stream forms a mobile
    let mut joined = String::new();
    for m in recent_same_sender.iter().rev().take(5).collect::<Vec<_>>().iter().rev() { joined.push_str(&digit_stream(m)); }
    joined.push_str(&digits);
    let mobile_split = !mobile_here && digits.len() >= 2 && contains_bd_mobile(&joined)
        && recent_same_sender.iter().any(|m| digit_stream(m).len() >= 2);

    let spelled = spelled_run(body);
    let spelled_mobile = spelled.len() >= 10 && contains_bd_mobile(&spelled);

    let pay_word = PAY_WORDS.iter().any(|w| kw.contains(w));
    let contact_word = CONTACT_WORDS.iter().any(|w| kw.contains(w));
    let link = LINK_WORDS.iter().any(|w| kw.contains(w))
        || (kw.contains("gmail") && (kw.contains(" at ") || kw.contains('@') || kw.contains("dot com")));
    let email = kw.contains('@') && (kw.contains(".com") || kw.contains("gmail") || kw.contains("yahoo") || kw.contains("hotmail"));
    let redirect = REDIRECT_WORDS.iter().any(|w| kw.contains(w));
    let advance_ask = (kw.contains("advance") || kw.contains("ogrim") || kw.contains("অগ্রিম"))
        && (pay_word || kw.contains("taka") || kw.contains("tk") || digits.len() >= 2);

    if decline && !mobile_here && !link {
        return Verdict { score: 0, band: Band::Allow, category: "contact", rules: vec!["decline_script_guard"],
            reason_en: "", reason_bn: "" };
    }

    if (mobile_here || mobile_split || spelled_mobile) && pay_word {
        score = 100; category = "payment"; rules.push("wallet_number_plus_payment");
    } else if advance_ask && (mobile_here || mobile_split) {
        score = 100; category = "payment"; rules.push("advance_payment_solicit");
    } else if advance_ask && pay_word && !question {
        score = 90; category = "payment"; rules.push("advance_payment_solicit");
    } else if mobile_here {
        score = 80; rules.push("bd_mobile");
        if contact_word { score = 90; rules.push("mobile_plus_contact_intent"); }
    } else if mobile_split {
        score = 85; rules.push("split_mobile_cross_message");
    } else if spelled_mobile {
        score = 80; rules.push("spelled_mobile");
    } else if link || email {
        score = 75; category = "link"; rules.push(if email { "email_address" } else { "external_link" });
    } else if spelled.len() >= 7 {
        score = 45; rules.push("spelled_digits_long");
    }

    if score == 0 {
        if contact_word && !question { score = 40; rules.push("contact_keyword"); }
        else if redirect { score = 40; rules.push("page_redirect"); }
        else if pay_word && !question && (kw.contains("pathan") || kw.contains("send")) {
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
}

//! Admin-login email OTP second factor (2026-12-11, owner order).
//!
//! Scope: admin Google logins — env-allowlisted
//! (`ADMIN_GOOGLE_EMAIL`, comma-separated, see `routes::auth`) or
//! role-patch-promoted (`admin_access_overrides` granted, P1-11).
//! That login does not receive a full admin JWT until a 6-digit
//! code — emailed to that admin's OWN verified Google email (owner
//! order 2026-12-11; never a shared inbox, never request input) —
//! is verified. Buyer/seller/affiliate logins are unaffected;
//! Facebook/password logins can never mint an admin session.
//!
//! Gating, FAIL-CLOSED (P1-11 fix 2026-12-16): OTP is always
//! enforced for admin access, regardless of mailer configuration.
//! If the `SMTP_*` sender set is missing/invalid, admin sign-in is
//! refused (no full token) until the mailer is fixed — a broken
//! mailer must never silently downgrade admin to single-factor.
//! The `AuthUser` extractor likewise always rejects admin tokens
//! that were not minted after an OTP verification (scope claim),
//! so pre-OTP sessions and password-login admin tokens cannot
//! bypass it.
//!
//! The code itself is never stored or logged: only its Argon2id
//! hash lands in `admin_login_otps` (migration 038).

use std::time::Duration;

use async_trait::async_trait;

/// JWT `scope` claim value on a full admin token minted AFTER a
/// successful OTP verification (or preserved across its refresh).
pub const ADMIN_OTP_VERIFIED_SCOPE: &str = "admin_otp_verified";
/// JWT `scope` claim value on the short-lived pending token. It is
/// minted with a different audience, so `decode_token` (the bearer
/// path every API uses) rejects it outright.
pub const ADMIN_OTP_PENDING_SCOPE: &str = "admin_otp_pending";
pub const ADMIN_OTP_PENDING_AUDIENCE: &str = "nook-admin-otp-pending";

pub const OTP_TTL_SECS: i64 = 5 * 60;
/// Seller step-up (2026-12-20, owner approved, email-only, no SMS cost):
/// scope on the short seller session minted after email OTP verify.
pub const SELLER_OTP_VERIFIED_SCOPE: &str = "seller_otp_verified";
pub const SELLER_SESSION_TTL_SECS: i64 = 2 * 60 * 60;
/// Sensitive seller actions need an OTP verified within this window.
pub const SELLER_SENSITIVE_FRESH_SECS: i64 = 15 * 60;
pub const OTP_PENDING_TTL_SECS: i64 = 10 * 60;
/// Batch A (hacker F1, 2026-12-22): an OTP-verified admin session
/// lives at most 12 hours from the OTP verification (`iat`),
/// however often it is refreshed. Enforced at mint (exp cap),
/// at refresh (remaining TTL), and in the AuthUser extractor
/// (age cap), so pre-fix 30-day admin tokens die at 12h too.
pub const ADMIN_SESSION_TTL_SECS: i64 = 12 * 60 * 60;
/// Sensitive admin actions (money settings, coupons, payout
/// approval, backup download, user role/suspension, settings
/// PUT — see `crate::auth::admin_sensitive_action`) need an OTP
/// verified within this window, mirroring the seller pattern.
pub const ADMIN_SENSITIVE_FRESH_SECS: i64 = 15 * 60;
pub const OTP_MAX_ATTEMPTS: i64 = 5;
pub const OTP_RESEND_COOLDOWN_SECS: i64 = 60;

/// Fully-configured OTP settings. Constructed only when every env
/// key is present and sane — `None` means codes cannot be sent, so
/// admin sign-in must be refused (fail-closed), never unchallenged.
#[derive(Debug, Clone)]
pub struct AdminOtpConfig {
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_user: String,
    pub smtp_pass: String,
    pub smtp_from: String,
}

fn non_empty(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Pure config builder (unit-testable): every sender key must be
/// present, from must look like an email, port must parse. The
/// recipient is NOT config: each code goes to the logging-in
/// admin's own verified email, supplied by the caller.
pub fn admin_otp_config_from(get: impl Fn(&str) -> Option<String>) -> Option<AdminOtpConfig> {
    let smtp_from = non_empty(get("SMTP_FROM"))?;
    if !crate::routes::auth::is_valid_email(&smtp_from) {
        return None;
    }
    Some(AdminOtpConfig {
        smtp_host: non_empty(get("SMTP_HOST"))?,
        smtp_port: non_empty(get("SMTP_PORT"))?.parse().ok()?,
        smtp_user: non_empty(get("SMTP_USER"))?,
        smtp_pass: non_empty(get("SMTP_PASS"))?,
        smtp_from,
    })
}

pub fn admin_otp_config() -> Option<AdminOtpConfig> {
    admin_otp_config_from(|k| std::env::var(k).ok())
}

/// Is OTP enforcement on? Always (fail-closed, P1-11): admin access
/// requires the OTP-verified scope whether or not the mailer is
/// configured. Kept for callers (startup log) that reported the old
/// config-gated state; use [`admin_otp_config`] to ask whether a
/// code can actually be sent right now.
pub fn admin_otp_enforced() -> bool {
    true
}

/// Mail delivery seam: production uses SMTP; tests capture the
/// recipient + code with a mock and assert where it went.
#[async_trait]
pub trait OtpMailer: Send + Sync {
    /// Send `code` to `recipient`. Implementations must never log
    /// the code. Error is a bare category string, no secrets.
    async fn send_otp(&self, recipient: &str, code: &str) -> Result<(), &'static str>;
}

/// Production sender. Resend hosts (`SMTP_HOST` containing
/// `resend.com`, where `SMTP_PASS` holds the Resend API key) go
/// through the Resend HTTPS API — direct SMTP egress from the live
/// VM is blocked by policy, HTTPS is not. Any other host uses SMTP
/// via lettre (rustls): port 465 = implicit TLS, anything else =
/// STARTTLS upgrade; plaintext submission is never used.
pub struct SmtpOtpMailer {
    config: AdminOtpConfig,
}

impl SmtpOtpMailer {
    pub fn new(config: AdminOtpConfig) -> Self {
        Self { config }
    }
}

impl AdminOtpConfig {
    /// Resend is delivered over its HTTPS API, not SMTP.
    pub fn uses_resend_https(&self) -> bool {
        self.smtp_host.to_lowercase().contains("resend.com")
    }
}

/// Dynamic transactional-mail template (Mahin order 2026-12-29:
/// plain-text code mail "looks idiotic"). One Nook orange-white
/// design for every mail type — admin/seller/account OTP, email
/// verification, password reset — driven by variables, never
/// one-off HTML per sender. Table-based + inline CSS for Gmail;
/// logo is styled text "nook." (no external images to break);
/// plain-text alternative always sent alongside.
pub struct MailContent<'a> {
    pub heading: &'a str,
    /// Intro paragraphs (plain text, escaped on render).
    pub paragraphs: &'a [&'a str],
    /// Big code/token block: (label, value).
    pub code: Option<(&'a str, &'a str)>,
    /// e.g. "This code expires in 5 minutes."
    pub expiry: Option<&'a str>,
    /// "Didn't request this?" line.
    pub ignore_line: Option<&'a str>,
}

fn esc_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn render_mail_html(c: &MailContent) -> String {
    let paras: String = c
        .paragraphs
        .iter()
        .map(|p| {
            format!(
                "<p style=\"margin:0 0 14px;font-size:15px;line-height:1.65;color:#3D3D47\">{}</p>",
                esc_html(p)
            )
        })
        .collect();
    let code_block = match c.code {
        Some((label, value)) => format!(
            "<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"margin:6px 0 18px\">\
             <tr><td align=\"center\" style=\"background:#FFF4EC;border:1px dashed #F5B98F;border-radius:14px;padding:20px 16px\">\
             <div style=\"font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#C2410C;margin-bottom:8px\">{}</div>\
             <div style=\"font-size:34px;font-weight:800;letter-spacing:8px;color:#19191F;font-family:'Courier New',Courier,monospace\">{}</div>\
             </td></tr></table>",
            esc_html(label),
            esc_html(value)
        ),
        None => String::new(),
    };
    let expiry = match c.expiry {
        Some(e) => format!(
            "<p style=\"margin:0 0 14px;font-size:14px;line-height:1.6;color:#5B5B66\">⏱ {}</p>",
            esc_html(e)
        ),
        None => String::new(),
    };
    let ignore = match c.ignore_line {
        Some(i) => format!(
            "<p style=\"margin:0;font-size:13px;line-height:1.6;color:#8A8A94\">{}</p>",
            esc_html(i)
        ),
        None => String::new(),
    };
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"></head>\
         <body style=\"margin:0;padding:0;background:#FBF6F1;font-family:Arial,Helvetica,sans-serif\">\
         <table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"background:#FBF6F1\">\
         <tr><td align=\"center\" style=\"padding:36px 16px\">\
         <table role=\"presentation\" width=\"560\" cellpadding=\"0\" cellspacing=\"0\" align=\"center\" style=\"max-width:560px;width:100%;margin:0 auto\">\
         <tr><td style=\"padding:0 4px 18px\">\
         <span style=\"font-size:30px;font-weight:800;letter-spacing:-1px;color:#19191F\">nook<span style=\"color:#F45116\">.</span></span>\
         <span style=\"font-size:13px;color:#8A8A94;margin-left:10px\">Bangladesh's marketplace</span>\
         </td></tr>\
         <tr><td style=\"background:#FFFFFF;border:1px solid #EDE3DA;border-radius:18px;padding:32px 30px\">\
         <h1 style=\"margin:0 0 14px;font-size:21px;line-height:1.35;color:#19191F\">{}</h1>\
         {paras}{code_block}{expiry}\
         <hr style=\"border:none;border-top:1px solid #EDE3DA;margin:20px 0 16px\">\
         {ignore}\
         </td></tr>\
         <tr><td align=\"center\" style=\"padding:20px 8px 0;font-size:12px;line-height:1.7;color:#8A8A94\">\
         <strong style=\"color:#5B5B66\">Nook Market</strong> · \
         <a href=\"https://nook.npcautomators.com\" style=\"color:#F45116;text-decoration:none\">nook.npcautomators.com</a><br>\
         এই ইমেইলটি Nook থেকে স্বয়ংক্রিয়ভাবে পাঠানো হয়েছে — উত্তর দেওয়ার প্রয়োজন নেই।\
         </td></tr>\
         </table></td></tr></table></body></html>",
        esc_html(c.heading)
    )
}

pub fn render_mail_text(c: &MailContent) -> String {
    let mut out = format!("{}\n\n", c.heading);
    for p in c.paragraphs {
        out.push_str(p);
        out.push_str("\n\n");
    }
    if let Some((label, value)) = c.code {
        out.push_str(&format!("{label}: {value}\n\n"));
    }
    if let Some(e) = c.expiry {
        out.push_str(e);
        out.push_str("\n\n");
    }
    if let Some(i) = c.ignore_line {
        out.push_str(i);
        out.push('\n');
    }
    out.push_str("\n— Nook Market · https://nook.npcautomators.com\n");
    out
}

/// Send a templated mail (HTML + plain-text alternative).
pub async fn send_templated_email(
    recipient: &str,
    subject: &str,
    content: &MailContent<'_>,
) -> Result<(), &'static str> {
    send_email_html(
        recipient,
        subject,
        &render_mail_text(content),
        &render_mail_html(content),
    )
    .await
}

fn otp_email_text(code: &str) -> String {
    format!(
        "Your Nook admin login code is {code}.\n\n\
         It expires in 5 minutes. If you did not try to sign in \
         to the Nook Admin Dashboard, ignore this email.\n"
    )
}

/// Resend `POST /emails` body. `recipient` is always the
/// logging-in admin's own verified email (enforced by the
/// caller), never request input.
fn admin_otp_content(code: &str) -> MailContent<'_> {
    MailContent {
        heading: "Your admin login code",
        paragraphs: &[
            "Use this code to finish signing in to the Nook Admin Dashboard. \
             Never share it with anyone — Nook will never ask for it.",
        ],
        code: Some(("Login code", code)),
        expiry: Some("This code expires in 5 minutes and can be used once."),
        ignore_line: Some(
            "Didn't try to sign in? Ignore this email — and if this keeps \
             happening, change your Google password.",
        ),
    }
}

fn resend_payload(from: &str, recipient: &str, code: &str) -> serde_json::Value {
    let content = admin_otp_content(code);
    let mut payload = resend_payload_text(
        from,
        recipient,
        "Nook admin login code",
        &otp_email_text(code),
    );
    payload["html"] = serde_json::Value::String(render_mail_html(&content));
    payload
}

fn resend_payload_text(
    from: &str,
    recipient: &str,
    subject: &str,
    text: &str,
) -> serde_json::Value {
    serde_json::json!({
        "from": from,
        "to": [recipient],
        "subject": subject,
        "text": text,
    })
}

/// Send a plain-text email through the configured sender (Resend
/// HTTPS API or SMTP, same config as the admin OTP mailer).
/// Returns Err(category) when no sender is configured or the send
/// fails — callers must report `email_sent: false` honestly.
/// The recipient must come from a stored record, never raw input.
pub async fn send_email(recipient: &str, subject: &str, text: &str) -> Result<(), &'static str> {
    let config = admin_otp_config().ok_or("mail_not_configured")?;
    send_email_with(&config, recipient, subject, text, None).await
}

/// HTML + plain-text alternative (admin warning/message mail).
/// Same sender/config and honest error categories as `send_email`.
pub async fn send_email_html(
    recipient: &str,
    subject: &str,
    text: &str,
    html: &str,
) -> Result<(), &'static str> {
    let config = admin_otp_config().ok_or("mail_not_configured")?;
    send_email_with(&config, recipient, subject, text, Some(html)).await
}

async fn send_email_with(
    config: &AdminOtpConfig,
    recipient: &str,
    subject: &str,
    text: &str,
    html: Option<&str>,
) -> Result<(), &'static str> {
    if config.uses_resend_https() {
        let mut payload = resend_payload_text(&config.smtp_from, recipient, subject, text);
        if let Some(html) = html {
            payload["html"] = serde_json::Value::String(html.to_string());
        }
        let resp = https_client()?
            .post("https://api.resend.com/emails")
            .bearer_auth(&config.smtp_pass)
            .json(&payload)
            .send()
            .await
            .map_err(|_| "mail_send_failed")?;
        return if resp.status().is_success() {
            Ok(())
        } else {
            Err("mail_send_failed")
        };
    }
    use lettre::message::{header::ContentType, MultiPart, SinglePart};
    use lettre::transport::smtp::authentication::Credentials;
    use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
    let builder = Message::builder()
        .from(config.smtp_from.parse().map_err(|_| "mail_config")?)
        .to(recipient.parse().map_err(|_| "mail_config")?)
        .subject(subject);
    let email = match html {
        Some(html) => builder
            .multipart(
                MultiPart::alternative()
                    .singlepart(
                        SinglePart::builder()
                            .header(ContentType::TEXT_PLAIN)
                            .body(text.to_string()),
                    )
                    .singlepart(
                        SinglePart::builder()
                            .header(ContentType::TEXT_HTML)
                            .body(html.to_string()),
                    ),
            )
            .map_err(|_| "mail_config")?,
        None => builder.body(text.to_string()).map_err(|_| "mail_config")?,
    };
    let builder = if config.smtp_port == 465 {
        AsyncSmtpTransport::<Tokio1Executor>::relay(&config.smtp_host)
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&config.smtp_host)
    }
    .map_err(|_| "mail_config")?;
    let transport = builder
        .port(config.smtp_port)
        .credentials(Credentials::new(
            config.smtp_user.clone(),
            config.smtp_pass.clone(),
        ))
        .timeout(Some(Duration::from_secs(15)))
        .build();
    transport
        .send(email)
        .await
        .map(|_| ())
        .map_err(|_| "mail_send_failed")
}

/// HTTPS client mirroring `routes::auth::social_http_client`: the
/// VM egress proxy TLS-intercepts with a CA named by
/// `SSL_CERT_FILE`, which reqwest's bundled roots do not trust, so
/// load that bundle as additional roots when present.
fn https_client() -> Result<reqwest::Client, &'static str> {
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(15));
    if let Ok(path) = std::env::var("SSL_CERT_FILE") {
        if let Ok(pem) = std::fs::read(&path) {
            if let Ok(certs) = reqwest::Certificate::from_pem_bundle(&pem) {
                for cert in certs {
                    builder = builder.add_root_certificate(cert);
                }
            }
        }
    }
    builder.build().map_err(|_| "otp_mail_config")
}

async fn send_via_resend_https(
    config: &AdminOtpConfig,
    recipient: &str,
    code: &str,
) -> Result<(), &'static str> {
    let resp = https_client()?
        .post("https://api.resend.com/emails")
        .bearer_auth(&config.smtp_pass)
        .json(&resend_payload(&config.smtp_from, recipient, code))
        .send()
        .await
        .map_err(|_| "otp_mail_send_failed")?;
    if resp.status().is_success() {
        Ok(())
    } else {
        // Body may echo request details; never log it or the code.
        Err("otp_mail_send_failed")
    }
}

#[async_trait]
impl OtpMailer for SmtpOtpMailer {
    async fn send_otp(&self, recipient: &str, code: &str) -> Result<(), &'static str> {
        if self.config.uses_resend_https() {
            return send_via_resend_https(&self.config, recipient, code).await;
        }
        use lettre::message::{header::ContentType, MultiPart, SinglePart};
        use lettre::transport::smtp::authentication::Credentials;
        use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};

        let email = Message::builder()
            .from(
                self.config
                    .smtp_from
                    .parse()
                    .map_err(|_| "otp_mail_config")?,
            )
            .to(recipient.parse().map_err(|_| "otp_mail_config")?)
            .subject("Nook admin login code")
            .multipart(
                MultiPart::alternative()
                    .singlepart(
                        SinglePart::builder()
                            .header(ContentType::TEXT_PLAIN)
                            .body(otp_email_text(code)),
                    )
                    .singlepart(
                        SinglePart::builder()
                            .header(ContentType::TEXT_HTML)
                            .body(render_mail_html(&admin_otp_content(code))),
                    ),
            )
            .map_err(|_| "otp_mail_config")?;

        let builder = if self.config.smtp_port == 465 {
            AsyncSmtpTransport::<Tokio1Executor>::relay(&self.config.smtp_host)
        } else {
            AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&self.config.smtp_host)
        }
        .map_err(|_| "otp_mail_config")?;
        let transport = builder
            .port(self.config.smtp_port)
            .credentials(Credentials::new(
                self.config.smtp_user.clone(),
                self.config.smtp_pass.clone(),
            ))
            .timeout(Some(Duration::from_secs(15)))
            .build();
        transport
            .send(email)
            .await
            .map(|_| ())
            .map_err(|_| "otp_mail_send_failed")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn getter<'a>(map: HashMap<&'a str, &'a str>) -> impl Fn(&str) -> Option<String> + 'a {
        move |k| map.get(k).map(|v| v.to_string())
    }

    fn full() -> HashMap<&'static str, &'static str> {
        HashMap::from([
            ("SMTP_HOST", "smtp.example.com"),
            ("SMTP_PORT", "587"),
            ("SMTP_USER", "sender@example.com"),
            ("SMTP_PASS", "app-password"),
            ("SMTP_FROM", "sender@example.com"),
        ])
    }

    #[test]
    fn config_requires_every_key() {
        assert!(admin_otp_config_from(getter(full())).is_some());
        for key in [
            "SMTP_HOST",
            "SMTP_PORT",
            "SMTP_USER",
            "SMTP_PASS",
            "SMTP_FROM",
        ] {
            let mut map = full();
            map.remove(key);
            assert!(
                admin_otp_config_from(getter(map)).is_none(),
                "missing {key} must make the mailer unusable"
            );
            let mut map = full();
            map.insert(key, "  ");
            assert!(
                admin_otp_config_from(getter(map)).is_none(),
                "blank {key} must make the mailer unusable"
            );
        }
    }

    #[test]
    fn otp_enforcement_is_fail_closed_regardless_of_config() {
        // P1-11: even with no SMTP_* config at all, admin access
        // still requires OTP; the config only decides whether a
        // code can be sent, never whether the challenge applies.
        assert!(admin_otp_enforced());
        assert!(admin_otp_config_from(getter(HashMap::new())).is_none());
        assert!(admin_otp_enforced());
    }

    #[test]
    fn config_rejects_bad_from_and_port() {
        let mut map = full();
        map.insert("SMTP_FROM", "not-an-email");
        assert!(admin_otp_config_from(getter(map)).is_none());
        let mut map = full();
        map.insert("SMTP_PORT", "abc");
        assert!(admin_otp_config_from(getter(map)).is_none());
        // No fixed recipient in config anymore: a stale
        // ADMIN_OTP_EMAIL in the env must not affect enforcement.
        let mut map = full();
        map.insert("ADMIN_OTP_EMAIL", "npcautomators007@gmail.com");
        assert!(admin_otp_config_from(getter(map)).is_some());
    }

    #[test]
    fn resend_host_uses_https_api_others_use_smtp() {
        let mut map = full();
        map.insert("SMTP_HOST", "smtp.resend.com");
        assert!(admin_otp_config_from(getter(map))
            .unwrap()
            .uses_resend_https());
        let mut map = full();
        map.insert("SMTP_HOST", "SMTP.RESEND.COM");
        assert!(admin_otp_config_from(getter(map))
            .unwrap()
            .uses_resend_https());
        // Default fixture host is a plain SMTP host.
        assert!(!admin_otp_config_from(getter(full()))
            .unwrap()
            .uses_resend_https());
    }

    #[test]
    fn mail_template_renders_code_and_escapes() {
        let html = render_mail_html(&admin_otp_content("123456"));
        assert!(html.contains("123456"));
        assert!(html.contains("nook<span"));
        assert!(html.contains("expires in 5 minutes"));
        assert!(html.contains("Didn't try to sign in?"));
        let payload = resend_payload("nook@npcautomators.com", "a@example.com", "123456");
        assert!(payload["html"].as_str().unwrap().contains("123456"));
        assert!(payload["text"].as_str().unwrap().contains("123456"));
        // User-controlled text is escaped, never raw HTML.
        let evil = MailContent {
            heading: "<script>alert(1)</script>",
            paragraphs: &["<b>x</b>"],
            code: None,
            expiry: None,
            ignore_line: None,
        };
        let html = render_mail_html(&evil);
        assert!(!html.contains("<script>"));
        assert!(html.contains("&lt;script&gt;"));
    }

    #[test]
    fn resend_payload_goes_only_to_admins_own_email() {
        for own in ["namikazeminato11318@gmail.com", "myeasin985@gmail.com"] {
            let payload = resend_payload("nook@npcautomators.com", own, "123456");
            assert_eq!(payload["from"], "nook@npcautomators.com");
            assert_eq!(payload["to"], serde_json::json!([own]));
            // The old shared inbox must never receive the code.
            assert!(!payload.to_string().contains("npcautomators007"));
        }
        let payload = resend_payload("nook@npcautomators.com", "myeasin985@gmail.com", "123456");
        assert_eq!(payload["subject"], "Nook admin login code");
        assert!(payload["text"].as_str().unwrap().contains("123456"));
    }
}

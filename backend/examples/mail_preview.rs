// Render the admin OTP mail template to stdout for visual proof.
// Sample code only — never a real code.
fn main() {
    let content = nook_backend::admin_otp::MailContent {
        heading: "Your admin login code",
        paragraphs: &[
            "Use this code to finish signing in to the Nook Admin Dashboard. \
             Never share it with anyone — Nook will never ask for it.",
        ],
        code: Some(("Login code", "000000")),
        expiry: Some("This code expires in 5 minutes and can be used once."),
        ignore_line: Some(
            "Didn't try to sign in? Ignore this email — and if this keeps \
             happening, change your Google password.",
        ),
    };
    println!("{}", nook_backend::admin_otp::render_mail_html(&content));
}

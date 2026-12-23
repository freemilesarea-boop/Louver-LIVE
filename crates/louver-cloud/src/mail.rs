//! Outgoing mail: today, only the password-reset link.
//!
//! SMTP rather than an HTTP mail API, because the operator already has a Gmail
//! account and an app password costs nothing. Configured from the environment;
//! with nothing configured [`Mailer::from_env`] is `None` and the reset route
//! says so instead of pretending to have sent something.
//!
//!   LOUVER_SMTP_USER      the account, e.g. someone@gmail.com
//!   LOUVER_SMTP_PASSWORD  its app password (never logged)
//!   LOUVER_SMTP_HOST      default smtp.gmail.com (implicit TLS, port 465)
//!   LOUVER_MAIL_FROM      default LOUVER_SMTP_USER
use crate::{CloudError, Result};
use lettre::message::{header::ContentType, Mailbox};
use lettre::transport::smtp::authentication::Credentials;
use lettre::{Message, SmtpTransport, Transport};
use std::time::Duration;

pub struct Mailer {
    transport: SmtpTransport,
    from: Mailbox,
}

impl std::fmt::Debug for Mailer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Mailer").field("from", &self.from.to_string()).finish_non_exhaustive()
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

impl Mailer {
    /// `None` when the server has no mail account configured.
    pub fn from_env() -> Option<Self> {
        let user = env("LOUVER_SMTP_USER")?;
        // Gmail shows app passwords in groups of four; pasted with the spaces
        // they still work, but there is no reason to keep them.
        let password: String = env("LOUVER_SMTP_PASSWORD")?.chars().filter(|c| !c.is_whitespace()).collect();
        let host = env("LOUVER_SMTP_HOST").unwrap_or_else(|| "smtp.gmail.com".into());
        let from_addr = env("LOUVER_MAIL_FROM").unwrap_or_else(|| user.clone());
        let from: Mailbox = match format!("247streams <{from_addr}>").parse() {
            Ok(m) => m,
            Err(_) => {
                eprintln!("[louver][mail] LOUVER_MAIL_FROM 주소 형식이 올바르지 않아 메일 발송을 끕니다");
                return None;
            }
        };
        let transport = match SmtpTransport::relay(&host) {
            Ok(b) => {
                b.credentials(Credentials::new(user, password)).timeout(Some(Duration::from_secs(15))).build()
            }
            Err(e) => {
                eprintln!("[louver][mail] SMTP 서버 설정 오류: {e}");
                return None;
            }
        };
        Some(Self { transport, from })
    }

    pub fn send_text(&self, to: &str, subject: &str, body: &str) -> Result<()> {
        let to: Mailbox =
            to.parse().map_err(|_| CloudError::Invalid("이메일 주소를 확인해주세요.".into()))?;
        let msg = Message::builder()
            .from(self.from.clone())
            .to(to)
            .subject(subject)
            .header(ContentType::TEXT_PLAIN)
            .body(body.to_string())
            .map_err(|e| CloudError::Invalid(format!("메일을 만들 수 없습니다: {e}")))?;
        self.transport.send(&msg).map(|_| ()).map_err(|e| {
            // The error from lettre names the server's reply, never the password.
            eprintln!("[louver][mail] 발송 실패: {e}");
            CloudError::Invalid("메일을 보내지 못했습니다. 잠시 후 다시 시도해주세요.".into())
        })
    }
}

/// `someone@gmail.com` → `so*****@gmail.com`. For "아이디 찾기", which shows
/// which account a name and phone number belong to without handing the whole
/// address to whoever typed them.
pub fn mask_email(email: &str) -> String {
    let Some((local, domain)) = email.split_once('@') else { return "***".into() };
    let chars: Vec<char> = local.chars().collect();
    let keep = match chars.len() {
        0..=2 => 1,
        3..=4 => 2,
        _ => 3,
    };
    let shown: String = chars.iter().take(keep).collect();
    format!("{shown}{}@{domain}", "*".repeat(chars.len().saturating_sub(keep).max(2)))
}

#[cfg(test)]
mod tests {
    use super::mask_email;

    #[test]
    fn masks_most_of_the_local_part() {
        assert_eq!(mask_email("louverabe@gmail.com"), "lou******@gmail.com");
        assert_eq!(mask_email("ab@x.kr"), "a**@x.kr");
        assert_eq!(mask_email("abcd@x.kr"), "ab**@x.kr");
        assert_eq!(mask_email("nope"), "***");
    }
}

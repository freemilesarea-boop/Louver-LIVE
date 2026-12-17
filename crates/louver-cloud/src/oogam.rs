//! Revenue reporting to Oogam, the parent company's "총 매출" ledger.
//!
//! Every PayApp payment this service takes is sent to
//! `POST https://oogam.co.kr/api/v1/integrations/revenue` as one entry, keyed
//! `payapp:<mul_no>`. Oogam overwrites on the same key, so sending a payment
//! twice is harmless — which is what lets every path below be "send it again".
//!
//! # When
//!
//! 1. Right after a PayApp notification is recorded ([`push_payment_in_background`]):
//!    a payment becomes `PAID`, a reversal turns the same entry `CANCELED` or
//!    `REFUNDED`.
//! 2. Once a day, everything touched in the last seven days again
//!    ([`sync_recent`]) — the safety net for a push that failed.
//! 3. Once, by hand, everything (`louver-server --oogam-backfill`).
//!
//! # What must never happen
//!
//! * A payment held up by this. Pushes run on their own thread with a 5-second
//!   timeout; a failure is one log line and the next daily sync sends it again.
//! * The token anywhere but the `Authorization` header: not in a log, not in an
//!   error, not in a panic message. [`Client`]'s `Debug` prints no token.
//! * A customer's name, email or phone number in an entry. [`Entry`] has no
//!   field that could hold one; the email on [`RevenueEvent`] is read only to
//!   exclude an account and goes nowhere.
//!
//! No token in the environment (`OOGAM_REVENUE_TOKEN`) means nothing is sent
//! and nothing is said: a development machine is not a misconfigured server.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use crate::billing::pay_state;
use crate::db::{CloudDb, RevenueEvent};

pub const DEFAULT_URL: &str = "https://oogam.co.kr/api/v1/integrations/revenue";
/// Oogam takes at most this many entries per request.
pub const BATCH: usize = 500;
const TOKEN_ENV: &str = "OOGAM_REVENUE_TOKEN";
const URL_ENV: &str = "OOGAM_REVENUE_URL";
/// Comma-separated account emails whose payments are not company revenue (the
/// operator's own test payments). Optional.
const EXCLUDE_ENV: &str = "OOGAM_REVENUE_EXCLUDE_EMAILS";
/// How far back the daily safety net looks.
pub const RESEND_DAYS: i64 = 7;

/// What Oogam calls the state of a payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Paid,
    Canceled,
    Refunded,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Paid => "PAID",
            Self::Canceled => "CANCELED",
            Self::Refunded => "REFUNDED",
        }
    }

    /// The PayApp `pay_state`s that move money, and what each one is.
    ///
    /// `None` for everything that did not: 요청 (1), 결제대기 (10), 요청취소
    /// (8/32) and anything unknown. Those are not revenue and not reversals.
    pub fn from_pay_state(state: &str) -> Option<Self> {
        if state == pay_state::PAID {
            Some(Self::Paid)
        } else if pay_state::APPROVAL_CANCELLED.contains(&state) {
            Some(Self::Canceled)
        } else if pay_state::PARTIALLY_CANCELLED.contains(&state) {
            Some(Self::Refunded)
        } else {
            None
        }
    }
}

/// One revenue line, exactly as Oogam's API takes it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub external_id: String,
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product: Option<String>,
    pub amount: i64,
    pub refund_amount: i64,
    pub status: &'static str,
    pub paid_at: String,
    pub canceled_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payapp_mul_no: Option<String>,
}

/// The revenue category for a plan. Everything this service sells is a monthly
/// recurring payment; per-channel Enterprise plans are the company one.
pub fn category_for(plan_id: Option<&str>) -> &'static str {
    match plan_id {
        Some(p) if p.starts_with("enterprise") => "기업 구독",
        _ => "월 구독",
    }
}

/// PayApp's payment id out of a ledger key: `550001` for the payment itself,
/// `550001:9` for a reversal of it. `None` for a key built without one.
fn mul_no_of(key: &str) -> Option<&str> {
    let head = key.split(':').next().unwrap_or("");
    let digits = !head.is_empty() && head.len() <= 20 && head.bytes().all(|b| b.is_ascii_digit());
    digits.then_some(head)
}

/// PayApp's Korea-local `YYYY-MM-DD HH:MM:SS` as ISO 8601 with its offset.
pub fn kst_iso(local: &str) -> Option<String> {
    let t = chrono::NaiveDateTime::parse_from_str(local.trim(), "%Y-%m-%d %H:%M:%S").ok()?;
    Some(format!("{}+09:00", t.format("%Y-%m-%dT%H:%M:%S")))
}

/// This server's UTC `YYYY-MM-DD HH:MM:SS` as ISO 8601.
pub fn utc_iso(utc: &str) -> Option<String> {
    let t = chrono::NaiveDateTime::parse_from_str(utc.trim(), "%Y-%m-%d %H:%M:%S").ok()?;
    Some(format!("{}Z", t.format("%Y-%m-%dT%H:%M:%S")))
}

/// What a set of notifications comes to.
#[derive(Debug, Default)]
pub struct Built {
    /// Entries to send, each with the latest `processed_at` that touched it.
    pub entries: Vec<(Entry, String)>,
    /// Money may have moved, but in a state this cannot classify (e.g. `99`).
    /// Not sent; shown to the operator to check by hand.
    pub suspects: Vec<RevenueEvent>,
    /// A reversal whose payment is not in the ledger. Not sent: Oogam needs the
    /// payment's own time and amount.
    pub orphans: Vec<RevenueEvent>,
    /// Left out because the account is excluded.
    pub excluded: usize,
}

/// Notifications (oldest first) into Oogam entries.
pub fn build(events: &[RevenueEvent], exclude: &BTreeSet<String>) -> Built {
    let mut out = Built::default();
    let mut by_id: BTreeMap<String, (Entry, String)> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();

    for e in events {
        if e.email.as_deref().is_some_and(|m| exclude.contains(&m.trim().to_lowercase())) {
            out.excluded += 1;
            continue;
        }
        let Some(status) = Status::from_pay_state(&e.pay_state) else {
            let harmless = e.pay_state == pay_state::REQUESTED
                || e.pay_state == pay_state::WAITING
                || pay_state::REQUEST_CANCELLED.contains(&e.pay_state.as_str());
            if !harmless && e.amount_krw > 0 {
                out.suspects.push(e.clone());
            }
            continue;
        };
        let mul_no = mul_no_of(&e.event_key);
        match status {
            Status::Paid => {
                let Some(paid_at) =
                    e.pay_date.as_deref().and_then(kst_iso).or_else(|| utc_iso(&e.processed_at))
                else {
                    out.suspects.push(e.clone());
                    continue;
                };
                let id = format!("payapp:{}", mul_no.unwrap_or(&e.event_key));
                let entry = Entry {
                    external_id: id.clone(),
                    category: category_for(e.plan_id.as_deref()).to_string(),
                    product: e.plan_label.clone(),
                    amount: e.amount_krw,
                    refund_amount: 0,
                    status: Status::Paid.as_str(),
                    paid_at,
                    canceled_at: None,
                    payapp_mul_no: mul_no.map(str::to_string),
                };
                if !by_id.contains_key(&id) {
                    order.push(id.clone());
                }
                by_id.insert(id, (entry, e.processed_at.clone()));
            }
            Status::Canceled | Status::Refunded => {
                let Some((entry, touched)) = mul_no.and_then(|m| by_id.get_mut(&format!("payapp:{m}")))
                else {
                    out.orphans.push(e.clone());
                    continue;
                };
                if status == Status::Canceled {
                    entry.refund_amount = entry.amount;
                    entry.status = Status::Canceled.as_str();
                } else {
                    entry.refund_amount = (entry.refund_amount + e.amount_krw).min(entry.amount);
                    if entry.status != Status::Canceled.as_str() {
                        entry.status = Status::Refunded.as_str();
                    }
                }
                entry.canceled_at = utc_iso(&e.processed_at);
                *touched = e.processed_at.clone();
            }
        }
    }
    out.entries = order.into_iter().filter_map(|id| by_id.remove(&id)).collect();
    out
}

/// The request body for one batch.
pub fn body(entries: &[Entry]) -> String {
    serde_json::json!({ "entries": entries }).to_string()
}

/// Oogam's answer to one batch.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
pub struct Receipt {
    #[serde(default)]
    pub received: i64,
    #[serde(default)]
    pub saved: i64,
    #[serde(default)]
    pub skipped: i64,
}

/// The sender. Holds the token; never prints it.
#[derive(Clone)]
pub struct Client {
    url: String,
    token: String,
    timeout: Duration,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client").field("url", &self.url).finish_non_exhaustive()
    }
}

impl Client {
    pub fn new(url: impl Into<String>, token: impl Into<String>, timeout: Duration) -> Self {
        Self { url: url.into(), token: token.into(), timeout }
    }

    /// From the environment, or `None` when there is no token.
    pub fn from_env(timeout: Duration) -> Option<Self> {
        let token = std::env::var(TOKEN_ENV).ok().filter(|t| !t.trim().is_empty())?;
        let url = std::env::var(URL_ENV)
            .ok()
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_URL.into());
        Some(Self::new(url, token.trim(), timeout))
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    /// Send everything, [`BATCH`] at a time. Stops at the first failure; the
    /// error says which batch and why, and never contains the token or headers.
    pub fn send(&self, entries: &[Entry]) -> Result<Receipt, String> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(self.timeout))
            .user_agent(concat!("247streams/", env!("CARGO_PKG_VERSION")))
            .http_status_as_error(false)
            .build()
            .into();
        let mut total = Receipt::default();
        for (i, chunk) in entries.chunks(BATCH).enumerate() {
            let res = agent
                .post(&self.url)
                .header("Authorization", &format!("Bearer {}", self.token))
                .header("Content-Type", "application/json")
                .send(body(chunk));
            let mut res = match res {
                Ok(r) => r,
                Err(e) => {
                    return Err(format!(
                        "{}번째 묶음 전송 실패: {}",
                        i + 1,
                        scrub(&e.to_string(), &self.token)
                    ))
                }
            };
            let status = res.status().as_u16();
            let text = res.body_mut().read_to_string().unwrap_or_default();
            if status != 200 && status != 201 {
                let why = match status {
                    400 => "값 오류",
                    401 => "토큰 없음 또는 폐기됨",
                    403 => "토큰 출처가 247streams 가 아님",
                    429 => "요청 과다",
                    _ => "알 수 없는 오류",
                };
                let snippet: String = scrub(&text, &self.token).chars().take(300).collect();
                return Err(format!("{}번째 묶음 HTTP {status} ({why}): {snippet}", i + 1));
            }
            let r: Receipt = serde_json::from_str(&text).unwrap_or_default();
            total.received += r.received;
            total.saved += r.saved;
            total.skipped += r.skipped;
        }
        Ok(total)
    }
}

/// Belt and braces: whatever a transport error or a response body says, the
/// token is not repeated in it.
fn scrub(text: &str, token: &str) -> String {
    if token.is_empty() {
        text.to_string()
    } else {
        text.replace(token, "••••")
    }
}

/// Account emails excluded by the environment, lowercased.
pub fn env_exclusions() -> BTreeSet<String> {
    std::env::var(EXCLUDE_ENV)
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Send one payment and its reversals, on another thread, and return at once.
///
/// Called right after PayApp's notification has been recorded. Nothing the
/// payment path does waits on this.
pub fn push_payment_in_background(db: &CloudDb, mul_no: &str) {
    if mul_no.is_empty() {
        return;
    }
    let Some(client) = Client::from_env(Duration::from_secs(5)) else { return };
    let db = db.clone();
    let mul_no = mul_no.to_string();
    std::thread::spawn(move || {
        let events = match db.revenue_events(None, Some(&mul_no)) {
            Ok(e) => e,
            Err(e) => {
                eprintln!("[louver] oogam: 결제 {mul_no} 를 읽지 못했습니다 (다음 점검에서 다시): {e}");
                return;
            }
        };
        let built = build(&events, &env_exclusions());
        let entries: Vec<Entry> = built.entries.into_iter().map(|(e, _)| e).collect();
        if entries.is_empty() {
            return;
        }
        match client.send(&entries) {
            Ok(r) => eprintln!("[louver] oogam: 결제 {mul_no} 매출 전송 (저장 {})", r.saved),
            Err(e) => eprintln!("[louver] oogam: 결제 {mul_no} 매출 전송 실패 (다음 점검에서 다시): {e}"),
        }
    });
}

/// The daily safety net: every entry touched in the last [`RESEND_DAYS`] days.
///
/// Returns how many were sent, or `None` when there is no token.
pub fn sync_recent(db: &CloudDb) -> Option<Result<usize, String>> {
    let client = Client::from_env(Duration::from_secs(30))?;
    let since =
        (chrono::Utc::now() - chrono::Duration::days(RESEND_DAYS)).format("%Y-%m-%d %H:%M:%S").to_string();
    // Everything, then filtered: a reversal this week of a payment from last
    // month still needs the payment to build its entry.
    let events = match db.revenue_events(None, None) {
        Ok(e) => e,
        Err(e) => return Some(Err(format!("결제 기록을 읽지 못했습니다: {e}"))),
    };
    let built = build(&events, &env_exclusions());
    let entries: Vec<Entry> = built
        .entries
        .into_iter()
        .filter(|(_, touched)| touched.as_str() >= since.as_str())
        .map(|(e, _)| e)
        .collect();
    if entries.is_empty() {
        return Some(Ok(0));
    }
    Some(client.send(&entries).map(|_| entries.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(key: &str, state: &str, amount: i64, pay_date: &str, processed: &str, plan: &str) -> RevenueEvent {
        RevenueEvent {
            event_key: key.into(),
            pay_state: state.into(),
            amount_krw: amount,
            pay_date: Some(pay_date.into()).filter(|d: &String| !d.is_empty()),
            processed_at: processed.into(),
            plan_id: Some(plan.into()),
            plan_label: Some(match plan {
                "basic" => "Basic".into(),
                "pro" => "Pro".into(),
                other => other.to_string(),
            }),
            email: Some("someone@example.com".into()),
        }
    }

    fn none() -> BTreeSet<String> {
        BTreeSet::new()
    }

    #[test]
    fn pay_states_map_to_oogam_statuses() {
        assert_eq!(Status::from_pay_state("4"), Some(Status::Paid));
        for s in ["9", "64"] {
            assert_eq!(Status::from_pay_state(s), Some(Status::Canceled), "{s}");
        }
        for s in ["70", "71"] {
            assert_eq!(Status::from_pay_state(s), Some(Status::Refunded), "{s}");
        }
        for s in ["1", "8", "10", "32", "99", ""] {
            assert_eq!(Status::from_pay_state(s), None, "{s} moved no money we can classify");
        }
    }

    #[test]
    fn a_payment_becomes_one_paid_entry() {
        let b = build(
            &[ev("17091632", "4", 19_900, "2026-11-05 10:10:04", "2026-11-05 01:10:05", "basic")],
            &none(),
        );
        assert_eq!(b.entries.len(), 1);
        let e = &b.entries[0].0;
        assert_eq!(e.external_id, "payapp:17091632");
        assert_eq!(e.category, "월 구독");
        assert_eq!(e.product.as_deref(), Some("Basic"));
        assert_eq!(e.amount, 19_900);
        assert_eq!(e.refund_amount, 0);
        assert_eq!(e.status, "PAID");
        assert_eq!(e.paid_at, "2026-11-05T10:10:04+09:00", "PayApp's time is Korea local");
        assert_eq!(e.canceled_at, None);
        assert_eq!(e.payapp_mul_no.as_deref(), Some("17091632"));
    }

    #[test]
    fn a_full_reversal_turns_the_same_entry_canceled() {
        let b = build(
            &[
                ev("550001", "4", 39_900, "2026-12-01 10:00:00", "2026-12-01 01:00:01", "pro"),
                ev("550001:9", "9", 39_900, "", "2026-12-02 03:00:00", "pro"),
            ],
            &none(),
        );
        assert_eq!(b.entries.len(), 1, "same externalId, overwritten");
        let e = &b.entries[0].0;
        assert_eq!(e.external_id, "payapp:550001");
        assert_eq!(e.status, "CANCELED");
        assert_eq!(e.amount, 39_900, "the original amount stays");
        assert_eq!(e.refund_amount, 39_900);
        assert_eq!(e.canceled_at.as_deref(), Some("2026-12-02T03:00:00Z"));
        assert_eq!(b.entries[0].1, "2026-12-02 03:00:00", "touched by the reversal");
    }

    #[test]
    fn a_partial_cancel_is_a_refund_of_that_amount() {
        let b = build(
            &[
                ev("550001", "4", 39_900, "2026-12-01 10:00:00", "2026-12-01 01:00:01", "pro"),
                ev("550001:70", "70", 10_000, "", "2026-12-02 03:00:00", "pro"),
            ],
            &none(),
        );
        let e = &b.entries[0].0;
        assert_eq!(e.status, "REFUNDED");
        assert_eq!(e.refund_amount, 10_000);
    }

    #[test]
    fn enterprise_plans_are_company_subscriptions() {
        assert_eq!(category_for(Some("enterprise_7")), "기업 구독");
        for p in [Some("basic"), Some("pro"), Some("business"), None] {
            assert_eq!(category_for(p), "월 구독", "{p:?}");
        }
    }

    #[test]
    fn states_that_moved_no_money_are_not_sent_and_unknown_ones_are_flagged() {
        let b = build(
            &[
                ev("1:1", "1", 19_900, "", "2026-12-01 00:00:00", "basic"),
                ev("2:10", "10", 19_900, "", "2026-12-01 00:00:00", "basic"),
                ev("3:8", "8", 19_900, "", "2026-12-01 00:00:00", "basic"),
                ev("4:99", "99", 39_900, "2026-11-21 10:10:00", "2026-11-21 01:10:00", "pro"),
            ],
            &none(),
        );
        assert!(b.entries.is_empty());
        assert_eq!(b.suspects.len(), 1, "only 99 is worth a look");
        assert_eq!(b.suspects[0].pay_state, "99");
    }

    #[test]
    fn a_reversal_without_its_payment_is_not_sent() {
        let b = build(&[ev("777:9", "9", 19_900, "", "2026-12-01 00:00:00", "basic")], &none());
        assert!(b.entries.is_empty());
        assert_eq!(b.orphans.len(), 1);
    }

    #[test]
    fn an_excluded_account_is_left_out() {
        let mut ex = BTreeSet::new();
        ex.insert("someone@example.com".to_string());
        let b = build(&[ev("1", "4", 19_900, "2026-09-28 16:48:00", "2026-09-28 07:48:00", "basic")], &ex);
        assert!(b.entries.is_empty());
        assert_eq!(b.excluded, 1);
    }

    #[test]
    fn the_body_has_the_api_shape_and_no_personal_data() {
        let b = build(
            &[ev("17091632", "4", 19_900, "2026-11-05 10:10:04", "2026-11-05 01:10:05", "basic")],
            &none(),
        );
        let entries: Vec<Entry> = b.entries.into_iter().map(|(e, _)| e).collect();
        let json: serde_json::Value = serde_json::from_str(&body(&entries)).unwrap();
        let e = &json["entries"][0];
        assert_eq!(e["externalId"], "payapp:17091632");
        assert_eq!(e["category"], "월 구독");
        assert_eq!(e["product"], "Basic");
        assert_eq!(e["amount"], 19_900);
        assert_eq!(e["refundAmount"], 0);
        assert_eq!(e["status"], "PAID");
        assert_eq!(e["paidAt"], "2026-11-05T10:10:04+09:00");
        assert!(e["canceledAt"].is_null());
        assert_eq!(e["payappMulNo"], "17091632");
        let keys: Vec<&str> = e.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys.len(), 9, "{keys:?}");
        assert!(!body(&entries).contains("example.com"), "no email in the body");
    }

    #[test]
    fn batches_are_at_most_five_hundred() {
        let many: Vec<RevenueEvent> = (0..1_201)
            .map(|i| {
                ev(&format!("{}", 1_000 + i), "4", 100, "2026-12-01 10:00:00", "2026-12-01 01:00:00", "basic")
            })
            .collect();
        let entries: Vec<Entry> = build(&many, &none()).entries.into_iter().map(|(e, _)| e).collect();
        let sizes: Vec<usize> = entries.chunks(BATCH).map(|c| c.len()).collect();
        assert_eq!(sizes, vec![500, 500, 201]);
    }

    #[test]
    fn the_token_is_never_printed() {
        let c = Client::new("https://example.invalid", "SECRET-TOKEN", Duration::from_secs(1));
        assert!(!format!("{c:?}").contains("SECRET"));
        assert_eq!(scrub("bad token SECRET-TOKEN here", "SECRET-TOKEN"), "bad token •••• here");
    }

    #[test]
    fn a_ledger_key_yields_the_payapp_id() {
        assert_eq!(mul_no_of("550001"), Some("550001"));
        assert_eq!(mul_no_of("550001:9"), Some("550001"));
        assert_eq!(mul_no_of("0f3a9c2e1b7d4e5f8a6b9c0d1e2f3a4b:4:2026-12-01"), None);
    }
}

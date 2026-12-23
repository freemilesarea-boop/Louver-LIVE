//! Rows the cloud owns, and the states a broadcast moves through.

use serde::{Deserialize, Serialize};

/// What the operator wants a broadcast to be doing.
///
/// Kept apart from [`RuntimeState`] because they answer different questions and
/// routinely disagree: a broadcast whose FFmpeg has just died is
/// `desired = Running, runtime = Reconnecting`. Recovery after a server restart
/// reads this column and nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesiredState {
    /// Created, or deliberately stopped. The watchdog must leave it alone.
    Stopped,
    Running,
}

impl DesiredState {
    pub fn id(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Running => "running",
        }
    }
    pub fn from_id(s: &str) -> Option<Self> {
        Some(match s {
            "stopped" => Self::Stopped,
            "running" => Self::Running,
            _ => return None,
        })
    }
}

/// What a broadcast is actually doing, as the engine reports it.
///
/// These are [`louver_core::streaming::state::StreamState`]'s eight states in
/// the names the cloud API uses. The engine's machine is not duplicated — this
/// is a projection of it, and [`RuntimeState::from_engine`] is the only place
/// the two vocabularies meet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RuntimeState {
    Created,
    Preparing,
    Starting,
    Running,
    Reconnecting,
    Stopping,
    Stopped,
    Failed,
}

impl RuntimeState {
    pub fn id(self) -> &'static str {
        match self {
            Self::Created => "CREATED",
            Self::Preparing => "PREPARING",
            Self::Starting => "STARTING",
            Self::Running => "RUNNING",
            Self::Reconnecting => "RECONNECTING",
            Self::Stopping => "STOPPING",
            Self::Stopped => "STOPPED",
            Self::Failed => "FAILED",
        }
    }

    pub fn from_id(s: &str) -> Option<Self> {
        Some(match s {
            "CREATED" => Self::Created,
            "PREPARING" => Self::Preparing,
            "STARTING" => Self::Starting,
            "RUNNING" => Self::Running,
            "RECONNECTING" => Self::Reconnecting,
            "STOPPING" => Self::Stopping,
            "STOPPED" => Self::Stopped,
            "FAILED" => Self::Failed,
            _ => return None,
        })
    }

    pub fn from_engine(s: louver_core::streaming::state::StreamState) -> Self {
        use louver_core::streaming::state::StreamState as E;
        match s {
            E::Idle => Self::Created,
            E::Preparing => Self::Preparing,
            E::Connecting => Self::Starting,
            E::Live => Self::Running,
            E::Reconnecting => Self::Reconnecting,
            E::Stopping => Self::Stopping,
            E::Stopped => Self::Stopped,
            E::Error => Self::Failed,
        }
    }

    /// Does this count against `max_concurrent_streams`?
    ///
    /// Reconnecting counts: the process is coming back and the slot is taken.
    /// Counting only `Running` would let a user start a fourth broadcast during
    /// a three-second blip.
    pub fn occupies_a_slot(self) -> bool {
        matches!(self, Self::Preparing | Self::Starting | Self::Running | Self::Reconnecting)
    }
}

/// Whether an uploaded file can be broadcast yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaState {
    /// Bytes are stored; nothing has looked inside yet.
    Uploaded,
    Analysing,
    /// Being remuxed or encoded into the broadcast profile.
    Preparing,
    Ready,
    Failed,
}

impl MediaState {
    pub fn id(self) -> &'static str {
        match self {
            Self::Uploaded => "uploaded",
            Self::Analysing => "analysing",
            Self::Preparing => "preparing",
            Self::Ready => "ready",
            Self::Failed => "failed",
        }
    }
    pub fn from_id(s: &str) -> Option<Self> {
        Some(match s {
            "uploaded" => Self::Uploaded,
            "analysing" => Self::Analysing,
            "preparing" => Self::Preparing,
            "ready" => Self::Ready,
            "failed" => Self::Failed,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub email: String,
    pub plan_id: String,
    pub created_at: String,
    /// What this person is called, as they typed it. A display name and nothing
    /// more — sign-in is by email, so this is never an identifier and never
    /// unique. `None` on every account made before signup asked for one.
    pub name: Option<String>,
    /// When the terms and the privacy policy were agreed to, written by the
    /// server's clock. `None` for an account that predates the checkbox, and for
    /// one the bootstrap CLI made: a shell script cannot agree on a person's
    /// behalf.
    pub terms_accepted_at: Option<String>,
    pub privacy_accepted_at: Option<String>,
    /// `user` or `admin`. Read from the database and nowhere else — never from
    /// a request, never from an email address the code recognises.
    pub role: String,
    /// When an operator switched this account off. `None` is an ordinary,
    /// working account. A disabled account keeps every row it owns.
    pub disabled_at: Option<String>,
    /// Mobile number, digits only. `None` until the member enters one.
    pub phone: Option<String>,
}

/// The one role that can reach `/api/admin/*`.
pub const ROLE_ADMIN: &str = "admin";
pub const ROLE_USER: &str = "user";

impl User {
    pub fn is_admin(&self) -> bool {
        self.role == ROLE_ADMIN
    }

    pub fn is_disabled(&self) -> bool {
        self.disabled_at.is_some()
    }
}

/// A plan is a bag of named limits, never a name the code branches on.
///
/// `entitlement::limit()` looks limits up by key so that adding a plan is a row
/// and never an `if`. §3 asks for this explicitly and it is also what makes a
/// per-customer override possible later without touching any call site.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Plan {
    pub id: String,
    pub label: String,
    pub limits: std::collections::BTreeMap<String, i64>,
    /// Whole won. Money is never a float: ₩19,900 is `19900`, and there is no
    /// arithmetic below the won in Korea anyway.
    pub monthly_price_krw: i64,
    /// Who the plan is for, in one line, for the pricing page.
    pub description: String,
    /// Is this plan offered? The unsubscribed plan and any internal one are not,
    /// and `GET /api/plans` filters on this rather than on a list of names.
    pub active: bool,
    pub sort_order: i64,
}

impl Plan {
    /// How many broadcasts this plan may run at once. The entitlement that
    /// distinguishes the three paid plans.
    pub fn max_concurrent_streams(&self) -> i64 {
        self.limits.get(crate::entitlement::MAX_CONCURRENT_STREAMS).copied().unwrap_or(0)
    }

    /// Can somebody on this plan broadcast at all?
    ///
    /// Asked of the plan rather than of its name, so the unsubscribed plan is
    /// simply a plan whose answer is no.
    pub fn can_broadcast(&self) -> bool {
        self.max_concurrent_streams() > 0
    }
}

/// One camera in the catalogue a Business account picks from.
///
/// The catalogue exists so that choosing a live picture is choosing from a
/// list rather than hunting for a stream URL and pasting it. What is stored is
/// an address that has already passed `cctv::validate`; what is *offered* is
/// narrower still — see `checked_ok`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CctvSource {
    pub id: String,
    /// An ISO 3166-1 alpha-2 country code, upper case: `KR`, `US`, `JP`, `GB`.
    /// A code and not a display name, so the UI can group and translate without
    /// matching on prose.
    pub region: String,
    /// Who publishes the camera, for attribution. Open traffic data is nearly
    /// always published under terms that require it.
    pub provider: String,
    pub name: String,
    pub url: String,
    /// An operator may retire a camera without deleting the row, so the reason
    /// a broadcast stopped working stays readable.
    pub active: bool,
    /// When this server last opened the address with FFmpeg, and what happened.
    ///
    /// A camera is offered to a customer only once this says yes. An imported
    /// list is somebody else's claim about a URL; this is this server having
    /// opened it. The difference is what keeps a bad row in a list of hundreds
    /// from reaching a paying account.
    pub checked_at: Option<String>,
    pub checked_ok: bool,
    /// What FFmpeg found, or why it could not look. Shown to the operator, not
    /// to the customer.
    pub check_note: Option<String>,
}

/// What a user is entitled to, and why.
///
/// `status` and `plan` are reported separately because they fail separately: a
/// lapsed card leaves the plan in place and the status not active, and the
/// difference is what the dashboard has to explain.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subscription {
    pub user_id: String,
    /// Kept for the clients written before `plan` existed. For an unsubscribed
    /// account this is the unsubscribed plan's id, not an empty string.
    pub plan_id: String,
    pub plan_label: String,
    /// `active` or `unsubscribed`.
    pub status: String,
    pub limits: std::collections::BTreeMap<String, i64>,
    /// The single question every caller actually asks. True only when the
    /// status is active **and** the plan grants something — so an account on the
    /// unsubscribed plan cannot become entitled by a status column alone.
    pub active: bool,
    /// The plan being paid for. `None` when there is no subscription, which is
    /// what lets a client tell "no plan" from "Basic".
    pub plan: Option<Plan>,
    /// May this account point a broadcast at a CCTV address?
    ///
    /// Read from the plan the account **pays for**, and deliberately not from
    /// `plan` above, which a grant may have replaced. A free trial is a grant
    /// and raises quotas on purpose; it does not hand out a feature a plan is
    /// sold for. Sent so the form asks the same question the save path does,
    /// instead of offering a field the server would then refuse.
    pub cctv_enabled: bool,
}

/// Where a paid subscription has got to with the payment provider.
///
/// Its own vocabulary, not `subscriptions.status`, because the two answer
/// different questions. This says what the provider will do next month; that says
/// what the user may do today.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BillingStatus {
    /// Registered with the provider, payment URL handed out, nothing paid yet.
    /// **Grants nothing.**
    Pending,
    /// The provider could not register it. Kept rather than deleted, because a
    /// failed payment attempt is a thing an operator may need to look at.
    RegistrationFailed,
    /// A verified payment arrived. This is the only status that ever accompanied
    /// an `activate_subscription`.
    Active,
    /// The user asked to stop. The provider will not charge again; the
    /// entitlement stays until the period already paid for runs out.
    CancelAtPeriodEnd,
    /// Over, and the entitlement with it.
    Cancelled,
    /// A renewal failed. Recorded, and deliberately **not** a reason to take the
    /// entitlement away on its own — see `docs/PAYAPP.md`.
    PaymentFailed,
}

impl BillingStatus {
    pub fn id(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::RegistrationFailed => "registration_failed",
            Self::Active => "active",
            Self::CancelAtPeriodEnd => "cancel_at_period_end",
            Self::Cancelled => "cancelled",
            Self::PaymentFailed => "payment_failed",
        }
    }

    pub fn from_id(s: &str) -> Option<Self> {
        match s {
            "pending" => Some(Self::Pending),
            "registration_failed" => Some(Self::RegistrationFailed),
            "active" => Some(Self::Active),
            "cancel_at_period_end" => Some(Self::CancelAtPeriodEnd),
            "cancelled" => Some(Self::Cancelled),
            "payment_failed" => Some(Self::PaymentFailed),
            _ => None,
        }
    }

    /// Is the provider still going to charge for this, or has it charged already?
    ///
    /// What §14's plan-change rule asks about: a user in one of these states must
    /// not be allowed to start a second recurring registration, or they would be
    /// charged twice a month for ever.
    pub fn holds_the_provider(self) -> bool {
        matches!(self, Self::Pending | Self::Active | Self::PaymentFailed)
    }
}

/// A billing subscription, as the account screen shows it.
///
/// Carries no provider credential and no card detail — there is no field here
/// that could. `provider_subscription_id` is PayApp's own reference, which is
/// safe to show and is what an operator quotes to their support.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BillingSubscription {
    pub id: String,
    pub user_id: String,
    pub plan_id: String,
    pub provider: String,
    pub provider_subscription_id: Option<String>,
    pub status: BillingStatus,
    pub amount_krw: i64,
    pub created_at: String,
    pub updated_at: String,
    pub activated_at: Option<String>,
    pub cancelled_at: Option<String>,
    pub last_paid_at: Option<String>,
    pub current_period_end: Option<String>,
}

/// One account, as `--audit-plans` reports it.
///
/// Exists because of a real production question: a release before paid plans
/// granted every public signup a Basic entitlement, and after that release those
/// rows are indistinguishable from a paid Basic — except by how the account was
/// made. This carries the one field that tells them apart.
#[derive(Debug, Clone, Serialize)]
pub struct PlanAudit {
    pub user_id: String,
    pub email: String,
    pub plan_id: String,
    pub status: String,
    /// Did this account come through the browser's signup form? Only that path
    /// records consent, so the bootstrap CLI's accounts read `false`.
    pub from_public_signup: bool,
    pub created_at: String,
}

impl PlanAudit {
    /// Is this an entitlement nobody paid for?
    ///
    /// A public signup sitting on a paid plan, which the current code cannot
    /// produce — `register_user` has no plan argument — so it can only be a row
    /// left by the release that granted `LOUVER_DEFAULT_PLAN` on signup.
    ///
    /// Deliberately conservative: an account the operator made or upgraded by
    /// hand has no consent timestamp and is never flagged. Once payments exist,
    /// this must also exclude anyone with a billing record — see the note on
    /// `CloudDb::revoke_unpaid_grant`.
    pub fn is_unpaid_grant(&self, unsubscribed_plan: &str) -> bool {
        self.from_public_signup && self.plan_id != unsubscribed_plan
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudMedia {
    pub id: String,
    pub user_id: String,
    pub filename: String,
    /// Everything this media occupies: the upload plus its converted copy, if
    /// it needed one. Every storage ceiling in the product is a SUM of this.
    pub size_bytes: i64,
    /// The upload's own size. `None` on a row written before the two halves
    /// were recorded separately — readers show the total alone rather than
    /// inventing a split.
    pub source_bytes: Option<i64>,
    /// What the converted copy costs. `0` means there is not one: the upload
    /// needed nothing done to it and is broadcast from where it lies.
    pub prepared_bytes: Option<i64>,
    pub state: MediaState,
    pub duration_secs: f64,
    pub width: i64,
    pub height: i64,
    pub fps: f64,
    pub video_codec: String,
    pub audio_codec: Option<String>,
    pub container: String,
    pub bitrate_bps: i64,
    /// Where the original sits in the storage backend.
    pub storage_path: String,
    /// Where the prepared, broadcastable copy sits. `None` until it exists.
    pub prepared_path: Option<String>,
    pub prepared_duration_secs: Option<f64>,
    pub last_error: Option<String>,
    pub created_at: String,
}

/// A YouTube ingest target. The key itself is never in this struct.
///
/// It lives in the [`crate::credentials::CredentialStore`] under the account
/// name `destination:<id>`, sealed. What travels to a browser is `key_masked`,
/// which is why there is no `key` field to forget to strip.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamDestination {
    pub id: String,
    pub user_id: String,
    pub label: String,
    pub rtmps_url: String,
    pub key_masked: String,
    pub created_at: String,
    /// How this destination is driven. Every row written so far is a stream key
    /// somebody pasted, which can send video and can change nothing else about
    /// the broadcast on the platform. §5.
    pub kind: DestinationKind,
}

/// Who may watch, on the destination that is eventually connected.
///
/// Stored and shown by 247streams. It is **not** applied to YouTube: a manual
/// RTMPS key cannot set privacy, and pretending otherwise would be the one
/// mistake here a user could not recover from. See `DestinationKind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Privacy {
    Public,
    Unlisted,
    Private,
}

impl Privacy {
    pub fn id(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Unlisted => "unlisted",
            Self::Private => "private",
        }
    }

    pub fn from_id(s: &str) -> Option<Self> {
        match s {
            "public" => Some(Self::Public),
            "unlisted" => Some(Self::Unlisted),
            "private" => Some(Self::Private),
            _ => None,
        }
    }
}

/// How a destination is driven.
///
/// The distinction is §5's: a YouTube-connected destination can set a title and
/// a privacy, and a pasted key cannot, so every feature that depends on that
/// asks which it is rather than assuming. Both kinds send video through exactly
/// the same worker — the difference is only in what else can be done.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DestinationKind {
    /// A stream key pasted from YouTube Studio. Sends video; changes nothing
    /// about the broadcast on YouTube's side.
    ManualRtmps,
    /// An account connected through OAuth. 247streams creates the live
    /// broadcast itself, titles it, sets its privacy and asks YouTube for an
    /// ingestion address of its own, so the user pastes nothing. The row is
    /// written by [`crate::youtube::Youtube::provision`].
    YoutubeAccount,
}

impl DestinationKind {
    pub fn id(self) -> &'static str {
        match self {
            Self::ManualRtmps => "manual_rtmps",
            Self::YoutubeAccount => "youtube_account",
        }
    }

    pub fn from_id(s: &str) -> Option<Self> {
        match s {
            "manual_rtmps" => Some(Self::ManualRtmps),
            "youtube_account" => Some(Self::YoutubeAccount),
            _ => None,
        }
    }

    /// Can this destination carry a title, description or privacy to the
    /// platform? Only an account can.
    pub fn can_publish_metadata(self) -> bool {
        matches!(self, Self::YoutubeAccount)
    }
}

/// When a broadcast should start by itself. §8.
///
/// Times are stored as UTC and only ever rendered in the user's zone, because a
/// server that moves between regions must not move a broadcast with it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Schedule {
    pub enabled: bool,
    /// RFC 3339, UTC. The first (or next) start.
    pub start_at: Option<String>,
    /// RFC 3339, UTC. Optional automatic stop.
    pub stop_at: Option<String>,
    /// IANA zone the user chose. Shown to them, and never used for arithmetic.
    pub timezone: String,
    /// Minutes east of UTC when the schedule was set. Which local day an
    /// instant falls on is decided with this, so that a daily repeat means the
    /// same clock time to the user without this service carrying a timezone
    /// database. A DST change moves a repeat by an hour until it is saved again.
    #[serde(default)]
    pub offset_minutes: i64,
    /// Bitmask, Monday = bit 0. `0` means "once, at `start_at`".
    pub repeat_days: i64,
    /// The last occurrence this schedule actually started, so one window is
    /// never started twice — including after a restart.
    pub last_run_at: Option<String>,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            enabled: false,
            start_at: None,
            stop_at: None,
            timezone: "UTC".into(),
            offset_minutes: 0,
            repeat_days: 0,
            last_run_at: None,
        }
    }
}

/// One video in a broadcast's playlist. §1.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BroadcastItem {
    pub id: String,
    pub broadcast_id: String,
    pub media_id: String,
    /// 0-based, and dense: reordering rewrites every row's position.
    pub position: i64,
    pub enabled: bool,
    /// How many times in a row this item plays. 1 is once.
    pub repeat_count: i64,
    // --- joined from `media`, for a UI that must not fetch twice -----------
    pub filename: String,
    pub duration_secs: f64,
    pub state: MediaState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Broadcast {
    pub id: String,
    pub user_id: String,
    pub name: String,
    /// The first item's media, kept so that every reader written before
    /// playlists — including a rollback to the previous release — still finds
    /// the column it expects.
    pub media_id: String,
    pub destination_id: String,
    /// Play the whole playlist again when it ends. §2's 24/7 setting.
    pub loop_forever: bool,
    pub desired_state: DesiredState,
    pub runtime_state: RuntimeState,
    pub restart_count: i64,
    pub last_error: Option<String>,
    pub created_at: String,
    pub started_at: Option<String>,
    pub stopped_at: Option<String>,
    pub last_heartbeat: Option<String>,
    /// Metering, for §22. Written by the manager as the broadcast runs.
    pub bytes_sent: i64,
    pub uptime_secs: i64,
    pub ffmpeg_exit_code: Option<i64>,
    /// The process actually sending, while one is running. For an operator
    /// looking at `top` beside the dashboard, and for nothing else: it is not
    /// a handle anything in the API acts on.
    pub ffmpeg_pid: Option<i64>,

    // --- 247streams broadcast metadata (§4) -------------------------------
    // Ours. Applied to the platform only by a destination that can
    // (`DestinationKind::can_publish_metadata`).
    pub title: String,
    pub description: String,
    /// Comma separated, as typed.
    pub tags: String,
    pub category: String,
    pub privacy: Privacy,

    pub schedule: Schedule,

    // --- playlist runtime, written by the worker (§2, §10) ---------------
    /// Videos in the playlist, as the editor shows them.
    pub item_count: i64,
    /// Entries in one pass, once `repeat_count` is expanded. What the
    /// "2 / 8" on the dashboard counts.
    pub play_count: i64,
    /// 1-based for display; 0 when nothing is playing.
    pub current_index: i64,
    pub current_item: Option<String>,
    pub next_item: Option<String>,
    pub current_position_secs: f64,
    pub current_duration_secs: f64,
    /// One pass through the playlist, in seconds.
    pub cycle_duration_secs: f64,

    /// A live video source for this broadcast — the traffic-CCTV proof of
    /// concept. `None` on every broadcast made before it and on every ordinary
    /// one, which is what keeps their pipeline exactly as it was: with this
    /// set, the picture comes from here and the sound still comes from the
    /// playlist above.
    pub cctv_url: Option<String>,

    /// Which catalogue camera [`Self::cctv_url`] came from, if it came from the
    /// catalogue rather than being typed in.
    ///
    /// `cctv_url` is a snapshot of an address that the Korean feeds expire after
    /// about a day. This is the link back to the row that gets a fresh one, so
    /// the broadcast can be pointed at the new address instead of reconnecting
    /// onto the dead one for ever. `None` means a hand-typed URL: nobody else
    /// refreshes it, and nobody else may change it.
    pub cctv_source_id: Option<String>,

    /// Where this broadcast's YouTube resources are, when an account is
    /// connected. Every field is `None` for a pasted stream key, which is how
    /// the two providers coexist without a branch in the sending path. §7.
    pub youtube: crate::youtube::YoutubeLink,
}

/// A broadcast plus its playlist, for the screen that edits one.
#[derive(Debug, Clone, Serialize)]
pub struct BroadcastDetail {
    #[serde(flatten)]
    pub broadcast: Broadcast,
    pub items: Vec<BroadcastItem>,
}

impl Broadcast {
    /// Average bitrate over the broadcast's life, in bits per second.
    ///
    /// Bytes over uptime rather than FFmpeg's instantaneous figure, because
    /// what a month costs is the average, not the moment.
    pub fn average_bitrate_bps(&self) -> i64 {
        if self.uptime_secs <= 0 {
            return 0;
        }
        self.bytes_sent.saturating_mul(8) / self.uptime_secs
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BroadcastEvent {
    pub id: i64,
    pub broadcast_id: String,
    pub at: String,
    pub level: String,
    pub message: String,
}

/// The fields of a broadcast a user may change. Absent means "leave it".
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BroadcastPatch {
    pub name: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub tags: Option<String>,
    pub category: Option<String>,
    pub privacy: Option<Privacy>,
    pub loop_forever: Option<bool>,
    pub destination_id: Option<String>,
    pub schedule: Option<Schedule>,
    /// Set a live video source, or clear it with an empty string. Absent leaves
    /// whatever is stored alone, like every other field here.
    pub cctv_url: Option<String>,
    /// Which catalogue camera the URL above was picked from. Empty string
    /// clears it, which is what a hand-typed URL wants.
    pub cctv_source_id: Option<String>,
}

/// Where the playlist has got to, as the worker sees it.
#[derive(Debug, Clone, Default)]
pub struct PlaylistProgress {
    /// 1-based for display. 0 when nothing is playing.
    pub index: i64,
    pub current_item: Option<String>,
    pub next_item: Option<String>,
    pub position_secs: f64,
    pub duration_secs: f64,
    pub cycle_secs: f64,
    /// Entries in one pass. 0 leaves the stored value alone.
    pub play_count: i64,
}

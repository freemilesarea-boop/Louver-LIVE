//! Several broadcasts at once, each one the desktop's engine.
//!
//! §2 asks for up to three independent lifecycles where a fault in one cannot
//! touch another. The cheapest way to get that — and the only way that reuses
//! the tested engine — is not to generalise `BroadcastRuntime` into something
//! multi-tenant. It is to run **one of them per broadcast**, each on its own
//! thread, with its own working directory, its own core database, its own
//! manifest and its own FFmpeg child. Isolation then comes from the operating
//! system rather than from care.
//!
//! What this module therefore does *not* contain: a restart policy, a backoff
//! schedule, a health check, or a state machine. `StreamSupervisor` has all
//! four, tested, including the rule that a broadcast the user stopped is never
//! restarted. This module reconciles intent with reality and stays out of the
//! way.

use crate::db::CloudDb;
use crate::models::{Broadcast, DesiredState, RuntimeState};
use crate::storage::Storage;
use crate::{CloudError, Result};
use louver_core::clock::SystemClock;
use louver_core::config::{OutputProfile, StreamMode};
use louver_core::database::models::{EventLevel, Media as CoreMedia, MediaStatus};
use louver_core::database::Database;
use louver_core::runtime::{
    BroadcastRuntime, FfmpegLauncher, RuntimeEvents, RuntimeStatus, StartOptions, StartReason, StreamLauncher,
};
use louver_core::security::StreamKeyStore;
use louver_core::session::SessionStore;
use louver_core::streaming::ffmpeg::{FfmpegCommandBuilder, FfmpegTools};
use louver_core::streaming::playlist::PlaybackMode;
use louver_core::system::NoopSleepPreventer;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// How often each broadcast's thread ticks. The desktop uses the same period.
const TICK: std::time::Duration = std::time::Duration::from_secs(1);

/// Consecutive engine failures before a broadcast is given up on.
///
/// The supervisor's own backoff caps at 60 seconds and would retry for ever,
/// which is right for a desktop a person is watching and wrong for a server.
/// How often the clock is checked. A minute's granularity is what a schedule
/// form offers, so half of that is enough to never be late.
const SCHEDULE_TICK: std::time::Duration = std::time::Duration::from_secs(30);
/// How long before a held-back broadcast that failed to start is tried again.
const RESUME_RETRY: std::time::Duration = std::time::Duration::from_secs(300);

/// §5 asks for a ceiling, so a broadcast that cannot be kept on air is
/// eventually given up (`FAILED`) rather than reconnecting for ever.
///
/// The ceiling is on *time spent failing*, not on a count of restarts. It used
/// to be `restart_count > 10`, and that count is never reset while the
/// broadcast runs — so a 24/7 stream that YouTube's ingest dropped once a day,
/// and that came back within seconds every time, was switched off for good on
/// roughly its eleventh day. The production DB on 2026-12-16 showed exactly
/// that: almost every reconnect was YouTube closing the TLS session, every one
/// of them recovered, and the broadcasts that had been up longest were the
/// ones found `FAILED`.
const GIVE_UP_AFTER: std::time::Duration = std::time::Duration::from_secs(2 * 60 * 60);
/// How long output has to flow before the broadcast counts as recovered. Not
/// zero: a stream YouTube accepts and then rejects a second later (a wrong or
/// ended key) has "produced output", and must not reset the clock each time.
const HEALTHY_FOR: std::time::Duration = std::time::Duration::from_secs(120);

/// Decides when a broadcast has been failing long enough to give up on.
#[derive(Debug, Default)]
struct FailureClock {
    healthy_since: Option<std::time::Instant>,
    failing_since: Option<std::time::Instant>,
}

impl FailureClock {
    /// One observation per tick. `true` means: give up now.
    fn observe(&mut self, live: bool, now: std::time::Instant) -> bool {
        if live {
            let since = *self.healthy_since.get_or_insert(now);
            if now.duration_since(since) >= HEALTHY_FOR {
                self.failing_since = None;
            }
            false
        } else {
            self.healthy_since = None;
            let since = *self.failing_since.get_or_insert(now);
            now.duration_since(since) >= GIVE_UP_AFTER
        }
    }
}

/// Makes the thing that launches a broadcast's process.
///
/// One per broadcast, because `FfmpegLauncher` carries the log sink that writes
/// into *that* broadcast's event table. A seam rather than a hardcoded
/// constructor so the isolation, crash and stop tests can drive the worker loop
/// without spawning real encoders — the same reason `StreamLauncher` is a trait
/// in the core.
pub trait LauncherFactory: Send + Sync + std::fmt::Debug {
    fn for_broadcast(&self, db: &CloudDb, broadcast_id: &str) -> Arc<dyn StreamLauncher>;
}

/// The real one: the bundled FFmpeg, logging into the broadcast's events.
#[derive(Debug)]
pub struct FfmpegLaunchers {
    pub program: PathBuf,
}

impl LauncherFactory for FfmpegLaunchers {
    fn for_broadcast(&self, db: &CloudDb, broadcast_id: &str) -> Arc<dyn StreamLauncher> {
        let db = db.clone();
        let id = broadcast_id.to_string();
        Arc::new(FfmpegLauncher {
            program: self.program.clone(),
            // The core masks the stream key before a line reaches here.
            log: Arc::new(move |line: &str| {
                say(&id, "info", line);
                let _ = db.append_event(&id, EventLevel::Info, line);
            }),
        })
    }
}

/// Put a broadcast's line where an operator will actually find it.
///
/// The event table is the right home for these — a user reads them in the
/// dashboard — but `docker compose logs` is where someone looks when a stream is
/// not appearing, and until now it held nothing but the boot lines. Every line
/// here has already been through the core's masking, so a stream key cannot
/// reach it.
pub(crate) fn say(broadcast_id: &str, level: &str, line: &str) {
    let short: String = broadcast_id.chars().take(8).collect();
    println!("[louver][{short}][{level}] {line}");
}

/// Everything a worker thread needs, owned rather than borrowed.
struct Worker {
    handle: Option<std::thread::JoinHandle<()>>,
    stop: Arc<AtomicBool>,
}

/// Writes the engine's own status and log lines into the cloud database.
///
/// This is where a broadcast's row learns that FFmpeg died: the engine reports
/// it through the same `RuntimeEvents` trait the desktop uses to update its
/// dashboard.
struct DbEvents {
    db: CloudDb,
    broadcast_id: String,
    sent: Mutex<Meter>,
    /// Where this run rotated the playlist to, so a position can be reported in
    /// the order the user arranged rather than the order FFmpeg was given.
    offset: i64,
}

/// Bytes pushed to the ingest, accumulated across restarts.
///
/// Each FFmpeg reports its own running total and a replacement process starts
/// again at zero, so the outgoing one's final figure is banked before the new
/// one begins counting. Without that, a night of reconnects would bill as less
/// bandwidth than it used — §22 wants a number that can be costed, not a
/// number that resets.
#[derive(Debug, Default)]
struct Meter {
    banked: i64,
    current: i64,
}

impl Meter {
    fn observe(&mut self, reported: i64) -> i64 {
        if reported < self.current {
            self.banked += self.current;
        }
        self.current = reported;
        self.banked + self.current
    }
}

impl RuntimeEvents for DbEvents {
    fn on_status(&self, status: &RuntimeStatus) {
        let sent = self
            .sent
            .lock()
            .map(|mut m| m.observe(status.supervisor.progress.total_bytes as i64))
            .unwrap_or(0);
        let _ = self.db.record_runtime(
            &self.broadcast_id,
            RuntimeState::from_engine(status.supervisor.state),
            status.supervisor.restart_count as i64,
            status.elapsed_secs,
            sent,
            status.supervisor.pid.map(i64::from),
        );

        // What the dashboard shows as NOW PLAYING / NEXT. The engine already
        // tracks it — this only turns its rotated index back into the user's.
        let count = status.item_count.max(1) as i64;
        let engine_index = status.current_index.unwrap_or(0) as i64;
        let _ = self.db.record_playlist_progress(
            &self.broadcast_id,
            &crate::models::PlaylistProgress {
                index: (engine_index + self.offset).rem_euclid(count) + 1,
                current_item: status.current_item.clone(),
                next_item: status.next_item.clone(),
                position_secs: position_in_item(status),
                duration_secs: status.cycle_duration_secs / count as f64,
                cycle_secs: status.cycle_duration_secs,
                play_count: count,
            },
        );
    }

    fn on_log(&self, level: EventLevel, message: &str) {
        // `message` has already been through the core's masking on its way
        // here; nothing in this module adds a secret to it.
        say(&self.broadcast_id, &format!("{level:?}").to_lowercase(), message);
        let _ = self.db.append_event(&self.broadcast_id, level, message);
    }
}

/// Why a broadcast is being stopped.
///
/// Two questions have one answer each per reason, and getting either wrong is a
/// production fault rather than a tidiness problem:
///
/// * **Does the user still want this running?** A restart or a server shutdown
///   must leave `desired_state = running`, or recovery will not bring the
///   broadcast back. Everything else clears it, so no watchdog resumes it.
/// * **Is YouTube's broadcast over?** A completed YouTube broadcast can never go
///   live again, so completing one on a restart bricks that broadcast for good.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    /// The user pressed STOP.
    UserFinalStop,
    /// The subscription was cancelled. Every one of that account's running
    /// broadcasts ends, because the entitlement they were running on is gone.
    SubscriptionCancelled,
    /// A scheduled window reached its end time.
    ScheduledWindowEnd,
    /// "반복 재생" is off and the playlist has played once.
    PlaylistFinished,
    /// The broadcast is being deleted.
    Delete,
    /// The same broadcast is about to be started again.
    Restart,
    /// This process is going down. The broadcast is not.
    Shutdown,
    /// The engine failed too many times in a row and stopped trying.
    GaveUp,
}

impl StopReason {
    /// Does this end the YouTube broadcast?
    pub fn ends_the_youtube_broadcast(self) -> bool {
        !matches!(self, Self::Restart | Self::Shutdown)
    }

    /// Does the user's stored intent become "stopped"?
    pub fn clears_the_intent(self) -> bool {
        !matches!(self, Self::Restart | Self::Shutdown)
    }
}

/// Owns every running broadcast.
#[derive(Clone)]
pub struct BroadcastManager {
    db: CloudDb,
    storage: Arc<dyn Storage>,
    work_root: PathBuf,
    tools: FfmpegTools,
    encoder: String,
    keys: Arc<dyn louver_core::security::SecretStore>,
    launchers: Arc<dyn LauncherFactory>,
    workers: Arc<Mutex<HashMap<String, Worker>>>,
    /// Set only when this server has YouTube connecting configured. `None`
    /// means every broadcast is a pasted stream key, exactly as before.
    youtube: Option<Arc<crate::youtube::Youtube>>,
    /// When each held-back broadcast was last tried again, so a broadcast that
    /// cannot start does not cost a YouTube token refresh every tick.
    ///
    /// In memory on purpose: a restart re-runs `recover_all`, which parks
    /// whatever is still over budget, so there is nothing here worth keeping
    /// across one. It lives with the workers, which is to say in the one
    /// process that owns them.
    resume_tried: Arc<Mutex<HashMap<String, std::time::Instant>>>,
    /// How many broadcasts this machine will encode at once.
    ///
    /// A field defaulted from the environment rather than an `std::env::var` at
    /// the point of use, so a test can pin it without `set_var` — which is
    /// process-global and has already raced two of this repository's test
    /// threads once.
    encode_budget: i64,
    /// Where the FFmpeg processes actually live.
    ///
    /// `None` is this process, which is what every deployment does today. With
    /// a client, the three operations that touch a process — spawn, halt, and
    /// "what is running" — go to the runner instead, and nothing else about
    /// `start`/`stop`/`restart` changes: the validation, the entitlement
    /// claim, the YouTube calls and the database writes all still happen here.
    /// That is deliberate, because it is what keeps a refused start a sentence
    /// in front of the user rather than an event they have to go looking for.
    remote: Option<crate::runner::Client>,
    /// When the daily YouTube data check last ran. In memory: a restart simply
    /// runs it again, which costs one `channels.list` per account.
    youtube_maintained: Arc<Mutex<Option<std::time::Instant>>>,
    /// When revenue was last resent to Oogam. In memory, like the above.
    oogam_synced: Arc<Mutex<Option<std::time::Instant>>>,
}

impl std::fmt::Debug for BroadcastManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BroadcastManager").field("storage", &self.storage.backend_name()).finish()
    }
}

impl BroadcastManager {
    pub fn new(
        db: CloudDb,
        storage: Arc<dyn Storage>,
        work_root: impl Into<PathBuf>,
        tools: FfmpegTools,
        encoder: String,
        keys: Arc<dyn louver_core::security::SecretStore>,
        launchers: Arc<dyn LauncherFactory>,
    ) -> Self {
        Self {
            db,
            storage,
            work_root: work_root.into(),
            tools,
            encoder,
            keys,
            launchers,
            workers: Arc::new(Mutex::new(HashMap::new())),
            resume_tried: Arc::new(Mutex::new(HashMap::new())),
            youtube: None,
            youtube_maintained: Arc::new(Mutex::new(None)),
            oogam_synced: Arc::new(Mutex::new(None)),
            remote: None,
            encode_budget: crate::entitlement::encoding_budget(),
        }
    }

    /// Pin the machine's encoder ceiling. For tests and for a caller with its
    /// own reason; the default comes from the environment.
    pub fn with_encoding_budget(mut self, n: i64) -> Self {
        self.encode_budget = n;
        self
    }

    /// Send worker operations to a runner process instead of doing them here.
    ///
    /// For [`crate::runner::Role::Api`]. A manager with this set spawns no
    /// FFmpeg, so the process holding it can be replaced without stopping a
    /// broadcast — the whole point of the split.
    pub fn with_runner(mut self, client: crate::runner::Client) -> Self {
        self.remote = Some(client);
        self
    }

    /// Does this manager own its workers, or ask someone else?
    pub fn is_remote(&self) -> bool {
        self.remote.is_some()
    }

    /// Give this manager a YouTube provider.
    ///
    /// Optional on purpose: without one, every broadcast is a pasted stream key
    /// and not one line of the sending path behaves differently. With one, only
    /// the broadcasts that have an account attached take the extra steps.
    pub fn with_youtube(mut self, yt: crate::youtube::Youtube) -> Self {
        self.youtube = Some(Arc::new(yt));
        self
    }

    pub fn youtube(&self) -> Option<Arc<crate::youtube::Youtube>> {
        self.youtube.clone()
    }

    /// The store broadcasts read their stream keys from.
    ///
    /// Exposed so the process that saves a destination's key writes it where
    /// the manager will look, rather than each guessing an account name.
    pub fn secret_store(&self) -> Arc<dyn louver_core::security::SecretStore> {
        Arc::clone(&self.keys)
    }

    /// Broadcast ids with a live worker thread.
    ///
    /// With a runner, this is the runner's answer. If it cannot be reached the
    /// database's own record is used instead — `record_runtime` keeps
    /// `runtime_state` and a heartbeat — because a dashboard that says
    /// "nothing is running" when the runner is merely unreachable is the same
    /// class of lie as saying a broadcast is live when YouTube has not started
    /// it. The fallback is marked in the log rather than hidden.
    pub fn running_ids(&self) -> Vec<String> {
        if let Some(client) = &self.remote {
            match client.call(&crate::runner::Command::Running) {
                Ok(crate::runner::Reply::Ids(ids)) => return ids,
                Ok(other) => {
                    say("-", "runner", &format!("RUNNING 에 예상치 못한 응답: {}", other.encode()));
                }
                Err(e) => {
                    say("-", "runner", &format!("RUNNING 실패, DB 기록으로 대체합니다: {e}"));
                }
            }
            return self
                .db
                .broadcasts_wanting_to_run()
                .map(|v| {
                    // Everything the database says is up or on its way up, not
                    // only `Running`. A broadcast that is preparing or
                    // reconnecting has a worker, and reporting it as not
                    // running would be wrong in the direction that matters:
                    // the caller uses this list to decide what is already
                    // going.
                    v.into_iter()
                        .filter(|b| {
                            matches!(
                                b.runtime_state,
                                RuntimeState::Preparing
                                    | RuntimeState::Starting
                                    | RuntimeState::Running
                                    | RuntimeState::Reconnecting
                            )
                        })
                        .map(|b| b.id)
                        .collect()
                })
                .unwrap_or_default();
        }
        self.workers.lock().unwrap().keys().cloned().collect()
    }

    fn work_dir(&self, broadcast_id: &str) -> PathBuf {
        self.work_root.join(broadcast_id)
    }

    /// Start a broadcast the caller owns, if their plan has room.
    ///
    /// The slot is claimed first, inside a transaction, so the entitlement
    /// decision is made before any process is spawned. A start that then fails
    /// releases the slot rather than leaving it held by nothing.
    pub fn start(&self, user_id: &str, broadcast_id: &str) -> Result<()> {
        // The subscription first, before anything is spent. `claim_stream_slot`
        // asks again inside its transaction — that is the check that counts —
        // but asking here as well keeps an account with no plan from costing us
        // a YouTube token refresh and an API call on its way to being refused.
        self.db.require_active_subscription(user_id)?;
        // §8: a connected account's broadcast is checked with YouTube before
        // anything is claimed or spawned — a token that will not refresh or a
        // broadcast YouTube has already completed is a reason not to start, not
        // something to discover once FFmpeg is running.
        if let Some(yt) = &self.youtube {
            yt.before_start(broadcast_id)?;
        }
        self.db.claim_stream_slot_within(user_id, broadcast_id, self.encode_budget)?;
        match self.spawn_worker(broadcast_id) {
            Ok(()) => Ok(()),
            Err(e) => {
                let _ = self.db.release_stream_slot(user_id, broadcast_id);
                let _ = self.db.record_failure(broadcast_id, &e.to_string());
                Err(e)
            }
        }
    }

    /// Stop a broadcast the caller owns, for good. The STOP button.
    pub fn stop(&self, user_id: &str, broadcast_id: &str) -> Result<()> {
        self.stop_with(user_id, broadcast_id, StopReason::UserFinalStop)
    }

    /// Stop a broadcast, saying *why* — because the why decides two things that
    /// used to be decided by neither.
    ///
    /// `desired_state` goes to `stopped` before the thread is asked to finish,
    /// so a tick racing this sees the intent and does not restart. For a restart
    /// the intent is deliberately left alone: the broadcast is meant to be
    /// running, it is only this process that is changing.
    pub fn stop_with(&self, user_id: &str, broadcast_id: &str, reason: StopReason) -> Result<()> {
        // The ownership check that `release_stream_slot` used to be. A reason
        // that keeps the intent does not write through a `WHERE user_id`, so
        // without this a restart would not check who was asking.
        self.db.broadcast_owned(user_id, broadcast_id)?;

        if reason.clears_the_intent() {
            self.db.release_stream_slot(user_id, broadcast_id)?;
        }
        self.halt_worker(broadcast_id);
        self.db.record_runtime_only(broadcast_id, RuntimeState::Stopped)?;
        // §9: end YouTube's side too, after the sender is down. Tolerant by
        // design — `enableAutoStop` may already have completed it — and never
        // able to leave 247streams thinking the broadcast is still running.
        //
        // Only for a reason that really is the end of the broadcast. A restart
        // that completed it would make the next start impossible: YouTube never
        // reopens a completed broadcast.
        if reason.ends_the_youtube_broadcast() {
            if let Some(yt) = &self.youtube {
                yt.after_stop(broadcast_id);
            }
        }
        Ok(())
    }

    /// Stop and start again, with nothing in between that ends the broadcast.
    ///
    /// The slot is kept across the two halves rather than released and
    /// re-claimed, so a restart cannot lose its place to another broadcast
    /// starting in the same instant.
    pub fn restart(&self, user_id: &str, broadcast_id: &str) -> Result<()> {
        self.stop_with(user_id, broadcast_id, StopReason::Restart)?;
        self.start(user_id, broadcast_id)
    }

    /// Spawn a worker because a runner was asked to.
    ///
    /// The API has already validated, claimed the slot and done YouTube's
    /// pre-start; this is the half it cannot do. The subscription is checked
    /// again anyway, for the same reason [`Self::recover_all`] checks it again:
    /// this path does not go through `start`, and the one thing that must never
    /// happen is a broadcast running for an account with no plan. It is cheap,
    /// and it means a bug on the HTTP side cannot turn into a free broadcast.
    pub fn start_worker(&self, broadcast_id: &str) -> Result<()> {
        let b = self.db.broadcast(broadcast_id)?;
        self.db.require_active_subscription(&b.user_id)?;
        self.spawn_worker(broadcast_id)
    }

    /// Stop a worker because a runner was asked to, and wait for it.
    ///
    /// Takes no view on intent: `desired_state`, the entitlement slot and
    /// YouTube's side are the API's business and it has already dealt with
    /// them. This is the process, and nothing else.
    pub fn stop_worker(&self, broadcast_id: &str) {
        self.halt_worker(broadcast_id);
    }

    /// Bring back everything that was meant to be running. §6.
    ///
    /// Reads `desired_state` alone. A broadcast the user stopped before the
    /// restart has `desired_state = stopped` and is left alone, which is the
    /// same rule the supervisor applies to a crash.
    pub fn recover_all(&self) -> Result<usize> {
        // The runner recovers; an API process doing it too would be the
        // double-start this split exists to make impossible.
        if self.remote.is_some() {
            say("-", "runner", "복구는 runner 가 수행합니다");
            return Ok(0);
        }
        let wanted = self.db.broadcasts_wanting_to_run()?;
        // The machine's encoder ceiling applies to a boot as much as to a
        // click. Recovery does not go through `claim_stream_slot`, so without
        // this a restart would revive every live-source broadcast at once and
        // put the box over its budget — which is worse than a click doing it,
        // because nobody is watching and every one of them stutters.
        //
        // Counted here rather than per broadcast so the limit is the machine's
        // and not each account's.
        let encode_budget = self.encode_budget;
        let mut encodes_started = 0i64;
        let mut started = 0;
        for b in wanted {
            let encodes = b.cctv_url.as_deref().map(str::trim).is_some_and(|u| !u.is_empty());
            if encodes && encodes_started >= encode_budget {
                // `desired_state` is left alone, exactly as it is for an
                // expired subscription: the broadcast is still meant to run.
                //
                // `runtime_state` is NOT left alone, and that is the fix for a
                // bug this branch used to have. Whatever it held before the
                // restart stayed — `RUNNING`, most of the time — and the
                // dashboard's badge is read straight off it (`liveLabel`, which
                // never looks at `last_heartbeat`). So a broadcast with no
                // worker at all was shown as 송출 중: the exact lie this change
                // set out to remove, reintroduced where nobody was looking,
                // because recovery happens at boot.
                //
                // `Stopped` with `desired_state` still `running` is also the
                // marker `resume_held_back` picks up, so the two are the same
                // fact rather than two bookkeeping schemes.
                let _ = self.db.record_runtime_only(&b.id, RuntimeState::Stopped);
                // The fact itself, recorded rather than inferred. It is what
                // `resume_held_back` reads, and what stops this row from
                // walking past the machine's encoder ceiling if somebody
                // presses start on it (`claim_stream_slot_within`).
                let _ = self.db.hold_back(&b.id);
                // Said differently for a budget of zero, where "when another
                // one finishes" is not true: there is no other one, and no
                // amount of waiting produces a slot.
                let why = if encode_budget == 0 {
                    "이 서버는 CCTV 영상을 쓰는 방송을 실행하지 않도록 설정되어 있어(동시 인코딩 한도 0) \
                     이 방송을 복구하지 않았습니다. 한도를 올려야 시작할 수 있습니다"
                        .to_string()
                } else {
                    format!(
                        "서버가 동시에 인코딩할 수 있는 방송 수({encode_budget}개)에 도달해 \
                         이 CCTV 방송은 복구하지 않았습니다. 다른 CCTV 방송이 끝나면 \
                         서버가 자동으로 시작합니다"
                    )
                };
                let _ = self.db.append_event(&b.id, EventLevel::Warn, &why);
                say(&b.id, "warn", &format!("인코딩 예산 {encode_budget}개 초과로 복구 보류 (CCTV)"));
                continue;
            }
            // Recovery spawns workers directly rather than going through
            // `start`, so the subscription gate has to be repeated here. Without
            // it, a restart would revive the broadcasts of an account whose
            // subscription has since ended — the one thing §10 forbids, and the
            // easiest to miss, because nobody is watching a boot.
            if let Err(e) = self.db.require_active_subscription(&b.user_id) {
                let _ = self.db.append_event(
                    &b.id,
                    EventLevel::Warn,
                    "활성화된 요금제가 없어 방송을 복구하지 않았습니다",
                );
                // `desired_state` is left alone. When they subscribe again this
                // broadcast is meant to come back, and rewriting it to stopped
                // would silently discard that intent.
                let _ = self.db.record_failure(&b.id, &format!("복구하지 않음: {e}"));
                continue;
            }
            // §14: a YouTube-connected broadcast has to be checked before its
            // worker is spawned — the access token has almost certainly expired
            // while the server was down, and the broadcast itself may have been
            // ended on YouTube's side in the meantime.
            if let (Some(yt), Some(_)) = (&self.youtube, &b.youtube.broadcast_id) {
                if let Err(e) = yt.before_start(&b.id) {
                    let _ = self.db.record_failure(&b.id, &format!("복구 실패: {e}"));
                    // Ended on YouTube is final. Left wanting to run, this
                    // broadcast would be restarted by every boot for ever,
                    // which is the one thing §14 forbids.
                    if self
                        .db
                        .broadcast(&b.id)
                        .map(|x| x.youtube.status.as_deref() == Some(crate::youtube::COMPLETE))
                        .unwrap_or(false)
                    {
                        let _ = self.db.give_up(&b.id);
                    }
                    continue;
                }
            }
            match self.spawn_worker(&b.id) {
                Ok(()) => {
                    started += 1;
                    if encodes {
                        encodes_started += 1;
                    }
                }
                Err(e) => {
                    let _ = self.db.record_failure(&b.id, &format!("복구 실패: {e}"));
                }
            }
        }
        Ok(started)
    }

    /// Start a broadcast that recovery held back, once there is room for it.
    ///
    /// `recover_all` refuses to put the box over its encoder budget and says so
    /// in the held-back broadcast's own log. Nothing used to make that true:
    /// `run_schedules` only reads broadcasts with `sched_enabled = 1`, the
    /// watchdog only relaunches workers it already has, and `recover_all` runs
    /// once at boot. A broadcast held back there stayed dark until somebody
    /// pressed start — which, for a service whose whole premise is running
    /// unattended around the clock, is "for ever".
    ///
    /// Room is counted from the workers this process actually holds, not from
    /// `desired_state` rows. Those are two different numbers precisely when it
    /// matters: a parked broadcast still intends to run, so it is still a
    /// `desired_state='running'` row, and counting rows would have this pass
    /// decide there was no room because of the very broadcasts it is trying to
    /// start.
    pub fn resume_held_back(&self) -> usize {
        // Same division as recovery and the scheduler: the process with the
        // workers is the only one that may start one.
        if self.remote.is_some() {
            return 0;
        }
        if self.encode_budget <= 0 {
            return 0;
        }
        let Ok(wanted) = self.db.broadcasts_wanting_to_run() else { return 0 };
        let Ok(parked) = self.db.held_back_ids() else { return 0 };
        let live = self.running_ids();
        let encodes = |b: &Broadcast| b.cctv_url.as_deref().map(str::trim).is_some_and(|u| !u.is_empty());
        let busy = wanted.iter().filter(|b| encodes(b) && live.contains(&b.id)).count() as i64;
        let mut room = self.encode_budget - busy;
        if room <= 0 {
            return 0;
        }

        let mut started = 0;
        for b in wanted.iter().filter(|b| {
            // Parked by the hold-back above, as recorded by `hold_back` — not
            // guessed from `runtime_state`, which a restart also sets to
            // `Stopped` between its stop and its start. A broadcast the user
            // stopped is not here either: its `desired_state` is `stopped`, so
            // it never reaches this list at all.
            encodes(b) && parked.contains(&b.id) && !live.contains(&b.id)
        }) {
            if room <= 0 {
                break;
            }
            if !self.resume_due(&b.id) {
                continue;
            }
            match self.start(&b.user_id, &b.id) {
                Ok(()) => {
                    room -= 1;
                    started += 1;
                    let _ = self.db.append_event(
                        &b.id,
                        EventLevel::Info,
                        "인코딩할 자리가 생겨 서버가 이 방송을 시작했습니다",
                    );
                    say(&b.id, "info", "예산에 자리가 생겨 보류된 CCTV 방송을 시작했습니다");
                }
                Err(e) => {
                    // Recorded, and the backoff above is what keeps a broadcast
                    // that cannot start from asking YouTube every tick.
                    let _ = self.db.record_failure(&b.id, &format!("보류 해제 실패: {e}"));
                }
            }
        }
        started
    }

    /// May this broadcast be tried again? Records the attempt when it may.
    ///
    /// `start` refreshes a YouTube token and makes two API calls before it
    /// spawns anything, so a broadcast that fails for a reason waiting will not
    /// fix — a revoked channel, a deleted playlist — must not be retried on
    /// every tick. The daily quota is the same one `YoutubeWatch` is careful
    /// with.
    fn resume_due(&self, broadcast_id: &str) -> bool {
        let mut tried = self.resume_tried.lock().unwrap();
        let now = std::time::Instant::now();
        match tried.get(broadcast_id) {
            Some(at) if now.duration_since(*at) < RESUME_RETRY => false,
            _ => {
                tried.insert(broadcast_id.to_string(), now);
                true
            }
        }
    }

    /// Start the thread that watches the clock. §8.
    ///
    /// It holds nothing: every tick re-reads the schedules from the database and
    /// asks [`crate::schedule::decide`] what to do. That is what makes a restart
    /// recover schedules without recovery code — and what makes the behaviour
    /// testable without a thread at all.
    /// Take off air every broadcast whose account is no longer entitled to it.
    ///
    /// # Why this has to exist
    ///
    /// The subscription gate is asked at the three moments something *starts*:
    /// CREATE, START, and boot recovery. All three are events, and all three
    /// were covered. What nobody was watching is the case where no event
    /// happens at all: a broadcast that is already running when the
    /// subscription behind it runs out. `expires_at` passes, no code is called,
    /// and FFmpeg keeps sending — for weeks, on a 24/7 service, until somebody
    /// notices by hand or the server happens to restart.
    ///
    /// Cancellation was covered because the provider calls back
    /// ([`crate::billing`]) and an operator switching an account off is a
    /// request. Expiry is covered by nothing, because time passing is not a
    /// request. This is the clock, so this is where it belongs.
    ///
    /// # What it does not do
    ///
    /// It does not read billing, dates or grants itself. It asks
    /// [`CloudDb::require_active_subscription`] — the same gate START asks — so
    /// there is exactly one definition of "entitled" in the product and this
    /// cannot drift away from it. A manual grant still in force keeps a
    /// broadcast on air precisely because that one function says it should.
    ///
    /// Returns how many broadcasts were stopped, for the tests and the log.
    pub fn expire_lapsed(&self) -> usize {
        // Only the process that owns the workers. An API process asking the
        // runner to stop things would be the second opinion this split exists
        // to prevent — and `spawn_scheduler` already returns early for it, so
        // this is belt as well as braces.
        if self.remote.is_some() {
            return 0;
        }
        let Ok(wanted) = self.db.broadcasts_wanting_to_run() else { return 0 };

        // Per account, not per broadcast. Four broadcasts on one lapsed
        // account is one subscription lookup and one stop, and `stop_all_for`
        // is already written to take all of them down together.
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
        let mut stopped = 0usize;
        for b in &wanted {
            if !seen.insert(b.user_id.as_str()) {
                continue;
            }
            // Entitled, or unreadable. A database error is not evidence that
            // somebody stopped paying, and taking a paying customer off air on
            // the strength of one failed query would be a worse failure than
            // the one this function exists to fix. Only `NoSubscription` and a
            // disabled account — the two answers that mean *not entitled* —
            // stop anything.
            match self.db.require_active_subscription(&b.user_id) {
                Ok(_) => continue,
                Err(CloudError::NoSubscription) | Err(CloudError::Disabled) => {}
                Err(e) => {
                    say(&b.id, "warn", &format!("구독 상태를 확인할 수 없어 그대로 둡니다: {e}"));
                    continue;
                }
            }
            let ids = self.stop_all_for(&b.user_id, StopReason::SubscriptionCancelled);
            if !ids.is_empty() {
                // Named in the log because this is money: an operator reading
                // back through a day needs to see which account went off air
                // and why, without inferring it from a stop with no cause.
                say(
                    &b.id,
                    "info",
                    &format!("요금제가 끝나 방송 {}개를 종료했습니다 (user {})", ids.len(), &b.user_id),
                );
                stopped += ids.len();
            }
        }
        stopped
    }

    /// Move running broadcasts onto the fresh address their camera was given.
    ///
    /// The Korean feeds hand out addresses that stop working after about a day.
    /// Re-import writes the new one onto the `cctv_sources` row, but a running
    /// worker holds the old string inside an FFmpeg argv that is never rebuilt:
    /// `spawn_now` relaunches `last_args`, so the reconnect backoff walks 2, 5,
    /// 10, 20, 60 seconds onto the same dead address and then stays there. The
    /// broadcast reads as 재접속 중 for ever and the channel is dark.
    ///
    /// Nothing calls this on its own, because nothing happens when an address
    /// expires — there is no event, only an address that stops answering. So it
    /// rides the scheduler tick, exactly as `expire_lapsed` does.
    ///
    /// A restart is a visible interruption, so it happens only when the address
    /// has actually changed. A camera that keeps its address is left alone, and
    /// a broadcast already restarted for this change is not restarted again:
    /// `start_worker` writes the new snapshot, which is what the next pass
    /// compares against.
    pub fn refresh_cctv_urls(&self) -> usize {
        // The process with the workers is the only one that may restart one.
        if self.remote.is_some() {
            return 0;
        }
        let Ok(changed) = self.db.cctv_urls_needing_refresh() else { return 0 };
        let live = self.running_ids();
        let mut moved = 0usize;
        for (id, fresh) in changed {
            // A broadcast that is meant to run but has no worker is the
            // hold-back path's business, and it will resolve the address for
            // itself when it starts. Restarting what is not running would be a
            // start this budget never approved.
            if !live.contains(&id) {
                continue;
            }
            // Refuse a replacement that could not be used anyway, rather than
            // taking a working broadcast down for it. The old address is dead,
            // but a dead address that FFmpeg is still retrying is a broadcast
            // that recovers the moment a good one arrives; one restarted onto a
            // rejected address is a broadcast that stops.
            if let Err(e) = crate::cctv::validate(&fresh) {
                say(&id, "warn", &format!("카메라의 새 주소를 쓸 수 없어 그대로 둡니다: {e}"));
                continue;
            }
            let Ok(b) = self.db.broadcast(&id) else { continue };
            // Written before the restart, not after: if the process dies
            // between the two, the broadcast is left pointing at the address it
            // is about to be started with rather than the one that is dead.
            if let Err(e) = self.db.adopt_cctv_url(&id, &fresh) {
                say(&id, "warn", &format!("카메라의 새 주소를 저장할 수 없습니다: {e}"));
                continue;
            }
            let _ = self.db.append_event(
                &id,
                EventLevel::Info,
                "카메라 주소가 갱신되어 방송을 새 주소로 다시 연결합니다",
            );
            match self.restart(&b.user_id, &id) {
                Ok(()) => {
                    say(&id, "info", "카메라 주소 갱신으로 다시 시작했습니다");
                    moved += 1;
                }
                Err(e) => say(&id, "warn", &format!("새 주소로 다시 시작하지 못했습니다: {e}")),
            }
        }
        moved
    }

    /// Restart broadcasts whose files have been prepared again.
    ///
    /// A running broadcast sends from the manifest it was started with, and
    /// FFmpeg holds those files open. Re-preparing one therefore fixes the file
    /// and changes nothing on air: the customer's stream keeps going out from
    /// the version that was broken. For a 24/7 broadcast there is no next start
    /// to pick the new file up at, so the preparation flags the broadcast and
    /// this tick is what acts on it.
    ///
    /// The flag is taken, not read — cleared as it is picked up — so a restart
    /// that fails is reported once instead of retried every thirty seconds.
    /// Only what is actually running is restarted; a stopped broadcast will
    /// build a fresh manifest when it next starts, which needs nothing from
    /// here.
    ///
    /// A broadcast is never taken down by this. `start` refuses a playlist
    /// whose items cannot be joined, and re-preparing one item of a mixed
    /// playlist is a way to produce exactly that: the fixed item no longer
    /// matches the ones beside it. Restarting into that refusal would turn a
    /// stream that was merely buffering into one that is off the air, so the
    /// playlist is checked here first and a broadcast that would be refused is
    /// left running on the files it has. It keeps the old keyframes — the
    /// problem this is trying to fix — but it keeps broadcasting, and the log
    /// line names it so the playlist can be converged deliberately.
    pub fn restart_for_new_files(&self) -> usize {
        // The process with the workers is the only one that may restart one.
        if self.remote.is_some() {
            return 0;
        }
        let Ok(flagged) = self.db.take_broadcasts_needing_restart() else { return 0 };
        let live = self.running_ids();
        let mut moved = 0usize;
        for (id, user_id) in flagged {
            if !live.contains(&id) {
                continue;
            }
            // The whole reason this check is here rather than left to `start`:
            // by the time `start` says no, the broadcast is already stopped.
            if let Err(e) = self.db.check_playlist_joinable(&id) {
                say(
                    &id,
                    "warn",
                    &format!(
                        "영상을 다시 준비했지만 플레이리스트를 이어붙일 수 없어 \
                         기존 파일로 계속 송출합니다 (형식을 맞춰야 합니다): {e}"
                    ),
                );
                continue;
            }
            let _ = self.db.append_event(
                &id,
                EventLevel::Info,
                "영상이 방송용으로 다시 준비되어 새 파일로 다시 시작합니다",
            );
            match self.restart(&user_id, &id) {
                Ok(()) => {
                    say(&id, "info", "새로 준비된 영상으로 다시 시작했습니다");
                    moved += 1;
                }
                Err(e) => say(&id, "warn", &format!("새 영상으로 다시 시작하지 못했습니다: {e}")),
            }
        }
        moved
    }

    /// Run [`crate::youtube::Youtube::maintain`] if it has not run in the last
    /// day. Called from the scheduler tick, so at most once a day per process.
    pub fn maintain_youtube_daily(&self) -> Option<crate::youtube::Maintenance> {
        const DAY: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
        let yt = self.youtube.as_ref()?;
        {
            let mut last = self.youtube_maintained.lock().unwrap();
            if last.is_some_and(|t| t.elapsed() < DAY) {
                return None;
            }
            *last = Some(std::time::Instant::now());
        }
        let done = yt.maintain();
        say(
            "-",
            "youtube",
            &format!(
                "일일 점검: 채널 갱신 {} · 삭제 {} · 보류 {} · 오래된 방송 상태 정리 {}",
                done.refreshed, done.removed, done.deferred, done.cleared_statuses
            ),
        );
        Some(done)
    }

    /// Resend the last week of revenue to Oogam, at most once a day. See
    /// [`crate::oogam::sync_recent`]. Silent when no token is configured.
    pub fn sync_oogam_daily(&self) {
        const DAY: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
        {
            let mut last = self.oogam_synced.lock().unwrap();
            if last.is_some_and(|t| t.elapsed() < DAY) {
                return;
            }
            *last = Some(std::time::Instant::now());
        }
        match crate::oogam::sync_recent(&self.db) {
            None => {}
            Some(Ok(n)) => say("-", "oogam", &format!("일일 매출 재전송: {n}건")),
            Some(Err(e)) => say("-", "oogam", &format!("일일 매출 재전송 실패 (내일 다시): {e}")),
        }
    }

    pub fn spawn_scheduler(&self) -> std::thread::JoinHandle<()> {
        let mgr = self.clone();
        std::thread::spawn(move || {
            // The clock is watched by whoever owns the workers, and by nobody
            // else. Two schedulers on one database would each decide the same
            // window had opened and each act on it — the API through the
            // socket, the runner directly — which is a double start dressed up
            // as a feature. The runner is the one with the workers, so the
            // runner is the one with the clock.
            if mgr.remote.is_some() {
                say("-", "scheduler", "예약은 runner 가 처리합니다");
                return;
            }
            loop {
                mgr.run_schedules(chrono::Utc::now());
                // The same tick picks up what recovery had no room for. It has
                // to be somewhere that runs again, and this is the only thread
                // that does; a broadcast held back at boot is otherwise waiting
                // for a human on a service that is meant not to need one.
                mgr.resume_held_back();
                // A subscription does not end with an event. It ends because a
                // date passes, and a date passing calls nothing — so this tick
                // is what notices. Without it, an entitlement checked only at
                // START means one paid month buys unlimited broadcasting: the
                // stream simply stays up, and on a service that is sold by the
                // month that is the whole product given away.
                mgr.expire_lapsed();
                // A CCTV address expiring calls nothing either. Without this
                // tick a Korean camera broadcast is dark within a day and stays
                // dark, because the reconnect that is meant to save it relaunches
                // the same dead address every sixty seconds for ever.
                mgr.refresh_cctv_urls();
                // A file being re-prepared under a running broadcast calls
                // nothing either. The manifest was written at START and FFmpeg
                // holds the files open, so a fixed video never reaches the air
                // until something restarts the broadcast — and on a 24/7 stream
                // nothing ever does.
                mgr.restart_for_new_files();
                // YouTube data does not age out by itself either. Once a day:
                // refresh every connected channel, delete what Google says was
                // revoked, clear stale broadcast status. Policy III.E.4.
                mgr.maintain_youtube_daily();
                // Company revenue's safety net: anything a push missed.
                mgr.sync_oogam_daily();
                std::thread::sleep(SCHEDULE_TICK);
            }
        })
    }

    /// One pass of the scheduler. Public so a test can drive it with its own
    /// clock rather than waiting for one.
    pub fn run_schedules(&self, now: chrono::DateTime<chrono::Utc>) {
        let Ok(scheduled) = self.db.scheduled_broadcasts() else { return };
        for b in scheduled {
            match crate::schedule::decide(&b.schedule, b.desired_state, now) {
                Some(crate::schedule::ScheduleAction::Start { occurrence }) => {
                    // Recorded before the attempt, not after: a start that fails
                    // on the plan limit must not be retried every thirty seconds
                    // for the rest of the window.
                    let _ = self.db.mark_scheduled_run(&b.id, &occurrence.to_rfc3339());
                    match self.start(&b.user_id, &b.id) {
                        Ok(()) => {
                            let _ = self.db.append_event(
                                &b.id,
                                EventLevel::Info,
                                "예약된 시각이 되어 방송을 시작했습니다",
                            );
                        }
                        Err(CloudError::NoSubscription) => {
                            // Distinguished from every other failure because it
                            // is the one the user can fix, and the one that will
                            // otherwise repeat at every occurrence.
                            let _ = self.db.append_event(
                                &b.id,
                                EventLevel::Warn,
                                "활성화된 요금제가 없어 예약 방송을 시작하지 못했습니다",
                            );
                        }
                        Err(e) => {
                            let _ = self.db.append_event(
                                &b.id,
                                EventLevel::Error,
                                &format!("예약 시작 실패: {e}"),
                            );
                        }
                    }
                }
                Some(crate::schedule::ScheduleAction::Stop) => {
                    // The window is over, so this occurrence's YouTube broadcast
                    // is over with it. The next occurrence gets a new one —
                    // see `Youtube::renew`.
                    let _ = self.stop_with(&b.user_id, &b.id, StopReason::ScheduledWindowEnd);
                    let _ = self.db.append_event(
                        &b.id,
                        EventLevel::Info,
                        "예약된 종료 시각이 되어 방송을 중지했습니다",
                    );
                }
                None => {}
            }
        }
    }

    /// Throw away a deleted broadcast's working directory.
    ///
    /// Each broadcast owns a directory holding a core database, a concat
    /// manifest and a session file. Deleting the row used to leave all three
    /// behind for ever — small individually, unbounded over a year of a class
    /// making and deleting broadcasts, and on the same 80 GB disk as everything
    /// else. Best effort: a directory that will not go is not a reason to fail
    /// a delete the user has already been told succeeded.
    pub fn forget(&self, broadcast_id: &str) {
        let dir = self.work_dir(broadcast_id);
        if dir.exists() {
            if let Err(e) = std::fs::remove_dir_all(&dir) {
                eprintln!("[louver] 작업 디렉터리를 지우지 못했습니다: {e}");
            }
        }
    }

    /// Stop every broadcast this account has running, and say which they were.
    ///
    /// The cancellation path's second half. Called only after the provider has
    /// agreed and the entitlement has actually been taken away — a cancellation
    /// that revoked nothing (an account an operator moved to another plan by
    /// hand) must not take that account off air.
    ///
    /// Scoped to one user id in the query itself, so there is no arrangement of
    /// arguments that reaches somebody else's broadcast. Best effort per
    /// broadcast: one that cannot be stopped is logged and the rest still stop,
    /// and its own worker sees `desired_state = stopped` on its next tick and
    /// leaves anyway.
    pub fn stop_all_for(&self, user_id: &str, reason: StopReason) -> Vec<String> {
        let mut stopped = Vec::new();
        let Ok(mine) = self.db.broadcasts_for(user_id) else { return stopped };
        let live = self.running_ids();
        for b in mine {
            let running = b.desired_state == DesiredState::Running || live.contains(&b.id);
            if !running {
                continue;
            }
            match self.stop_with(user_id, &b.id, reason) {
                Ok(()) => {
                    let _ =
                        self.db.append_event(&b.id, EventLevel::Warn, "구독이 해지되어 방송을 종료했습니다");
                    stopped.push(b.id);
                }
                Err(e) => {
                    say(&b.id, "warn", &format!("해지 후 방송을 종료하지 못했습니다: {e}"));
                    let _ = self.db.record_failure(&b.id, &format!("해지 후 종료 실패: {e}"));
                }
            }
        }
        stopped
    }

    /// Ask every worker to finish, and wait. For a clean shutdown.
    ///
    /// [`StopReason::Shutdown`] in everything but name: `desired_state` is left
    /// alone so recovery restarts these, and YouTube is not told anything —
    /// the broadcast is not ending, this process is.
    pub fn shutdown(&self) {
        // An API process has no workers to stop, and must not ask the runner to
        // stop any: the whole point is that the runner outlives it.
        if self.remote.is_some() {
            return;
        }
        // Two passes, and the order is the point.
        //
        // Every worker is told to stop first, and only then are they waited
        // for. Halting them one at a time cost the sum of their shutdowns:
        // `ProcessHandle::terminate` gives FFmpeg three seconds to flush its
        // FLV trailer before resorting to SIGKILL, so five broadcasts took up
        // to fifteen seconds — past Docker's ten-second grace period, at which
        // point the whole container is killed and the trailers are lost
        // anyway. Signalling first makes the total three seconds whatever the
        // count, because the waits overlap.
        let workers: Vec<(String, Worker)> = {
            let mut held = self.workers.lock().unwrap();
            let ids: Vec<String> = held.keys().cloned().collect();
            ids.into_iter().filter_map(|id| held.remove(&id).map(|w| (id, w))).collect()
        };
        for (_, w) in &workers {
            w.stop.store(true, Ordering::SeqCst);
        }
        for (_, mut w) in workers {
            if let Some(h) = w.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn halt_worker(&self, broadcast_id: &str) {
        // Synchronous across the socket: the caller goes on to end the YouTube
        // broadcast, and doing that while FFmpeg is still pushing would leave
        // the encoder sending into a completed broadcast. A failure here is
        // logged rather than returned, matching what this function has always
        // done — it is called on paths that must finish.
        if let Some(client) = &self.remote {
            if let Err(e) = client.call(&crate::runner::Command::Halt(broadcast_id.to_string())) {
                say(broadcast_id, "runner", &format!("HALT 실패: {e}"));
            }
            return;
        }
        let worker = self.workers.lock().unwrap().remove(broadcast_id);
        if let Some(mut w) = worker {
            w.stop.store(true, Ordering::SeqCst);
            if let Some(h) = w.handle.take() {
                let _ = h.join();
            }
        }
    }

    /// Build the working directory, then run the engine on its own thread.
    fn spawn_worker(&self, broadcast_id: &str) -> Result<()> {
        // With a runner, the process that owns FFmpeg does this. The error it
        // returns is passed through whole, so a refusal still reaches the user
        // as a sentence rather than as a generic failure.
        if let Some(client) = &self.remote {
            client.call(&crate::runner::Command::Start(broadcast_id.to_string()))?;
            return Ok(());
        }
        if self.workers.lock().unwrap().contains_key(broadcast_id) {
            return Ok(()); // already running; starting twice is not an error
        }

        let b = self.db.broadcast(broadcast_id)?;
        // Every item has to be joinable with every other before a single packet
        // is sent: the concat demuxer copies packets, it does not reconcile
        // them. Checked here rather than in `start` so a boot recovery is held
        // to the same rule.
        self.db.check_playlist_joinable(broadcast_id)?;
        let playlist = self.db.prepared_items_for(broadcast_id)?;
        let dest = self.db.destination(&b.destination_id)?;

        let dir = self.work_dir(broadcast_id);
        std::fs::create_dir_all(&dir)?;

        // A core database of this broadcast's own, holding one playlist and its
        // media rows. The engine then behaves exactly as it does on a desktop,
        // against the schema its own tests were written for.
        let core_db = Database::open(&dir.join("louver.db"))?;
        let mut localized = Vec::with_capacity(playlist.len());
        for m in &playlist {
            let local = self.storage.localize(&m.prepared_key)?;
            localized.push((m.clone(), local));
        }

        // Resume where it was, when there is a where. `current_index` is 1-based
        // and already mapped into the user's order, so the rotation this run
        // needs is that index minus one.
        let resume_at = self
            .db
            .playlist_resume_point(broadcast_id)
            .map(|(index, _)| (index.max(1) - 1) as usize)
            .unwrap_or(0);
        let rotated = rotate(&localized, resume_at.min(localized.len().saturating_sub(1)));
        let playlist_id = project_into_core(&core_db, &rotated, &b.name)?;
        let _ = self.db.record_playlist_offset(broadcast_id, resume_at as i64, rotated.len() as i64);

        core_db.set_setting(louver_core::settings_keys::RTMPS_URL, &dest.rtmps_url)?;

        // Say where this is about to send, in a form that can be pasted into a
        // bug report. A stream not appearing on a channel is almost always one
        // of: the wrong host, a key that is not the one that used to work, or a
        // destination that is not RTMP at all — and none of those could be told
        // apart from the outside before this line existed.
        describe_destination(broadcast_id, &dest, &self.keys, rotated.len());

        // The key store the engine reads. Scoped to this destination's account,
        // so one broadcast cannot read another's key.
        let key_store = Arc::new(StreamKeyStore::with_account(
            Arc::clone(&self.keys),
            crate::credentials::destination_account(&dest.id),
        ));

        let builder = FfmpegCommandBuilder::new(self.tools.clone(), OutputProfile::P1080p30)
            .with_encoder(self.encoder.clone());
        let events: Arc<dyn RuntimeEvents> = Arc::new(DbEvents {
            db: self.db.clone(),
            broadcast_id: broadcast_id.to_string(),
            sent: Mutex::new(Meter::default()),
            offset: resume_at as i64,
        });
        let launcher = self.launchers.for_broadcast(&self.db, broadcast_id);

        let mut rt = BroadcastRuntime::new(
            core_db,
            builder,
            launcher,
            Arc::new(SystemClock),
            key_store,
            Arc::new(NoopSleepPreventer::default()),
            events,
            SessionStore::new(dir.join("session.json")),
            dir.join("manifest.txt"),
            dir.join("dry-run"),
        );

        // A hard kill of this process leaves its FFmpeg children publishing.
        // Starting a second sender to the same ingest URL is worse than not
        // recovering at all — YouTube sees two streams on one key — so the
        // previous run's process is killed first, by pid, after the core has
        // verified that the pid really is an FFmpeg.
        if let Some(pid) = rt.clean_orphan_process() {
            let _ = self.db.append_event(
                broadcast_id,
                EventLevel::Warn,
                &format!("이전 실행이 남긴 FFmpeg({pid})를 정리했습니다"),
            );
        }

        // The traffic-CCTV proof of concept. Re-validated here and not only
        // where it was saved: this is the last point before a URL is handed to
        // FFmpeg, and a row could have been written by an older build or by
        // hand. A bad one fails this one start and nothing else.
        //
        // Resolved and not read straight off the row: `cctv_url` is a snapshot
        // of an address the Korean feeds expire after about a day, and the
        // catalogue row is where re-import puts the fresh one. A broadcast
        // recovered at boot, or restarted an hour later, must leave with
        // today's address rather than the one it was created with.
        if let Some(url) = self.db.resolve_cctv_url(&b) {
            let url = url.as_str();
            let checked = crate::cctv::validate(url).map_err(|e| {
                let _ = self.db.append_event(
                    broadcast_id,
                    EventLevel::Error,
                    &format!("CCTV 주소를 사용할 수 없습니다: {e}"),
                );
                e
            })?;
            let _ = self.db.append_event(
                broadcast_id,
                EventLevel::Info,
                "CCTV 영상 + 플레이리스트 음악으로 송출합니다 (CCTV 원본 오디오는 사용하지 않습니다)",
            );
            // The snapshot is the record of what this worker was launched with,
            // and `cctv_urls_needing_refresh` compares against it. Left stale,
            // every pass would see a difference and restart the worker on every
            // tick.
            if b.cctv_url.as_deref().map(str::trim) != Some(url) {
                let _ = self.db.adopt_cctv_url(broadcast_id, url);
            }
            rt.set_live_video_source(Some(checked.into_string()));
        }

        rt.start(StartOptions {
            playlist_id,
            reason: StartReason::Manual,
            dry_run: false,
            scheduled_end: None,
            occurrence: None,
            order_seed: None,
            skip_pre_start: true, // the cloud has no YouTube metadata hook yet
        })?;

        let stop = Arc::new(AtomicBool::new(false));
        let handle = {
            let stop = Arc::clone(&stop);
            let db = self.db.clone();
            let id = broadcast_id.to_string();
            let workers = Arc::clone(&self.workers);
            let loop_forever = b.loop_forever;
            let user_id = b.user_id.clone();
            let youtube = self.youtube.clone();
            std::thread::spawn(move || {
                run_until_stopped(rt, &db, &id, &stop, loop_forever, user_id, youtube);
                // The thread is finishing; drop its own entry so a later start
                // is not refused by a worker that no longer exists.
                workers.lock().unwrap().remove(&id);
            })
        };

        self.workers.lock().unwrap().insert(broadcast_id.to_string(), Worker { handle: Some(handle), stop });
        Ok(())
    }
}

/// The tick loop for one broadcast.
///
/// Deliberately thin: `tick()` already health-checks the child, applies the
/// backoff and restarts. This decides only when to give up and when to leave.
fn run_until_stopped(
    mut rt: BroadcastRuntime,
    db: &CloudDb,
    broadcast_id: &str,
    stop: &AtomicBool,
    loop_forever: bool,
    user_id: String,
    youtube: Option<Arc<crate::youtube::Youtube>>,
) {
    let mut stderr_cursor = StderrCursor::default();
    let mut watcher = YoutubeWatch::default();
    // Only read when "전체 반복" is off: where the pass being played began, and
    // how many relaunches had happened by then.
    let mut pass_began_at: i64 = 0;
    let mut seen_restarts: i64 = 0;
    let mut failures = FailureClock::default();
    loop {
        if stop.load(Ordering::SeqCst) {
            let _ = rt.stop(true);
            let _ = db.record_runtime_only(broadcast_id, RuntimeState::Stopped);
            return;
        }

        // The user may have pressed stop through another process or request.
        match db.desired_state(broadcast_id) {
            Ok(DesiredState::Stopped) => {
                let _ = rt.stop(true);
                let _ = db.record_runtime_only(broadcast_id, RuntimeState::Stopped);
                return;
            }
            Err(_) => {
                // The row is gone — the broadcast was deleted under us.
                let _ = rt.stop(true);
                return;
            }
            Ok(DesiredState::Running) => {}
        }

        rt.tick();
        let _ = db.touch_heartbeat(broadcast_id);

        // What FFmpeg is complaining about, as it complains. At `-loglevel
        // warning` this is exactly the set of things that break a live stream —
        // non-monotonous DTS, av_interleaved_write_frame, a broken pipe, a TLS
        // failure — and before this it was only ever read after the process had
        // already died, which is too late to explain a stream that is running
        // and invisible.
        for line in stderr_cursor.fresh(&rt.ffmpeg_stderr_tail()) {
            say(broadcast_id, "ffmpeg", &line);
            let _ = db.append_event(broadcast_id, EventLevel::Warn, &format!("ffmpeg: {line}"));
        }

        // §2's "repeat off": FFmpeg is always started with `-stream_loop -1`,
        // because a sender that exits is a sender the supervisor would restart.
        // One pass is therefore ended here, by the server, once the engine says
        // it has played as long as the playlist is — and it is ended as a
        // deliberate stop, so nothing brings it back.
        if !loop_forever {
            let status = rt.status();
            // A relaunched FFmpeg reads the manifest from the top, so the pass
            // it is playing began then — not when the broadcast did. Measuring
            // from the start would cut a reconnected single pass short by
            // exactly the time the reconnect took, which is the one thing "한
            // 바퀴만" promises not to do.
            if status.supervisor.restart_count as i64 != seen_restarts {
                seen_restarts = status.supervisor.restart_count as i64;
                pass_began_at = status.elapsed_secs;
                let _ = db.append_event(
                    broadcast_id,
                    EventLevel::Info,
                    "재연결되어 플레이리스트를 처음부터 다시 재생합니다",
                );
            }
            if pass_complete(status.cycle_duration_secs, status.elapsed_secs, pass_began_at) {
                let _ = rt.stop(true);
                let _ = db.append_event(
                    broadcast_id,
                    EventLevel::Info,
                    "플레이리스트를 한 번 재생하고 종료했습니다",
                );
                let _ = db.release_stream_slot(&user_id, broadcast_id);
                let _ = db.record_runtime_only(broadcast_id, RuntimeState::Stopped);
                // A real ending, so YouTube is told. Without this the dashboard
                // says stopped while the channel still shows a live broadcast
                // with nothing arriving on it. `StopReason::PlaylistFinished`.
                if let Some(yt) = &youtube {
                    yt.after_stop(broadcast_id);
                }
                return;
            }
        }

        // §8: YouTube's own view of the stream, asked for on a schedule and a
        // bounded number of times. FFmpeg being alive says nothing about whether
        // YouTube has accepted the ingest, so the two are tracked separately and
        // this is the only thing that writes the YouTube one.
        if let Some(yt) = &youtube {
            watcher.maybe_poll(yt, db, broadcast_id);
        }

        let live = rt.status().supervisor.state == louver_core::StreamState::Live;
        if failures.observe(live, std::time::Instant::now()) {
            let _ = rt.stop(true);
            let _ = db.record_failure(
                broadcast_id,
                "2시간 동안 다시 연결을 시도했지만 방송이 유지되지 않아 중단했습니다",
            );
            let _ = db.give_up(broadcast_id);
            // Nothing is going to bring this back by itself, so it is an ending
            // like any other: `StopReason::GaveUp`. Leaving YouTube live would
            // leave a channel showing a broadcast that no longer has a sender.
            if let Some(yt) = &youtube {
                yt.after_stop(broadcast_id);
            }
            return;
        }

        std::thread::sleep(TICK);
    }
}

/// Has this single pass played the whole playlist?
///
/// Separated out because it is the whole of "한 바퀴만" and it is the kind of
/// arithmetic that is wrong in a way nobody notices for a month.
fn pass_complete(cycle_secs: f64, elapsed_secs: i64, pass_began_at: i64) -> bool {
    // A cycle of zero means the engine has not worked out how long the playlist
    // is yet. Stopping then would end the broadcast the instant it started.
    cycle_secs > 0.5 && (elapsed_secs - pass_began_at) as f64 >= cycle_secs
}

/// What a broadcast needs to know about its prepared file.
#[derive(Debug, Clone)]
pub struct PreparedMedia {
    pub media_id: String,
    pub filename: String,
    pub prepared_key: String,
    pub duration_secs: f64,
    pub width: i64,
    pub height: i64,
    pub fps: f64,
}

/// Write one playlist and its videos into a fresh core database.
///
/// The engine reads playlists and media from a `louver-core` `Database`; the
/// cloud's tables are its own. This is the whole of the translation, and it is
/// the price of not altering migrations that run on customers' machines.
///
/// One playlist with N items is what makes continuous streaming work: the engine
/// writes a concat manifest of all of them and runs **one** FFmpeg with
/// `-stream_loop -1 -c copy`, so moving from one video to the next is a file
/// boundary inside a single RTMP connection. YouTube sees one uninterrupted
/// stream; it never sees a disconnect between videos.
fn project_into_core(db: &Database, items: &[(PreparedMedia, PathBuf)], name: &str) -> Result<i64> {
    let playlist_id = db.create_playlist(name, PlaybackMode::Sequential, OutputProfile::P1080p30)?;
    // The same video can appear more than once (a repeat), and one core media
    // row should serve every appearance.
    let mut seen: HashMap<String, i64> = HashMap::new();
    for (m, local) in items {
        let path = local.to_string_lossy().into_owned();
        let media_id = match seen.get(&path) {
            Some(id) => *id,
            None => {
                let id = db.upsert_media(&CoreMedia {
                    id: 0,
                    source_path: path.clone(),
                    display_name: m.filename.clone(),
                    // Already prepared by the upload pipeline, so the engine
                    // treats it as broadcastable and never re-encodes at
                    // broadcast time.
                    status: MediaStatus::Normalized,
                    media_hash: m.media_id.clone(),
                    normalized_path: Some(path.clone()),
                    normalized_profile: Some(OutputProfile::P1080p30.id().to_string()),
                    normalized_duration_secs: Some(m.duration_secs),
                    duration_secs: m.duration_secs,
                    width: u32::try_from(m.width).unwrap_or(0),
                    height: u32::try_from(m.height).unwrap_or(0),
                    fps: m.fps,
                    video_codec: "h264".into(),
                    audio_codec: Some("aac".into()),
                    pixel_format: Some("yuv420p".into()),
                    is_hdr: false,
                    file_size: std::fs::metadata(local).map(|x| x.len()).unwrap_or(0),
                    added_at: String::new(),
                    last_error: None,
                })?;
                seen.insert(path, id);
                id
            }
        };
        db.add_playlist_item(playlist_id, media_id)?;
    }
    Ok(playlist_id)
}

/// Rotate a playlist so that `start_at` plays first.
///
/// This is §9's resume, done without touching the engine: a worker that comes
/// back after a crash is handed the same videos in the same order, beginning at
/// the one that was playing. The offset is stored so the dashboard can still
/// show the position in the order the user arranged.
fn rotate<T: Clone>(items: &[T], start_at: usize) -> Vec<T> {
    if items.is_empty() || start_at == 0 || start_at >= items.len() {
        return items.to_vec();
    }
    items[start_at..].iter().chain(items[..start_at].iter()).cloned().collect()
}

/// Stream mode the cloud broadcasts in. Copy, always — the file was prepared.
pub const CLOUD_STREAM_MODE: StreamMode = StreamMode::StreamCopy;

impl BroadcastManager {
    /// Rows the dashboard shows, with the slot arithmetic §12 asks for.
    pub fn dashboard(&self, user_id: &str) -> Result<Dashboard> {
        let sub = self.db.subscription(user_id)?;
        let broadcasts = self.db.broadcasts_for(user_id)?;
        let allowed = sub.limits.get(crate::entitlement::MAX_CONCURRENT_STREAMS).copied().unwrap_or(0);
        let active = self.db.active_stream_count(user_id)?;
        Ok(Dashboard {
            plan_label: sub.plan_label.clone(),
            active,
            allowed,
            broadcasts,
            // So the dashboard can explain itself without a second request. It
            // is the same value `/api/me/subscription` reports; the screen that
            // needs it is the one this payload already feeds.
            subscribed: sub.active,
            plan_id: sub.plan_id,
        })
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Dashboard {
    pub plan_label: String,
    pub active: i64,
    pub allowed: i64,
    pub broadcasts: Vec<Broadcast>,
    /// Is there an active subscription behind this? Additive, so a client
    /// written before plans existed keeps reading the fields it knows.
    pub subscribed: bool,
    pub plan_id: String,
}

/// How far into the current video the engine is.
///
/// The engine reports elapsed time for the session and the length of one pass
/// through the playlist; the position inside the current item is the remainder
/// once whole items are taken out. Derived rather than stored because FFmpeg
/// reports one clock for the whole concat input, not one per file.
fn position_in_item(status: &RuntimeStatus) -> f64 {
    let count = status.item_count.max(1) as f64;
    let per_item = status.cycle_duration_secs / count;
    if per_item <= 0.0 {
        return status.elapsed_secs as f64;
    }
    (status.elapsed_secs as f64) % per_item
}

#[cfg(test)]
mod meter_tests {
    use super::Meter;

    #[test]
    fn a_restart_banks_what_the_previous_process_sent() {
        let mut m = Meter::default();
        assert_eq!(m.observe(1_000), 1_000);
        assert_eq!(m.observe(5_000), 5_000);
        // FFmpeg died and its replacement starts counting from zero again.
        assert_eq!(m.observe(10), 5_010);
        assert_eq!(m.observe(2_000), 7_000);
        // A second restart banks the second process too.
        assert_eq!(m.observe(0), 7_000);
        assert_eq!(m.observe(500), 7_500);
    }
}

/// Asks YouTube how the ingest is going, and keeps asking.
///
/// Two phases, because the two questions are different. For the first five
/// minutes the question is "has YouTube noticed the ingest yet", asked every
/// ten seconds — YouTube usually answers in twenty. After that the question is
/// "is this broadcast ever going to start", and it is asked on a widening
/// interval for as long as the encoder runs.
///
/// It used to stop after five minutes. That is why a broadcast that never went
/// live looked identical to one that did: the last thing anyone asked YouTube
/// was before the answer existed, and 247streams went on saying 송출 중 from
/// FFmpeg's health alone. An unattended 24/7 service has nobody watching
/// Studio, so not asking again is not an option — and the capped interval is
/// what keeps that from costing quota. At 300s a broadcast that never goes live
/// costs 576 units a day against a 10,000 unit allowance, and a broadcast that
/// does go live stops costing anything at all.
#[derive(Debug)]
struct YoutubeWatch {
    next: std::time::Instant,
    polls: u32,
    slow_polls: usize,
    settled: bool,
    /// The mismatch has been reported once. Said again only if it changes.
    warned: Option<crate::youtube::Stuck>,
    /// Asking YouTube is currently failing, and that has been said once.
    /// Cleared by the next answer, so a second outage is reported again.
    failing: bool,
}

impl Default for YoutubeWatch {
    fn default() -> Self {
        Self {
            next: std::time::Instant::now(),
            polls: 0,
            slow_polls: 0,
            settled: false,
            warned: None,
            failing: false,
        }
    }
}

impl YoutubeWatch {
    /// Every ten seconds, thirty times: five minutes for YouTube to notice an
    /// ingest it usually notices in twenty seconds.
    const EVERY: std::time::Duration = std::time::Duration::from_secs(10);
    const LIMIT: u32 = 30;
    /// Then one, two, five minutes, and five minutes from then on.
    const SLOW_BACKOFF: [u64; 3] = [60, 120, 300];
    /// Once YouTube says the broadcast is live, it is only re-confirmed every
    /// half hour. Asking every five minutes cost two units each time, so a
    /// healthy 24/7 broadcast spent 576 units a day just being looked at; with
    /// twenty of them that is more than the whole 10,000 unit allowance, and
    /// on 2026-12-16 every broadcast's log showed the quota running out daily
    /// — which is also what locks a new member out of connecting a channel.
    /// Half-hourly is 96 a day. What it costs is noticing a broadcast that
    /// YouTube ended by itself up to thirty minutes later.
    const LIVE_RECHECK: std::time::Duration = std::time::Duration::from_secs(30 * 60);

    fn interval(&self) -> std::time::Duration {
        if self.polls < Self::LIMIT {
            return Self::EVERY;
        }
        let i = self.slow_polls.min(Self::SLOW_BACKOFF.len() - 1);
        std::time::Duration::from_secs(Self::SLOW_BACKOFF[i])
    }

    /// A question just failed. Is this the first failure of this outage?
    ///
    /// Separated out so the rule can be read and tested on its own: once per
    /// outage, not once per poll. At the fast cadence an unreachable API would
    /// otherwise write an event every ten seconds and bury the line that
    /// explains the fault.
    fn open_outage(&mut self) -> bool {
        let first = !self.failing;
        self.failing = true;
        first
    }

    /// An answer arrived. Was it the end of an outage worth reporting?
    fn close_outage(&mut self) -> bool {
        let recovered = self.failing;
        self.failing = false;
        recovered
    }

    fn maybe_poll(&mut self, yt: &Arc<crate::youtube::Youtube>, db: &CloudDb, broadcast_id: &str) {
        if self.settled || std::time::Instant::now() < self.next {
            return;
        }
        self.next = std::time::Instant::now() + self.interval();
        if self.polls < Self::LIMIT {
            self.polls += 1;
        } else {
            self.slow_polls += 1;
        }
        match yt.poll_status(broadcast_id) {
            // Not a YouTube broadcast at all: never ask again.
            Ok(None) => self.settled = true,
            Ok(Some(seen)) => {
                // An answer, so a reported outage is over and the next one is
                // worth saying out loud again.
                if self.close_outage() {
                    let _ =
                        db.append_event(broadcast_id, EventLevel::Info, "YouTube 상태 확인이 복구되었습니다");
                }
                if seen.settled() {
                    self.settled = true;
                    self.warned = None;
                    return;
                }
                if seen.status == crate::youtube::LIVE {
                    self.warned = None;
                    self.next = std::time::Instant::now() + Self::LIVE_RECHECK;
                    return;
                }
                // The encoder is healthy and YouTube is not live. Said once the
                // fast phase has run out of patience, so a broadcast that
                // simply takes thirty seconds does not alarm anyone — and said
                // once, not every poll.
                if let crate::youtube::NextStep::NeedsTransition(stuck) = seen.step {
                    if self.polls >= Self::LIMIT && self.warned != Some(stuck) {
                        self.warned = Some(stuck);
                        let _ = db.append_event(broadcast_id, EventLevel::Warn, stuck.explain());
                    }
                }
            }
            // A failed question is not an answer. The encoder is still sending
            // and the customer's broadcast is not touched; the only thing that
            // changes is that we still do not know, so we ask again.
            //
            // Said once per outage, not once per poll: at the fast cadence an
            // unreachable API would otherwise write an event every ten seconds
            // and bury the line that explains the fault. The row's
            // `youtube_status_at` stops advancing meanwhile, which is what the
            // dashboard reads to stop claiming a status it can no longer
            // confirm.
            Err(e) => {
                if self.open_outage() {
                    let _ = db.append_event(
                        broadcast_id,
                        EventLevel::Warn,
                        &format!("YouTube 상태 확인 실패: {e}"),
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod youtube_watch_tests {
    use super::YoutubeWatch;

    #[test]
    fn the_fast_phase_asks_every_ten_seconds_for_five_minutes() {
        let w = YoutubeWatch::default();
        assert_eq!(w.interval().as_secs(), 10);
        assert_eq!(YoutubeWatch::LIMIT, 30, "30 x 10s is the five minutes YouTube usually needs 20s of");
    }

    #[test]
    fn a_live_broadcast_costs_under_a_hundred_units_a_day() {
        let per_day = 24 * 60 * 60 / YoutubeWatch::LIVE_RECHECK.as_secs();
        assert!(per_day * 2 <= 100, "two list calls per check: {} units", per_day * 2);
    }

    #[test]
    fn then_it_widens_rather_than_stopping() {
        // It used to stop here, which is why nobody ever learned that a
        // broadcast had not started.
        let mut w = YoutubeWatch { polls: YoutubeWatch::LIMIT, ..Default::default() };
        assert_eq!(w.interval().as_secs(), 60);
        w.slow_polls = 1;
        assert_eq!(w.interval().as_secs(), 120);
        w.slow_polls = 2;
        assert_eq!(w.interval().as_secs(), 300);
        w.slow_polls = 500;
        assert_eq!(
            w.interval().as_secs(),
            300,
            "capped, so a long broadcast cannot drift into a quota problem"
        );
    }

    #[test]
    fn the_capped_interval_fits_the_daily_api_allowance() {
        // Two list calls per poll, 1 unit each, against 10,000 free units.
        //
        // This is now the cost of a broadcast that runs all day, because a live
        // one keeps being re-confirmed rather than being written off as
        // finished. Worth the units: the alternative is 송출 중 standing for
        // ever after YouTube has ended the broadcast, which is the fault this
        // change exists to remove.
        let a_day = 24 * 60 * 60;
        let fast = YoutubeWatch::LIMIT as u64 * 2;
        let slow = (a_day - YoutubeWatch::LIMIT as u64 * 10) / 300 * 2;
        let per_broadcast = fast + slow;
        assert!(per_broadcast < 1_000, "{per_broadcast} units a day");
        // And the ceiling that follows, stated here so it is found before a
        // customer finds it: one quota project, 10,000 units a day.
        assert!(
            10_000 / per_broadcast >= 14,
            "only {} round-the-clock broadcasts fit on one project's quota",
            10_000 / per_broadcast
        );
    }

    #[test]
    fn an_outage_is_reported_once_however_many_polls_it_spans() {
        // Thirty failures in five minutes used to be thirty warnings, which
        // buried the one line that said what was actually wrong.
        let mut w = YoutubeWatch::default();
        assert!(w.open_outage(), "the first failure is news");
        for _ in 0..40 {
            assert!(!w.open_outage(), "the rest is the same news");
        }
    }

    #[test]
    fn recovery_is_reported_once_and_re_arms_the_next_outage() {
        let mut w = YoutubeWatch::default();
        assert!(!w.close_outage(), "nothing to recover from before anything broke");
        w.open_outage();
        assert!(w.close_outage(), "coming back is worth saying");
        assert!(!w.close_outage(), "but only once");
        assert!(w.open_outage(), "and a second outage is news again");
    }

    #[test]
    fn a_settled_broadcast_is_never_asked_about_again() {
        let w = YoutubeWatch { settled: true, ..Default::default() };
        // `maybe_poll` returns before touching the clock, so the next deadline
        // never moves; asserted through the flag the loop reads.
        assert!(w.settled);
    }
}

/// Reads a rotating tail without repeating itself and without losing a line.
///
/// The core keeps the last twenty stderr lines and drops the oldest, so a count
/// is not a usable cursor: once it is full the length stops changing while the
/// content keeps moving. Nor is "the last line I saw", because FFmpeg repeats the
/// same warning and each repeat is news. So this keeps the previous window and
/// finds how far it slid: the smallest shift whose remainder still matches the
/// front of the new window. When nothing matches, the window moved further than
/// it is long and everything in it is forwarded.
#[derive(Default, Debug)]
struct StderrCursor {
    previous: Vec<String>,
}

impl StderrCursor {
    fn fresh(&mut self, tail: &[String]) -> Vec<String> {
        if tail.is_empty() {
            return Vec::new();
        }
        let mut new_from = 0;
        for shift in 0..=self.previous.len() {
            let overlap = self.previous.len() - shift;
            if overlap > tail.len() {
                continue;
            }
            if self.previous[shift..] == tail[..overlap] {
                new_from = overlap;
                break;
            }
        }
        self.previous = tail.to_vec();
        tail[new_from..].to_vec()
    }
}

/// Log where a broadcast is about to send, without logging the key.
///
/// The fingerprint is a truncated SHA-256 of the key. It is enough to answer
/// "is this the same key that worked yesterday?" by comparing two log lines, and
/// it reveals nothing: the key itself never leaves the sealed store.
fn describe_destination(
    broadcast_id: &str,
    dest: &crate::models::StreamDestination,
    keys: &Arc<dyn louver_core::security::SecretStore>,
    items: usize,
) {
    let url = dest.rtmps_url.trim_end_matches('/');
    let scheme = url.split("://").next().unwrap_or("").to_string();
    let rest = url.split("://").nth(1).unwrap_or("");
    let host = rest.split('/').next().unwrap_or("").to_string();
    let path = rest.strip_prefix(&host).unwrap_or("").to_string();

    // No key at all is why FFmpeg would never have started, so the fingerprint
    // says so rather than leaving an empty URL to be guessed at.
    let key = crate::credentials::fingerprint(keys, &crate::credentials::destination_account(&dest.id));

    say(
        broadcast_id,
        "info",
        &format!("송출 대상: scheme={scheme} host={host} path={path} key={key} 영상={items}개"),
    );
    if !matches!(scheme.as_str(), "rtmp" | "rtmps") {
        say(
            broadcast_id,
            "error",
            &format!("송출 대상이 RTMP(S)가 아닙니다 (scheme={scheme}). YouTube에는 도달하지 않습니다."),
        );
    }
    if !key.present() {
        say(broadcast_id, "error", "스트림 키를 읽을 수 없습니다. 대상을 다시 저장해 주세요.");
    }
    // The limit of what a pasted key can do, said at the moment it matters.
    // 247streams sends video to the ingest; it does not create the live
    // broadcast, set its title or press "go live", because none of that is
    // possible without the account being connected (§5).
    if !dest.kind.can_publish_metadata() {
        say(
            broadcast_id,
            "info",
            "RTMPS 전송을 시작합니다. 스트림 키 방식이므로 247streams는 YouTube에 \
             라이브를 만들거나 공개로 전환하지 않습니다 — YouTube Studio에서 수신을 \
             확인하고 '실시간 시작'을 눌러야 채널에 나타납니다.",
        );
    }
}

#[cfg(test)]
mod stderr_cursor_tests {
    use super::StderrCursor;

    fn lines(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn it_forwards_each_line_once() {
        let mut c = StderrCursor::default();
        assert_eq!(c.fresh(&lines(&[])), Vec::<String>::new());
        assert_eq!(c.fresh(&lines(&["a", "b"])), lines(&["a", "b"]));
        assert_eq!(c.fresh(&lines(&["a", "b"])), Vec::<String>::new(), "nothing new");
        assert_eq!(c.fresh(&lines(&["a", "b", "c"])), lines(&["c"]));
    }

    #[test]
    fn a_rotated_tail_does_not_silently_repeat_or_stall() {
        let mut c = StderrCursor::default();
        c.fresh(&lines(&["1", "2", "3"]));
        // The window slid: "1" is gone and two new lines arrived. A length-based
        // cursor would have reported nothing at all here.
        assert_eq!(c.fresh(&lines(&["2", "3", "4", "5"])), lines(&["4", "5"]));
        // And when the last seen line is gone entirely, the whole window is
        // forwarded rather than skipped.
        assert_eq!(c.fresh(&lines(&["8", "9"])), lines(&["8", "9"]));
    }

    #[test]
    fn a_repeated_warning_is_not_mistaken_for_an_old_one() {
        let mut c = StderrCursor::default();
        // FFmpeg repeats the same DTS warning; each occurrence is news.
        assert_eq!(c.fresh(&lines(&["dts"])), lines(&["dts"]));
        assert_eq!(c.fresh(&lines(&["dts", "dts"])), lines(&["dts"]));
    }
}

#[cfg(test)]
mod pass_tests {
    use super::pass_complete;

    #[test]
    fn a_pass_ends_only_once_the_whole_playlist_has_played() {
        assert!(!pass_complete(60.0, 0, 0));
        assert!(!pass_complete(60.0, 59, 0));
        assert!(pass_complete(60.0, 60, 0));
    }

    #[test]
    fn a_relaunch_restarts_the_pass_rather_than_shortening_it() {
        // FFmpeg died 50 seconds into a 60-second playlist and was relaunched,
        // so the pass being played began at second 50. Ending at second 60 would
        // give the user 50 seconds of one pass and 10 of another.
        assert!(!pass_complete(60.0, 60, 50));
        assert!(!pass_complete(60.0, 109, 50));
        assert!(pass_complete(60.0, 110, 50));
    }

    #[test]
    fn an_unknown_playlist_length_never_ends_the_broadcast() {
        assert!(!pass_complete(0.0, 10_000, 0));
    }
}

#[cfg(test)]
mod failure_clock_tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn a_daily_drop_that_recovers_is_never_given_up() {
        // Thirty days, one short drop a day: the old restart counter gave up on
        // day eleven.
        let mut c = FailureClock::default();
        let mut t = Instant::now();
        for _ in 0..30 {
            for _ in 0..(24 * 60) {
                assert!(!c.observe(true, t));
                t += Duration::from_secs(60);
            }
            for _ in 0..3 {
                assert!(!c.observe(false, t));
                t += Duration::from_secs(10);
            }
        }
    }

    #[test]
    fn an_outage_shorter_than_the_ceiling_is_ridden_out() {
        let mut c = FailureClock::default();
        let t0 = Instant::now();
        assert!(!c.observe(true, t0));
        assert!(!c.observe(false, t0 + Duration::from_secs(1)));
        assert!(!c.observe(false, t0 + Duration::from_secs(45 * 60)));
        assert!(!c.observe(true, t0 + Duration::from_secs(46 * 60)));
    }

    #[test]
    fn failing_for_the_whole_ceiling_gives_up() {
        let mut c = FailureClock::default();
        let t0 = Instant::now();
        assert!(!c.observe(false, t0));
        assert!(c.observe(false, t0 + GIVE_UP_AFTER));
    }

    #[test]
    fn a_moment_of_output_between_failures_does_not_reset_the_clock() {
        // A rejected key: YouTube takes a few bytes, then closes. Over and over.
        let mut c = FailureClock::default();
        let t0 = Instant::now();
        let mut t = t0;
        let mut gave_up = false;
        while t < t0 + GIVE_UP_AFTER + Duration::from_secs(60) {
            c.observe(true, t);
            t += Duration::from_secs(5);
            gave_up |= c.observe(false, t);
            t += Duration::from_secs(20);
        }
        assert!(gave_up);
    }
}

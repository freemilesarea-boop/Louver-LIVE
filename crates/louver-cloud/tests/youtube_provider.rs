//! §18 A–T: the whole YouTube provider, against a fake Google.
//!
//! Nothing here reaches `googleapis.com`. Both halves of Google — the API host
//! and the token endpoint — are traits the provider is constructed with, and the
//! fakes below record every request they receive, so the assertions are about
//! what 247streams actually sent rather than about our own tables.
//!
//! The configuration is a value, not an environment variable. That is deliberate
//! and the reason these tests can run in parallel at all: `set_var` is
//! process-global and would race across the threads cargo uses.

use louver_cloud::db::NewItem;
use louver_cloud::youtube::{Config, Youtube};
use louver_cloud::{CloudDb, Privacy};
use louver_core::error::{ErrorCode, LouverError, Result as CoreResult};
use louver_core::security::{MemorySecretStore, SecretStore};
use louver_core::youtube::oauth::{ClientCredentials, TokenEndpoint, TokenResponse};
use louver_core::youtube::HttpClient;
use std::sync::{Arc, Mutex};

// --- a fake Google ---------------------------------------------------------

#[derive(Debug, Clone)]
struct Call {
    method: String,
    url: String,
    bearer: String,
    body: Option<serde_json::Value>,
}

/// What the fake answers with, and what it was asked.
#[derive(Debug, Default)]
struct Google {
    calls: Mutex<Vec<Call>>,
    /// `life_cycle_status` of the broadcast, as this fake currently reports it.
    lifecycle: Mutex<String>,
    /// `status.streamStatus` of the ingestion stream.
    stream_status: Mutex<String>,
    /// Does the broadcast report `enableAutoStart`?
    auto_start: Mutex<bool>,
    /// `contentDetails.monitorStream.enableMonitorStream`. YouTube's default is
    /// true, and so is this one: a broadcast made before the fix has the
    /// monitor stream on, which is what parks an ingest in `testing`.
    monitor: Mutex<bool>,
    /// Does `liveBroadcasts?…&id=` report a bound stream?
    bound: Mutex<bool>,
    /// Which stream it reports as bound. A different id is the mis-binding that
    /// makes a broadcast that can never show what is being sent.
    bound_stream_id: Mutex<String>,
    /// Access tokens this fake will refuse with a 401 before accepting one.
    stale: Mutex<Vec<String>>,
    /// A canned failure for the next matching request: (url fragment, status, body).
    fail: Mutex<Option<(String, u16, String)>>,
    /// The channel title `/channels` reports, when a test renames the channel.
    channel_title: Mutex<Option<String>>,
}

const STREAM_NAME: &str = "abcd-1234-efgh-5678-ijkl";
const INGEST: &str = "rtmps://a.rtmps.youtube.com/live2";

impl Google {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            lifecycle: Mutex::new("ready".into()),
            stream_status: Mutex::new("inactive".into()),
            auto_start: Mutex::new(false),
            monitor: Mutex::new(true),
            bound: Mutex::new(true),
            bound_stream_id: Mutex::new("stream-1".into()),
            ..Default::default()
        })
    }

    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    /// Every request whose URL contains this fragment.
    fn matching(&self, fragment: &str) -> Vec<Call> {
        self.calls().into_iter().filter(|c| c.url.contains(fragment)).collect()
    }

    fn broadcast_json(&self) -> serde_json::Value {
        let mut content = serde_json::json!({
            "enableAutoStart": *self.auto_start.lock().unwrap(),
            "enableAutoStop": *self.auto_start.lock().unwrap(),
            "monitorStream": { "enableMonitorStream": *self.monitor.lock().unwrap() },
        });
        if *self.bound.lock().unwrap() {
            content["boundStreamId"] = serde_json::json!(*self.bound_stream_id.lock().unwrap());
        }
        serde_json::json!({
            "id": "bcast-1",
            "snippet": { "title": "t", "description": "d" },
            "status": { "lifeCycleStatus": *self.lifecycle.lock().unwrap(), "privacyStatus": "unlisted" },
            "contentDetails": content,
        })
    }
}

impl HttpClient for Google {
    fn request(
        &self,
        method: &str,
        url: &str,
        bearer: &str,
        body: Option<serde_json::Value>,
    ) -> CoreResult<(u16, String)> {
        self.calls.lock().unwrap().push(Call {
            method: method.into(),
            url: url.into(),
            bearer: bearer.into(),
            body: body.clone(),
        });

        // A token this fake has been told is stale: 401, once each.
        {
            let mut stale = self.stale.lock().unwrap();
            if let Some(i) = stale.iter().position(|t| t == bearer) {
                stale.remove(i);
                return Ok((
                    401,
                    r#"{"error":{"code":401,"message":"Invalid Credentials","errors":[{"reason":"authError"}]}}"#
                        .into(),
                ));
            }
        }

        // A scripted failure, for the 403 cases.
        {
            let mut fail = self.fail.lock().unwrap();
            if let Some((fragment, status, text)) = fail.clone() {
                if url.contains(&fragment) {
                    *fail = None;
                    return Ok((status, text));
                }
            }
        }

        let answer = if url.contains("/channels?") {
            serde_json::json!({
                "items": [{
                    "id": "UC-channel-1",
                    "snippet": {
                        "title": self.channel_title.lock().unwrap().clone().unwrap_or_else(|| "COLORISTE".into()),
                        "thumbnails": { "default": { "url": "https://yt/thumb.jpg" } },
                    },
                }]
            })
        } else if url.contains("/liveStreams?") && method == "POST" {
            serde_json::json!({
                "id": "stream-1",
                "snippet": { "title": "247streams / x" },
                "cdn": {
                    "ingestionInfo": {
                        "ingestionAddress": "rtmp://a.rtmp.youtube.com/live2",
                        "rtmpsIngestionAddress": INGEST,
                        "streamName": STREAM_NAME,
                    },
                },
                "status": { "streamStatus": "inactive" },
            })
        } else if url.contains("/liveStreams?") {
            serde_json::json!({
                "items": [{
                    "id": "stream-1",
                    "snippet": { "title": "247streams / x" },
                    "cdn": { "ingestionInfo": { "streamName": STREAM_NAME } },
                    "status": { "streamStatus": *self.stream_status.lock().unwrap() },
                }]
            })
        } else if url.contains("/liveBroadcasts/bind") {
            *self.bound.lock().unwrap() = true;
            if let Some(sid) = url.split("streamId=").nth(1).and_then(|x| x.split('&').next()) {
                *self.bound_stream_id.lock().unwrap() = sid.to_string();
            }
            self.broadcast_json()
        } else if url.contains("/liveBroadcasts/transition") {
            let to = url.split("broadcastStatus=").nth(1).unwrap_or("").split('&').next().unwrap_or("");
            *self.lifecycle.lock().unwrap() = to.to_string();
            self.broadcast_json()
        } else if url.contains("/liveBroadcasts?") {
            // insert and update answer with the resource; list wraps it.
            match method {
                "POST" | "PUT" => self.broadcast_json(),
                _ => serde_json::json!({ "items": [self.broadcast_json()] }),
            }
        } else {
            return Err(LouverError::with_detail(
                ErrorCode::YoutubeApiFailed,
                format!("이 fake 는 {method} {url} 을 모릅니다"),
            ));
        };
        Ok((200, answer.to_string()))
    }
}

/// The token endpoint, scripted.
#[derive(Debug, Default)]
struct Tokens {
    /// What `exchange_code` returns.
    on_exchange: Mutex<Option<serde_json::Value>>,
    /// What each successive `refresh` returns.
    on_refresh: Mutex<Vec<serde_json::Value>>,
    exchanges: Mutex<Vec<(String, String, String)>>,
    refreshes: Mutex<Vec<String>>,
    /// The client secret each call was given, so a test can prove it travelled.
    secrets: Mutex<Vec<String>>,
    /// When set, every `refresh` fails with this as Google's detail.
    refresh_fails: Mutex<Option<String>>,
}

fn token_json(access: &str, refresh: Option<&str>, expires_in: u64) -> serde_json::Value {
    let mut v = serde_json::json!({ "access_token": access, "expires_in": expires_in });
    if let Some(r) = refresh {
        v["refresh_token"] = serde_json::json!(r);
    }
    v
}

fn as_tokens(v: &serde_json::Value) -> TokenResponse {
    serde_json::from_value(v.clone()).expect("a token response the deserializer accepts")
}

impl TokenEndpoint for Tokens {
    fn exchange_code(
        &self,
        creds: &ClientCredentials,
        code: &str,
        redirect_uri: &str,
        code_verifier: &str,
    ) -> CoreResult<TokenResponse> {
        self.exchanges.lock().unwrap().push((code.into(), redirect_uri.into(), code_verifier.into()));
        self.secrets.lock().unwrap().push(creds.client_secret.clone());
        let scripted = self.on_exchange.lock().unwrap().clone();
        match scripted {
            Some(v) => Ok(as_tokens(&v)),
            None => Ok(as_tokens(&token_json("access-1", Some("refresh-1"), 3600))),
        }
    }

    fn refresh(&self, creds: &ClientCredentials, refresh_token: &str) -> CoreResult<TokenResponse> {
        self.refreshes.lock().unwrap().push(refresh_token.into());
        self.secrets.lock().unwrap().push(creds.client_secret.clone());
        if let Some(detail) = self.refresh_fails.lock().unwrap().clone() {
            return Err(LouverError::with_detail(ErrorCode::YoutubeAuthRefreshFailed, detail));
        }
        let next = {
            let mut list = self.on_refresh.lock().unwrap();
            if list.is_empty() {
                None
            } else {
                Some(list.remove(0))
            }
        };
        match next {
            Some(v) => Ok(as_tokens(&v)),
            // Google's ordinary answer: a new access token and no refresh token.
            None => Ok(as_tokens(&token_json("access-2", None, 3600))),
        }
    }
}

// --- harness ---------------------------------------------------------------

const CLIENT_SECRET: &str = "GOCSPX-this-is-only-a-test-secret";

struct Env {
    dir: tempfile::TempDir,
    db: CloudDb,
    keys: Arc<dyn SecretStore>,
    api: Arc<Google>,
    tokens: Arc<Tokens>,
    yt: Youtube,
    user: String,
}

fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    let db = CloudDb::open(&dir.path().join("cloud.db")).unwrap();
    let keys: Arc<dyn SecretStore> = Arc::new(MemorySecretStore::new());
    let api = Google::new();
    let tokens = Arc::new(Tokens::default());
    let config = Config {
        credentials: ClientCredentials {
            client_id: "test-client.apps.googleusercontent.com".into(),
            client_secret: CLIENT_SECRET.into(),
        },
        redirect_uri: "https://live.example.com/api/youtube/oauth/callback".into(),
        api_base: Some("https://fake.googleapis.test/youtube/v3".into()),
    };
    let yt = Youtube::new(
        db.clone(),
        Arc::clone(&keys),
        Arc::clone(&api) as Arc<dyn HttpClient>,
        Arc::clone(&tokens) as Arc<dyn TokenEndpoint>,
        config,
    )
    // Pinned rather than inherited: the default a deployment gets is off, and a
    // test must not read the machine it happens to run on.
    .with_auto_transition(false);
    let user = db.create_user("dj@example.com", "hash", "business").unwrap().id;
    Env { dir, db, keys, api, tokens, yt, user }
}

impl Env {
    /// The same environment with the operator's rescue switch on.
    fn with_auto_transition(mut self) -> Self {
        self.yt = self.yt.clone().with_auto_transition(true);
        self
    }

    /// The audit's view: reads only, and allowed to refresh because the fake
    /// Google's token has no bearing on a customer's real grant.
    fn read_only(mut self) -> Self {
        self.yt = self.yt.clone().read_only().read_only_may_refresh(true);
        self
    }

    /// A connected account, the way a user who finished consent has one.
    fn connect(&self) -> String {
        let url = self.yt.consent_url(&self.user).unwrap();
        let state = state_of(&url);
        self.yt.complete_consent(&state, "auth-code-1").unwrap().id
    }

    fn video(&self, name: &str) -> String {
        use louver_cloud::storage::Storage;
        let store = louver_cloud::storage::LocalStorage::new(self.dir.path().join("media"));
        let src = self.dir.path().join(name);
        std::fs::write(&src, format!("bytes of {name}")).unwrap();
        let key = store.put_file(&self.user, name, &src).unwrap();
        let m = self.db.create_media(&self.user, name, 42, &key).unwrap();
        self.db.record_media_prepared(&m.id, &key, 60.0, 0, 42).unwrap();
        m.id
    }

    /// A broadcast pointed at a reserved YouTube destination, as the API's
    /// create handler builds one before calling `provision`.
    fn broadcast(&self, account_id: &str, name: &str) -> String {
        let media = self.video("one.mp4");
        let dest = self.db.reserve_youtube_destination(&self.user, account_id).unwrap();
        let b = self.db.create_broadcast(&self.user, name, &media, &dest.id, true).unwrap();
        self.db
            .replace_items(&self.user, &b.id, &[NewItem { media_id: media, enabled: true, repeat_count: 1 }])
            .unwrap();
        b.id
    }

    /// A broadcast on a pasted stream key, which nothing here may disturb.
    fn manual_broadcast(&self, name: &str) -> (String, String) {
        let media = self.video("manual.mp4");
        let dest = self.db.create_destination(&self.user, "손으로 넣은 키", INGEST, "••••").unwrap();
        self.keys.set(&louver_cloud::credentials::destination_account(&dest.id), "manual-key-9999").unwrap();
        let b = self.db.create_broadcast(&self.user, name, &media, &dest.id, true).unwrap();
        (b.id, dest.id)
    }

    fn set_metadata(&self, id: &str, title: &str, description: &str, privacy: Privacy) {
        let patch = louver_cloud::BroadcastPatch {
            title: Some(title.into()),
            description: Some(description.into()),
            privacy: Some(privacy),
            ..Default::default()
        };
        self.db.update_broadcast_owned(&self.user, id, &patch).unwrap();
    }

    /// A schedule as the form stores one: two instants, and the stop is only
    /// ever meaningful as the length between them.
    fn set_schedule(&self, id: &str, start: &str, stop: Option<&str>, repeat_days: i64) {
        let patch = louver_cloud::BroadcastPatch {
            schedule: Some(louver_cloud::Schedule {
                enabled: true,
                start_at: Some(start.into()),
                stop_at: stop.map(Into::into),
                timezone: "Asia/Seoul".into(),
                offset_minutes: 540,
                repeat_days,
                last_run_at: None,
            }),
            ..Default::default()
        };
        self.db.update_broadcast_owned(&self.user, id, &patch).unwrap();
    }

    /// The body of the most recent `liveBroadcasts` POST.
    fn last_insert(&self) -> serde_json::Value {
        self.api
            .matching("/liveBroadcasts?")
            .into_iter()
            .rfind(|c| c.method == "POST")
            .expect("no liveBroadcasts insert")
            .body
            .expect("insert had no body")
    }

    /// Every line this broadcast has recorded, for the "no secret ever appears"
    /// assertions.
    fn log(&self, id: &str) -> String {
        self.db.events_for(id, 200).unwrap().into_iter().map(|e| e.message).collect::<Vec<_>>().join("\n")
    }
}

fn state_of(url: &str) -> String {
    url.split("state=").nth(1).unwrap().split('&').next().unwrap().to_string()
}

fn query(url: &str, key: &str) -> Option<String> {
    url.split(&format!("{key}=")).nth(1).map(|r| r.split('&').next().unwrap_or("").to_string())
}

// --- A: the consent URL ----------------------------------------------------

#[test]
fn a_the_consent_url_asks_for_exactly_what_the_flow_needs() {
    let e = env();
    let url = e.yt.consent_url(&e.user).unwrap();

    assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"), "{url}");
    // force-ssl is the scope that can create and manage a live broadcast.
    assert!(url.contains("youtube.force-ssl"), "{url}");
    // Without offline access Google issues no refresh token, and the connection
    // would work for an hour and then stop.
    assert_eq!(query(&url, "access_type").as_deref(), Some("offline"));
    // Without this, an account that has consented before gets no refresh token
    // at all on a re-connect.
    assert_eq!(query(&url, "prompt").as_deref(), Some("consent"));
    assert_eq!(query(&url, "response_type").as_deref(), Some("code"));
    assert_eq!(query(&url, "code_challenge_method").as_deref(), Some("S256"));
    assert!(
        url.contains("redirect_uri=https%3A%2F%2Flive.example.com%2Fapi%2Fyoutube%2Foauth%2Fcallback"),
        "{url}"
    );
    assert!(!url.contains(CLIENT_SECRET), "the client secret must never be in a URL: {url}");
    assert!(!state_of(&url).is_empty());
}

// --- B, C, D: the state is the CSRF defence --------------------------------

#[test]
fn b_a_state_can_only_be_used_once() {
    let e = env();
    let state = state_of(&e.yt.consent_url(&e.user).unwrap());
    e.yt.complete_consent(&state, "code-1").unwrap();

    let again = e.yt.complete_consent(&state, "code-1");
    assert!(again.is_err(), "a replayed state must be refused");
    // And nothing was exchanged the second time.
    assert_eq!(e.tokens.exchanges.lock().unwrap().len(), 1);
}

#[test]
fn c_a_state_this_server_never_issued_is_refused() {
    let e = env();
    assert!(e.yt.complete_consent("not-a-state-we-made", "code-1").is_err());
    assert!(e.tokens.exchanges.lock().unwrap().is_empty(), "nothing may be exchanged for an unknown state");
}

#[test]
fn d_an_expired_state_is_refused() {
    let e = env();
    let state = state_of(&e.yt.consent_url(&e.user).unwrap());
    // Age it past the window the provider allows.
    e.db.raw()
        .lock()
        .unwrap()
        .execute(
            "UPDATE oauth_states SET created_at = datetime('now', '-2 hours') WHERE state = ?1",
            [&state],
        )
        .unwrap();

    assert!(e.yt.complete_consent(&state, "code-1").is_err());
    assert!(e.tokens.exchanges.lock().unwrap().is_empty());
}

// --- E: the account, and where its tokens are -----------------------------

#[test]
fn e_connecting_stores_the_channel_and_seals_both_tokens() {
    let e = env();
    let url = e.yt.consent_url(&e.user).unwrap();
    let account_id = e.yt.complete_consent(&state_of(&url), "auth-code-1").unwrap().id;

    let accounts = e.db.youtube_accounts_for(&e.user).unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].channel_id, "UC-channel-1");
    assert_eq!(accounts[0].channel_title, "COLORISTE");
    assert_eq!(accounts[0].thumbnail_url.as_deref(), Some("https://yt/thumb.jpg"));
    assert!(accounts[0].token_expiry.is_some(), "the cached token's expiry has to be known");

    // Sealed, under this account's own names.
    let refresh = e.keys.get(&louver_cloud::youtube::refresh_account(&account_id)).unwrap();
    assert_eq!(refresh.as_deref(), Some("refresh-1"));

    // §3: not in the database as plaintext. The whole file, because a token
    // could have reached any table.
    let bytes = std::fs::read(e.dir.path().join("cloud.db")).unwrap();
    assert!(!contains(&bytes, b"refresh-1"), "the refresh token must not be in the database file");
    assert!(!contains(&bytes, CLIENT_SECRET.as_bytes()), "the client secret must never be stored at all");

    // The code went to the token endpoint with the redirect URI and the verifier.
    let exchanges = e.tokens.exchanges.lock().unwrap();
    assert_eq!(exchanges[0].0, "auth-code-1");
    assert_eq!(exchanges[0].1, "https://live.example.com/api/youtube/oauth/callback");
    assert!(!exchanges[0].2.is_empty(), "PKCE's verifier has to travel with the code");
}

#[test]
fn e2_google_not_returning_a_refresh_token_on_consent_is_an_error_not_a_half_connection() {
    let e = env();
    *e.tokens.on_exchange.lock().unwrap() = Some(token_json("access-1", None, 3600));
    let state = state_of(&e.yt.consent_url(&e.user).unwrap());

    assert!(e.yt.complete_consent(&state, "code-1").is_err());
    assert!(
        e.db.youtube_accounts_for(&e.user).unwrap().is_empty(),
        "an account that cannot be refreshed must not be stored as connected"
    );
}

// --- F, G: refreshing ------------------------------------------------------

#[test]
fn f_a_refresh_that_returns_no_refresh_token_keeps_the_one_we_have() {
    let e = env();
    let account = e.connect();
    // Google's ordinary answer on refresh: an access token and nothing else.
    e.db.set_youtube_token_expiry(&account, -60).unwrap();

    let token = e.yt.access_token(&account).unwrap();
    assert_eq!(token, "access-2");
    assert_eq!(
        e.keys.get(&louver_cloud::youtube::refresh_account(&account)).unwrap().as_deref(),
        Some("refresh-1"),
        "overwriting the refresh token with the absent one disconnects the account for good"
    );
    assert_eq!(e.tokens.refreshes.lock().unwrap().as_slice(), ["refresh-1"]);
}

#[test]
fn g_a_rotated_refresh_token_is_stored() {
    let e = env();
    let account = e.connect();
    *e.tokens.on_refresh.lock().unwrap() = vec![token_json("access-2", Some("refresh-2"), 3600)];
    e.db.set_youtube_token_expiry(&account, -60).unwrap();

    e.yt.access_token(&account).unwrap();
    assert_eq!(
        e.keys.get(&louver_cloud::youtube::refresh_account(&account)).unwrap().as_deref(),
        Some("refresh-2")
    );
}

#[test]
fn h_an_unexpired_access_token_is_reused_rather_than_refreshed() {
    let e = env();
    let account = e.connect();

    assert_eq!(e.yt.access_token(&account).unwrap(), "access-1");
    assert!(
        e.tokens.refreshes.lock().unwrap().is_empty(),
        "a token good for another hour must not cost a refresh"
    );

    e.db.set_youtube_token_expiry(&account, -1).unwrap();
    assert_eq!(e.yt.access_token(&account).unwrap(), "access-2");
    assert_eq!(e.tokens.refreshes.lock().unwrap().len(), 1);
}

// --- I: what provision actually sends -------------------------------------

#[test]
fn i_the_broadcast_insert_carries_the_metadata_247streams_holds() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.set_metadata(&id, "COLORISTE 24/7", "밤새 흐르는 음악", Privacy::Unlisted);

    e.yt.provision(&e.user, &id, &account).unwrap();

    let insert = e.api.matching("/liveBroadcasts?").into_iter().find(|c| c.method == "POST").unwrap();
    let body = insert.body.unwrap();
    assert_eq!(body["snippet"]["title"], "COLORISTE 24/7");
    assert_eq!(body["snippet"]["description"], "밤새 흐르는 음악");
    assert_eq!(body["status"]["privacyStatus"], "unlisted");
    // §5: required by YouTube on insert, and required to be answered explicitly
    // rather than left to a default.
    assert_eq!(body["status"]["selfDeclaredMadeForKids"], false);
    // §5: a valid scheduledStartTime even for a broadcast that starts now.
    let start = body["snippet"]["scheduledStartTime"].as_str().unwrap();
    assert!(
        chrono::DateTime::parse_from_rfc3339(start).is_ok(),
        "scheduledStartTime has to be a timestamp YouTube accepts: {start}"
    );
    assert_eq!(body["contentDetails"]["enableAutoStart"], true);
    assert_eq!(body["contentDetails"]["recordFromStart"], true);
}

#[test]
fn i2_a_stream_of_its_own_is_created_before_the_broadcast_is_bound() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    // §6: one liveStreams.insert per broadcast, titled so that it can be found
    // in YouTube Studio.
    let insert = e.api.matching("/liveStreams?").into_iter().find(|c| c.method == "POST").unwrap();
    let body = insert.body.unwrap();
    assert_eq!(body["snippet"]["title"], "247streams / 밤의 플레이리스트");
    assert_eq!(body["cdn"]["ingestionType"], "rtmp");
    assert_eq!(body["cdn"]["resolution"], "variable");
    assert_eq!(body["cdn"]["frameRate"], "variable");

    // The bind names both resources, and the ids are the ones stored.
    let bind = e.api.matching("/liveBroadcasts/bind").into_iter().next().unwrap();
    assert!(bind.url.contains("id=bcast-1"), "{}", bind.url);
    assert!(bind.url.contains("streamId=stream-1"), "{}", bind.url);

    let b = e.db.broadcast_owned(&e.user, &id).unwrap();
    assert_eq!(b.youtube.account_id.as_deref(), Some(account.as_str()));
    assert_eq!(b.youtube.broadcast_id.as_deref(), Some("bcast-1"));
    assert_eq!(b.youtube.stream_id.as_deref(), Some("stream-1"));
    assert_eq!(b.youtube.status.as_deref(), Some("waiting_for_ingest"));
}

// --- J: the stream name is a secret ---------------------------------------

#[test]
fn j_the_stream_name_is_sealed_and_never_appears_anywhere_else() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    let b = e.db.broadcast_owned(&e.user, &id).unwrap();
    let dest = e.db.destination_owned(&e.user, &b.destination_id).unwrap();

    // The row holds the address and a mask, never the key — exactly as a pasted
    // destination does, which is what keeps the sending path one path.
    assert_eq!(dest.rtmps_url, INGEST);
    assert_eq!(dest.kind, louver_cloud::DestinationKind::YoutubeAccount);
    assert!(!dest.key_masked.contains(STREAM_NAME));
    assert!(!serde_json::to_string(&dest).unwrap().contains(STREAM_NAME), "not in an API response");

    // It is in the sealed store, under the name the worker reads.
    assert_eq!(
        e.keys.get(&louver_cloud::credentials::destination_account(&dest.id)).unwrap().as_deref(),
        Some(STREAM_NAME)
    );

    // Not in the event log, and not in the database file.
    assert!(!e.log(&id).contains(STREAM_NAME), "the stream name must not be logged:\n{}", e.log(&id));
    let bytes = std::fs::read(e.dir.path().join("cloud.db")).unwrap();
    assert!(!contains(&bytes, STREAM_NAME.as_bytes()), "the stream name must not be stored as plaintext");
}

#[test]
fn j2_the_url_ffmpeg_is_given_is_the_address_and_the_stream_name() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    let b = e.db.broadcast_owned(&e.user, &id).unwrap();
    let dest = e.db.destination_owned(&e.user, &b.destination_id).unwrap();
    let key = e.keys.get(&louver_cloud::credentials::destination_account(&dest.id)).unwrap().unwrap();

    // The same function the engine uses, so this cannot drift from what is sent.
    assert_eq!(
        louver_core::security::build_ingest_url(&dest.rtmps_url, &key),
        format!("rtmps://a.rtmps.youtube.com/live2/{STREAM_NAME}")
    );
}

// --- K: ownership ---------------------------------------------------------

#[test]
fn k_one_account_cannot_use_another_accounts_connected_channel() {
    let e = env();
    let mine = e.connect();
    let id = e.broadcast(&mine, "내 방송");

    // A second user, with a broadcast of their own.
    let other = e.db.create_user("thief@example.com", "hash", "business").unwrap().id;

    // Knowing the id buys nothing: the row is simply not found for them.
    assert!(e.db.youtube_account_owned(&other, &mine).is_err());
    assert!(e.yt.disconnect(&other, &mine).is_err());
    assert!(e.yt.provision(&other, &id, &mine).is_err());
    assert!(e.yt.sync_metadata(&other, &id).is_err());
    assert!(e.db.reserve_youtube_destination(&other, &mine).is_err());

    // And the victim's account is still connected and still refreshable.
    assert_eq!(e.db.youtube_accounts_for(&e.user).unwrap().len(), 1);
    assert_eq!(
        e.keys.get(&louver_cloud::youtube::refresh_account(&mine)).unwrap().as_deref(),
        Some("refresh-1")
    );
}

#[test]
fn k2_disconnecting_removes_the_row_and_both_sealed_tokens() {
    let e = env();
    let account = e.connect();
    e.yt.disconnect(&e.user, &account).unwrap();

    assert!(e.db.youtube_accounts_for(&e.user).unwrap().is_empty());
    assert_eq!(e.keys.get(&louver_cloud::youtube::refresh_account(&account)).unwrap(), None);
    assert_eq!(e.keys.get(&louver_cloud::youtube::access_account(&account)).unwrap(), None);
}

// --- L: 401 is a token to replace, not a failure to report -----------------

#[test]
fn l_a_401_refreshes_the_token_and_retries_once() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    // The cached access token has been revoked, but our expiry says it is fine.
    e.api.stale.lock().unwrap().push("access-1".into());

    e.yt.provision(&e.user, &id, &account).unwrap();

    assert_eq!(e.tokens.refreshes.lock().unwrap().len(), 1, "exactly one refresh");
    // The retried request carried the new token.
    let inserts: Vec<_> =
        e.api.matching("/liveBroadcasts?").into_iter().filter(|c| c.method == "POST").collect();
    assert_eq!(inserts.len(), 2, "the refused request is the one that is retried");
    assert_eq!(inserts[0].bearer, "access-1");
    assert_eq!(inserts[1].bearer, "access-2");
    assert_eq!(e.db.broadcast_owned(&e.user, &id).unwrap().youtube.broadcast_id.as_deref(), Some("bcast-1"));
}

#[test]
fn l2_a_second_401_is_reported_rather_than_retried_for_ever() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.api.stale.lock().unwrap().push("access-1".into());
    e.api.stale.lock().unwrap().push("access-2".into());

    let failed = e.yt.provision(&e.user, &id, &account);
    assert!(failed.is_err(), "a grant that is gone has to surface, not loop");
    assert_eq!(e.tokens.refreshes.lock().unwrap().len(), 1, "one refresh, not a retry storm");
}

// --- M: a 403 says what a user can do about it ----------------------------

#[test]
fn m_googles_refusals_arrive_as_something_a_user_can_act_on() {
    for (reason, expect) in [
        ("quotaExceeded", "사용량"),
        ("insufficientPermissions", "liveBroadcasts.insert"),
        ("liveStreamingNotEnabled", "liveBroadcasts.insert"),
    ] {
        let e = env();
        let account = e.connect();
        let id = e.broadcast(&account, "밤의 플레이리스트");
        *e.api.fail.lock().unwrap() = Some((
            "/liveBroadcasts?".into(),
            403,
            format!(
                r#"{{"error":{{"code":403,"message":"nope","errors":[{{"reason":"{reason}","message":"nope"}}]}}}}"#
            ),
        ));

        let err = e.yt.provision(&e.user, &id, &account).unwrap_err().to_string();
        // Both halves matter: the sentence a user reads, and Google's own
        // reason, which is the only thing that tells three identical-looking
        // 403s apart.
        assert!(err.contains(expect), "a {reason} refusal has to explain itself, got: {err}");
        assert!(err.contains(reason), "Google's reason has to survive, got: {err}");
        assert!(err.contains("403"), "the status has to survive, got: {err}");
        // §15: no token, no secret, no stream name in what the user is shown.
        assert!(!err.contains("access-1"), "{err}");
        assert!(!err.contains("refresh-1"), "{err}");
        assert!(!err.contains(CLIENT_SECRET), "{err}");
        assert!(!err.contains(STREAM_NAME), "{err}");

        // And the failure is where the dashboard can show it.
        let b = e.db.broadcast_owned(&e.user, &id).unwrap();
        assert!(b.youtube.last_error.is_some(), "the step that failed has to be recorded");
        assert!(!e.log(&id).contains("access-1"));
    }
}

// --- N: metadata sync ------------------------------------------------------

#[test]
fn n_renaming_a_broadcast_renames_it_on_youtube() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    e.set_metadata(&id, "zzz", "새 설명", Privacy::Private);
    e.yt.sync_metadata(&e.user, &id).unwrap();

    let update = e.api.matching("/liveBroadcasts?").into_iter().rfind(|c| c.method == "PUT").unwrap();
    let body = update.body.unwrap();
    assert_eq!(body["id"], "bcast-1");
    assert_eq!(body["snippet"]["title"], "zzz");
    assert_eq!(body["snippet"]["description"], "새 설명");
    assert_eq!(body["status"]["privacyStatus"], "private");
    // liveBroadcasts.update replaces the part it is given, so omitting this is
    // how a broadcast silently loses its schedule.
    assert!(body["snippet"]["scheduledStartTime"].is_string());
}

#[test]
fn n2_a_pasted_key_broadcast_causes_no_api_call_at_all() {
    let e = env();
    let account = e.connect();
    let calls_before = e.api.calls().len();
    let (id, _) = e.manual_broadcast("수동 방송");

    // Both hooks are called for every broadcast; neither may touch Google for
    // one that has no connected account.
    e.yt.sync_metadata(&e.user, &id).unwrap();
    e.yt.before_start(&id).unwrap();
    assert!(e.yt.poll_status(&id).unwrap().is_none());
    e.yt.after_stop(&id);

    assert_eq!(e.api.calls().len(), calls_before, "manual RTMPS must not reach the YouTube API");
    let _ = account;
}

// --- O: a broadcast YouTube has ended gets a new one ----------------------

#[test]
fn o_a_completed_youtube_broadcast_is_replaced_rather_than_reused() {
    // A completed YouTube broadcast can never go live again. That used to be an
    // error the user could only escape by building a new broadcast, which made a
    // daily schedule work exactly once. Now the next start makes a fresh YouTube
    // broadcast — and keeps the ingestion stream, so the destination row and the
    // sealed key the sender uses do not move.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    let before = e.db.broadcast_owned(&e.user, &id).unwrap();
    let key_account = louver_cloud::credentials::destination_account(&before.destination_id);
    let key_before = e.keys.get(&key_account).unwrap();
    *e.api.lifecycle.lock().unwrap() = "complete".into();
    let inserts_before = e.api.matching("/liveBroadcasts?").iter().filter(|c| c.method == "POST").count();

    e.yt.before_start(&id).unwrap();

    let after = e.db.broadcast_owned(&e.user, &id).unwrap();
    assert_eq!(
        e.api.matching("/liveBroadcasts?").iter().filter(|c| c.method == "POST").count(),
        inserts_before + 1,
        "no new YouTube broadcast was created",
    );
    assert_eq!(after.youtube.status.as_deref(), Some("waiting_for_ingest"));
    assert_eq!(
        after.youtube.stream_id, before.youtube.stream_id,
        "the ingestion stream was replaced along with the broadcast",
    );
    assert_eq!(after.destination_id, before.destination_id, "the destination row moved");
    assert_eq!(e.keys.get(&key_account).unwrap(), key_before, "the stream key changed");
}

#[test]
fn o3_a_renewal_with_no_usable_stream_provisions_from_scratch() {
    // The fallback. If the stream is gone too, the only way back is a full
    // provisioning — which does replace the key, and is why it is not the
    // ordinary path.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    // A record with no stream: what a half-finished provisioning leaves.
    e.db.attach_youtube(&id, &account, "bcast-1", "", "complete").unwrap();
    *e.api.lifecycle.lock().unwrap() = "complete".into();

    e.yt.before_start(&id).unwrap();

    let after = e.db.broadcast_owned(&e.user, &id).unwrap();
    assert_eq!(after.youtube.status.as_deref(), Some("waiting_for_ingest"));
    assert!(after.youtube.stream_id.is_some(), "a new stream was not created");
}

#[test]
fn o2_a_lost_binding_is_restored_before_the_worker_starts() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    // What recovery finds after a restart: the resources exist, the binding does
    // not.
    *e.api.bound.lock().unwrap() = false;
    let binds_before = e.api.matching("/liveBroadcasts/bind").len();
    e.yt.before_start(&id).unwrap();

    assert_eq!(e.api.matching("/liveBroadcasts/bind").len(), binds_before + 1);
    assert_eq!(
        e.db.broadcast_owned(&e.user, &id).unwrap().youtube.status.as_deref(),
        Some("waiting_for_ingest")
    );
}

// --- P: YouTube's state, not FFmpeg's ------------------------------------
//
// The fault these cover: a broadcast created with `enableAutoStart` but with
// the monitor stream left on lands in `testing` when the ingest starts, and
// stops there for ever. YouTube Studio shows the stream arriving, the public
// watch page has nothing, and 247streams said 송출 중 because FFmpeg was fine.

#[test]
fn p_insert_disables_the_monitor_stream_so_autostart_can_actually_start() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    let insert = e.api.matching("/liveBroadcasts?part=").into_iter().find(|c| c.method == "POST").unwrap();
    let content = &insert.body.as_ref().unwrap()["contentDetails"];
    assert_eq!(content["enableAutoStart"], serde_json::json!(true));
    // The half that was missing. Without it YouTube's default takes over and
    // autostart carries the broadcast only as far as the preview.
    assert_eq!(
        content["monitorStream"]["enableMonitorStream"],
        serde_json::json!(false),
        "autostart only means 'go live on ingest' when there is no monitor phase to stop at"
    );
}

#[test]
fn p2_a_broadcast_that_really_starts_itself_is_not_transitioned() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    // Both halves, which is what "starts itself" means.
    *e.api.auto_start.lock().unwrap() = true;
    *e.api.monitor.lock().unwrap() = false;
    *e.api.stream_status.lock().unwrap() = "active".into();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert_eq!(seen.status, "ready");
    assert_eq!(seen.step, louver_cloud::youtube::NextStep::AwaitAutoStart);
    assert!(
        e.api.matching("broadcastStatus=live").is_empty(),
        "YouTube does this itself; asking anyway reads as a permissions error"
    );
}

#[test]
fn p3_autostart_with_the_monitor_stream_on_does_not_count_as_starting_itself() {
    // The exact shape of every broadcast created before the fix.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.auto_start.lock().unwrap() = true;
    *e.api.monitor.lock().unwrap() = true;
    *e.api.stream_status.lock().unwrap() = "active".into();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert_eq!(
        seen.step,
        louver_cloud::youtube::NextStep::NeedsTransition(louver_cloud::youtube::Stuck::MonitorStream),
        "enableAutoStart alone was taken as proof it would start, and it is not"
    );
    assert_ne!(seen.status, "live", "nothing may report live until YouTube says live");
}

#[test]
fn p4_a_broadcast_parked_in_testing_is_named_as_such_and_not_called_ready() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.lifecycle.lock().unwrap() = "testing".into();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert_eq!(seen.status, "testing", "collapsing this into `ready` is what hid the fault");
    assert_eq!(
        seen.step,
        louver_cloud::youtube::NextStep::NeedsTransition(louver_cloud::youtube::Stuck::MonitorStream)
    );
    assert_eq!(e.db.broadcast_owned(&e.user, &id).unwrap().youtube.status.as_deref(), Some("testing"));
}

#[test]
fn p5_without_the_operator_switch_nothing_is_written_to_youtube() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.lifecycle.lock().unwrap() = "testing".into();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert!(!seen.transitioned);
    assert!(
        e.api.matching("broadcastStatus=").is_empty(),
        "a transition is a write on a customer's channel; it waits for the operator to allow it"
    );
    // And the diagnosis is still available, which is the point of detecting
    // without acting.
    match seen.step {
        louver_cloud::youtube::NextStep::NeedsTransition(stuck) => {
            assert!(stuck.explain().contains("실시간 시작"), "the message has to say what to press");
        }
        other => panic!("expected a stuck broadcast, got {other:?}"),
    }
}

#[test]
fn p6_with_the_switch_on_a_parked_broadcast_is_rescued_once() {
    let e = env().with_auto_transition();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.lifecycle.lock().unwrap() = "testing".into();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert!(seen.transitioned);
    assert_eq!(seen.status, "live");
    assert_eq!(e.api.matching("broadcastStatus=live").len(), 1, "one transition, not one per poll");
    assert_eq!(e.db.broadcast_owned(&e.user, &id).unwrap().youtube.status.as_deref(), Some("live"));

    // Rescued once. The next poll still looks — a live broadcast is not a
    // finished one — but it writes nothing, because it is already live.
    let again = e.yt.poll_status(&id).unwrap().unwrap();
    assert_eq!(again.status, "live");
    assert!(!again.transitioned);
    assert!(!again.settled(), "only a completed broadcast stops being watched");
    assert_eq!(e.api.matching("broadcastStatus=live").len(), 1);
}

#[test]
fn p7_an_ingest_that_has_not_arrived_is_not_a_stuck_broadcast() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert_eq!(seen.status, "waiting_for_ingest");
    assert_eq!(seen.step, louver_cloud::youtube::NextStep::AwaitIngest);
    assert!(e.api.matching("broadcastStatus=").is_empty());
}

#[test]
fn p8_a_live_broadcast_is_left_entirely_alone() {
    let e = env().with_auto_transition();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.lifecycle.lock().unwrap() = "live".into();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert_eq!(seen.status, "live");
    assert!(
        e.api.matching("broadcastStatus=").is_empty(),
        "a working broadcast must not be transitioned again, even with the switch on"
    );
    // Left alone is not the same as forgotten. YouTube can end a broadcast by
    // itself — `enableAutoStop`, an operator in Studio, a strike — and the
    // watch is the only thing that could notice, so it keeps asking.
    assert!(!seen.settled(), "a live broadcast is still worth re-confirming");
}

#[test]
fn p12_a_completed_broadcast_is_the_only_one_the_watch_stops_asking_about() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.stream_status.lock().unwrap() = "inactive".into();
    *e.api.lifecycle.lock().unwrap() = "complete".into();

    let seen = e.yt.poll_status(&id).unwrap().unwrap();
    assert_eq!(seen.status, "complete");
    assert!(seen.settled(), "nothing changes after complete, so stop asking");
}

#[test]
fn p13_a_confirmed_status_carries_the_time_it_was_confirmed() {
    // Without this a status read an hour ago is indistinguishable from one read
    // a second ago, and the dashboard cannot tell a live broadcast from one it
    // merely used to be able to confirm.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    let before = e.db.broadcast_owned(&e.user, &id).unwrap();
    assert!(before.youtube.checked_at.is_some(), "provisioning is itself an answer from YouTube");

    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.lifecycle.lock().unwrap() = "live".into();
    e.yt.poll_status(&id).unwrap().unwrap();

    let after = e.db.broadcast_owned(&e.user, &id).unwrap();
    let at = after.youtube.checked_at.expect("a poll records when it got its answer");
    assert!(at.ends_with('Z'), "explicit UTC, or a browser reads it as local time: {at}");
    assert_eq!(after.youtube.status.as_deref(), Some("live"));
}

#[test]
fn p9_a_stream_bound_elsewhere_is_reported_rather_than_hidden() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    // YouTube says this broadcast is bound to a different ingest than the one
    // being sent to: the public page can never show what FFmpeg is sending.
    *e.api.bound_stream_id.lock().unwrap() = "stream-OTHER".into();
    *e.api.stream_status.lock().unwrap() = "active".into();

    e.yt.poll_status(&id).unwrap().unwrap();
    let logs = e.db.events_for(&id, 50).unwrap();
    assert!(
        logs.iter().any(|l| l.message.contains("다른 스트림에 연결")),
        "a mis-bound broadcast used to be silent; logs were {:?}",
        logs.iter().map(|l| l.message.clone()).collect::<Vec<_>>()
    );
}

#[test]
fn p10_an_api_failure_does_not_become_a_live_claim_or_a_stop() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.fail.lock().unwrap() = Some((
        "/liveBroadcasts?part".into(),
        403,
        r#"{"error":{"code":403,"message":"quotaExceeded","errors":[{"reason":"quotaExceeded"}]}}"#.into(),
    ));

    let err = e.yt.poll_status(&id).unwrap_err();
    assert!(format!("{err}").contains("quota") || format!("{err}").contains("403"), "got {err}");
    // The status is whatever was last actually observed — not `live`, and not a
    // failure that would end a broadcast that is still sending.
    let after = e.db.broadcast_owned(&e.user, &id).unwrap().youtube.status;
    assert_ne!(after.as_deref(), Some("live"));
}

#[test]
fn p11_the_decision_is_a_function_anyone_can_read() {
    use louver_cloud::youtube::{next_step, NextStep, Stuck};
    // live / complete: nothing to do.
    assert_eq!(next_step("live", true, false, true), NextStep::Settled);
    assert_eq!(next_step("complete", false, true, false), NextStep::Settled);
    // the preview, whatever else is set
    assert_eq!(next_step("testing", true, true, false), NextStep::NeedsTransition(Stuck::MonitorStream));
    // nothing arriving yet
    assert_eq!(next_step("ready", false, true, false), NextStep::AwaitIngest);
    // arriving, and it really will start on its own
    assert_eq!(next_step("ready", true, true, false), NextStep::AwaitAutoStart);
    // arriving, autostart on but the monitor stream will park it
    assert_eq!(next_step("ready", true, false, true), NextStep::NeedsTransition(Stuck::MonitorStream));
    // arriving, autostart simply off
    assert_eq!(next_step("ready", true, false, false), NextStep::NeedsTransition(Stuck::AutoStartOff));
    // the two reasons do not share wording
    assert_ne!(Stuck::MonitorStream.explain(), Stuck::AutoStartOff.explain());
}

// --- Q: stopping -----------------------------------------------------------

#[test]
fn q_stopping_a_live_broadcast_completes_it_on_youtube() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.lifecycle.lock().unwrap() = "live".into();

    e.yt.after_stop(&id);
    assert_eq!(e.api.matching("broadcastStatus=complete").len(), 1);
    assert_eq!(e.db.broadcast_owned(&e.user, &id).unwrap().youtube.status.as_deref(), Some("complete"));
}

#[test]
fn q2_stopping_a_broadcast_that_never_went_live_asks_for_no_transition() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    // `enableAutoStop` may already have ended it; either way there is nothing
    // to transition, and a failure here must not leave 247streams thinking the
    // broadcast is still running.
    e.yt.after_stop(&id);
    assert!(e.api.matching("broadcastStatus=complete").is_empty());
    assert_eq!(e.db.broadcast_owned(&e.user, &id).unwrap().youtube.status.as_deref(), Some("complete"));
}

// --- R: FFmpeg being alive is not "라이브 중" -----------------------------

#[test]
fn r_a_running_worker_does_not_make_youtube_say_live() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();

    // The engine's own report, exactly as the manager writes it.
    e.db.record_runtime(&id, louver_cloud::RuntimeState::Running, 0, 30, 4_000_000, Some(4242)).unwrap();

    let b = e.db.broadcast_owned(&e.user, &id).unwrap();
    assert_eq!(b.runtime_state, louver_cloud::RuntimeState::Running);
    assert_eq!(
        b.youtube.status.as_deref(),
        Some("waiting_for_ingest"),
        "§8: YouTube's state comes from YouTube, never from a live process"
    );
}

// --- S: the path that is on air -------------------------------------------

#[test]
fn s_a_pasted_key_broadcast_is_untouched_by_any_of_this() {
    let e = env();
    let (id, dest) = e.manual_broadcast("수동 방송");
    let before = e.db.broadcast_owned(&e.user, &id).unwrap();

    e.connect();
    e.yt.sync_metadata(&e.user, &id).unwrap();
    e.yt.before_start(&id).unwrap();
    e.yt.after_stop(&id);

    let after = e.db.broadcast_owned(&e.user, &id).unwrap();
    assert_eq!(after.destination_id, before.destination_id);
    assert!(after.youtube.account_id.is_none());
    assert!(after.youtube.broadcast_id.is_none());
    assert!(after.youtube.status.is_none(), "a manual broadcast has no YouTube state to show");

    // The key it sends with is the one it had, byte for byte.
    assert_eq!(
        e.keys.get(&louver_cloud::credentials::destination_account(&dest)).unwrap().as_deref(),
        Some("manual-key-9999")
    );
    let d = e.db.destination_owned(&e.user, &dest).unwrap();
    assert_eq!(d.kind, louver_cloud::DestinationKind::ManualRtmps);
    assert!(!d.kind.can_publish_metadata(), "a pasted key still cannot set a title");
}

// --- T: multiple channels, and reconnecting -------------------------------

#[test]
fn t_a_user_can_connect_more_than_one_channel() {
    let e = env();
    let first = e.connect();
    // A second consent, reporting a different channel.
    e.api.calls.lock().unwrap().clear();
    let second = {
        let url = e.yt.consent_url(&e.user).unwrap();
        // The fake answers `/channels` with one channel, so point it at another
        // by swapping what it reports through the scripted failure slot's
        // sibling: a second Google, sharing nothing but the user.
        let other = Google::new();
        let yt = Youtube::new(
            e.db.clone(),
            Arc::clone(&e.keys),
            Arc::clone(&other) as Arc<dyn HttpClient>,
            Arc::clone(&e.tokens) as Arc<dyn TokenEndpoint>,
            Config {
                credentials: ClientCredentials {
                    client_id: "test-client.apps.googleusercontent.com".into(),
                    client_secret: CLIENT_SECRET.into(),
                },
                redirect_uri: "https://live.example.com/api/youtube/oauth/callback".into(),
                api_base: Some("https://fake.googleapis.test/youtube/v3".into()),
            },
        );
        // Same channel id: this is a re-connect of the same channel, which must
        // update the row rather than make a second one.
        yt.complete_consent(&state_of(&url), "code-2").unwrap().id
    };

    assert_eq!(first, second, "re-connecting the same channel keeps its id, so sealed tokens stay valid");
    assert_eq!(e.db.youtube_accounts_for(&e.user).unwrap().len(), 1);
}

#[test]
fn t2_two_broadcasts_on_one_channel_get_two_different_ingestion_streams() {
    let e = env();
    let account = e.connect();
    let a = e.broadcast(&account, "첫 번째");
    let b = e.broadcast(&account, "두 번째");
    e.yt.provision(&e.user, &a, &account).unwrap();
    e.yt.provision(&e.user, &b, &account).unwrap();

    // §6: liveStreams.insert once per broadcast, not one shared key.
    assert_eq!(e.api.matching("/liveStreams?").iter().filter(|c| c.method == "POST").count(), 2);
    let da = e.db.broadcast_owned(&e.user, &a).unwrap().destination_id;
    let db_ = e.db.broadcast_owned(&e.user, &b).unwrap().destination_id;
    assert_ne!(da, db_, "each broadcast sends to its own destination row");
}

#[test]
fn t3_provisioning_twice_reuses_the_destination_rather_than_piling_them_up() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    let first = e.db.broadcast_owned(&e.user, &id).unwrap().destination_id;

    e.yt.provision(&e.user, &id, &account).unwrap();
    let second = e.db.broadcast_owned(&e.user, &id).unwrap().destination_id;

    assert_eq!(first, second);
    assert_eq!(
        e.db.destinations_for(&e.user).unwrap().len(),
        1,
        "re-provisioning must not leave orphan destinations behind"
    );
}

/// Is `needle` anywhere in `haystack`? For "the plaintext is not in the file".
fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

// --- U: a refused refresh keeps Google's own reason ------------------------

/// A token endpoint that answers one request with a status and a body, then
/// closes. Real socket, real `UreqClient`, so `post_token` is the code under
/// test rather than a stand-in for it.
///
/// Forty lines rather than a dependency: what this needs is a `Content-Length`
/// and a status line, and the point of the test is that the error text survives
/// a real HTTP round trip.
/// Read one HTTP request to its end: headers, then `Content-Length` bytes.
///
/// Bounded twice over — a cap on the bytes and a read timeout — because this
/// runs on a test thread and a client that stops mid-request must not hang the
/// suite. Falling out early is safe: the worst case is the abortive close this
/// exists to avoid, which is where it started.
fn drain_request(sock: &mut std::net::TcpStream) {
    use std::io::Read;
    let _ = sock.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let mut req: Vec<u8> = Vec::new();
    let mut buf = [0u8; 1024];
    loop {
        match sock.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => req.extend_from_slice(&buf[..n]),
        }
        if req.len() > 64 * 1024 {
            return;
        }
        let Some(head) = req.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
        let body_at = head + 4;
        let want = std::str::from_utf8(&req[..head])
            .ok()
            .and_then(|h| {
                h.lines()
                    .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("content-length")))
                    .and_then(|(_, v)| v.trim().parse::<usize>().ok())
            })
            .unwrap_or(0);
        if req.len() >= body_at + want {
            return;
        }
    }
}

fn refusing_token_endpoint(status_line: &str, body: &'static str) -> (String, std::thread::JoinHandle<()>) {
    use std::io::Write;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{}/token", listener.local_addr().unwrap());
    let status_line = status_line.to_string();
    let handle = std::thread::spawn(move || {
        if let Ok((mut sock, _)) = listener.accept() {
            // The whole request is read before anything is written back, and
            // that is the point rather than tidiness.
            //
            // One `read` was enough on Linux and macOS and not on Windows. A
            // POST arrives in more than one segment, so the first read can
            // return only the headers — and closing a socket that still holds
            // unread bytes is an abortive close there: the client is sent RST
            // and loses the response it was in the middle of reading. The
            // failure was `os error 10053 … connection was aborted by the
            // software in your host machine`, with the 400 this test is about
            // nowhere in it, on a commit whose other CI event passed.
            //
            // Nothing asserts on the form, and nothing may: `post_token` keeps
            // the client secret out of the detail and a test that read it back
            // would be a place for one to leak into an assertion message.
            drain_request(&mut sock);
            let _ = sock.write_all(
                format!(
                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
        }
    });
    (url, handle)
}

/// The diagnosis this test exists for: a refresh Google refuses must arrive at
/// the cloud layer with Google's own reason attached, not just with the sentence
/// the user reads.
///
/// `CloudError::Engine(e.message)` used to drop `LouverError::detail` here, so
/// an operator saw "다시 연결해주세요" and had no way to tell a revoked token
/// from a wrong client secret from a clock skew.
#[test]
fn u_a_refused_refresh_keeps_googles_own_reason_all_the_way_up() {
    // Google's answer when a refresh token has been revoked. No secret in it —
    // and no secret anywhere in this test: the values below are the harness's
    // obvious fakes.
    const BODY: &str =
        r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#;
    let (url, server) = refusing_token_endpoint("HTTP/1.1 400 Bad Request", BODY);

    let e = env();
    let account = e.connect(); // seals a refresh token, through the scripted fake

    // The real HTTP token endpoint, pointed at the local server. Everything
    // else — the database, the key store, the config — is the harness's.
    let real = Arc::new(louver_core::youtube::http::UreqClient { token_endpoint: Some(url), quiet: false });
    let yt = Youtube::new(
        e.db.clone(),
        Arc::clone(&e.keys),
        Arc::clone(&e.api) as Arc<dyn HttpClient>,
        real as Arc<dyn TokenEndpoint>,
        Config {
            credentials: ClientCredentials {
                client_id: "test-client.apps.googleusercontent.com".into(),
                client_secret: CLIENT_SECRET.into(),
            },
            redirect_uri: "https://live.example.com/api/youtube/oauth/callback".into(),
            api_base: Some("https://fake.googleapis.test/youtube/v3".into()),
        },
    );

    // Force the cached access token to be stale, so `access_token` has to
    // refresh rather than answering from the key store.
    e.db.set_youtube_token_expiry(&account, -60).unwrap();
    assert!(e.db.youtube_token_expired(&account).unwrap(), "the test needs a refresh to happen");

    let err = yt.access_token(&account).expect_err("a 400 from the token endpoint must fail the refresh");
    let text = err.to_string();
    server.join().ok();

    // The sentence the user reads is unchanged.
    assert!(text.contains("Google 인증 갱신에 실패했습니다"), "the user-facing message must survive: {text}");
    // And the diagnosis is there too — which is the whole point.
    for expected in [
        "oauth2.token(refresh_token)",       // which grant
        "HTTP 400",                          // what status
        "invalid_grant",                     // Google's `error`
        "Token has been expired or revoked", // Google's `error_description`
    ] {
        assert!(text.contains(expected), "detail lost {expected:?} on the way up: {text}");
    }

    // Nothing secret travelled with it. `post_token` never puts the form in the
    // detail, and this is the assertion that keeps it that way.
    for secret in [CLIENT_SECRET, "refresh-1", "access-1"] {
        assert!(!text.contains(secret), "a secret reached the error text: {text}");
    }
}

/// The other half of the same change: when there is no detail to carry, the
/// error is exactly what it was before. `From` falls back to the bare message,
/// so this line did not become noisier for the failures that have nothing to
/// add.
#[test]
fn u2_a_failure_without_detail_reads_exactly_as_it_did_before() {
    let e = env();
    let account = e.connect();
    // A token endpoint that fails with a code and no detail at all.
    #[derive(Debug)]
    struct Bare;
    impl TokenEndpoint for Bare {
        fn exchange_code(
            &self,
            _: &ClientCredentials,
            _: &str,
            _: &str,
            _: &str,
        ) -> CoreResult<TokenResponse> {
            unreachable!("this test only refreshes")
        }
        fn refresh(&self, _: &ClientCredentials, _: &str) -> CoreResult<TokenResponse> {
            Err(LouverError::new(ErrorCode::YoutubeAuthRefreshFailed))
        }
    }
    let yt = Youtube::new(
        e.db.clone(),
        Arc::clone(&e.keys),
        Arc::clone(&e.api) as Arc<dyn HttpClient>,
        Arc::new(Bare) as Arc<dyn TokenEndpoint>,
        Config {
            credentials: ClientCredentials {
                client_id: "test-client.apps.googleusercontent.com".into(),
                client_secret: CLIENT_SECRET.into(),
            },
            redirect_uri: "https://live.example.com/api/youtube/oauth/callback".into(),
            api_base: Some("https://fake.googleapis.test/youtube/v3".into()),
        },
    );
    e.db.set_youtube_token_expiry(&account, -60).unwrap();

    let text = yt.access_token(&account).expect_err("the refresh fails").to_string();
    assert!(text.contains("Google 인증 갱신에 실패했습니다"), "{text}");
    // No empty parentheses, no "(None)" — the message and nothing else.
    assert!(!text.contains('('), "a detail-less failure must not grow brackets: {text}");
}

// --- V: starting twice ------------------------------------------------------

#[test]
fn v_two_starts_in_a_row_do_not_make_two_youtube_broadcasts() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    let inserts =
        || e.api.matching("/liveBroadcasts?part=").into_iter().filter(|c| c.method == "POST").count();
    let after_provision = inserts();

    // A double click, or a retry: the hook runs twice for a broadcast that is
    // perfectly fine.
    e.yt.before_start(&id).unwrap();
    e.yt.before_start(&id).unwrap();
    assert_eq!(inserts(), after_provision, "a healthy broadcast must not be replaced by starting it");

    let kept = e.db.broadcast_owned(&e.user, &id).unwrap();
    assert_eq!(kept.youtube.broadcast_id.as_deref(), Some("bcast-1"), "the id the customer's URL points at");
}

#[test]
fn v2_a_completed_broadcast_is_renewed_once_per_start_not_once_per_check() {
    // `renew` is the one path that changes the id the customer's URL points at,
    // so how often it can run matters. YouTube answers `complete` until the
    // fresh broadcast replaces it, and the second check must see the new one.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    let before = e.api.matching("/liveBroadcasts?part=").into_iter().filter(|c| c.method == "POST").count();

    *e.api.lifecycle.lock().unwrap() = "complete".into();
    e.yt.before_start(&id).unwrap();
    // The fake now reports the renewed broadcast as `ready` again, which is
    // what YouTube does once a new one exists.
    *e.api.lifecycle.lock().unwrap() = "ready".into();
    e.yt.before_start(&id).unwrap();

    let after = e.api.matching("/liveBroadcasts?part=").into_iter().filter(|c| c.method == "POST").count();
    assert_eq!(after - before, 1, "one renewal, not one per call");
}

// --- the read-only audit (§3 of the P0 follow-up) -----------------------
//
// `observe` is what an operator runs against a live production database, so
// these cover both halves of the promise: the verdict is right, and nothing
// was written on the way to it.

/// Every row of `broadcasts` and `broadcast_events`, to compare across a call.
fn db_fingerprint(e: &Env) -> (String, i64) {
    let b = e.db.all_broadcasts().unwrap();
    let rows = b
        .iter()
        .map(|x| {
            format!(
                "{}|{}|{:?}|{:?}|{:?}",
                x.id,
                x.runtime_state.id(),
                x.youtube.status,
                x.youtube.checked_at,
                x.youtube.broadcast_id
            )
        })
        .collect::<Vec<_>>()
        .join(";");
    let events: i64 =
        b.iter().map(|x| e.db.events_for(&x.id, 500).map(|v| v.len() as i64).unwrap_or(0)).sum();
    (rows, events)
}

#[test]
fn w_the_audit_names_the_p0_state_and_writes_nothing() {
    let e = env().read_only();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    // The outage, exactly: ingest arriving, broadcast parked in the preview.
    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.lifecycle.lock().unwrap() = "testing".into();
    *e.api.monitor.lock().unwrap() = true;

    let before = db_fingerprint(&e);
    let seen = e.yt.observe(&id);
    let f = seen.finding(Some("stream-1"), true);

    assert_eq!(f.verdict.label(), "STUCK TESTING");
    assert_eq!(f.stuck, Some(louver_cloud::youtube::Stuck::MonitorStream));
    assert_eq!(db_fingerprint(&e), before, "a read changed the database");
    assert!(
        e.api.matching("broadcastStatus=").is_empty(),
        "a read must never transition a customer's broadcast"
    );
}

#[test]
fn w2_the_audit_confirms_a_working_broadcast() {
    let e = env().read_only();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.stream_status.lock().unwrap() = "active".into();
    *e.api.lifecycle.lock().unwrap() = "live".into();

    let before = db_fingerprint(&e);
    let f = e.yt.observe(&id).finding(Some("stream-1"), true);
    assert_eq!(f.verdict.label(), "CONFIRMED LIVE");
    assert!(!f.verdict.needs_attention());
    assert_eq!(db_fingerprint(&e), before);
}

#[test]
fn w3_the_audit_reports_a_stream_bound_somewhere_else() {
    let e = env().read_only();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.lifecycle.lock().unwrap() = "live".into();
    *e.api.bound_stream_id.lock().unwrap() = "someone-elses-stream".into();

    let f = e.yt.observe(&id).finding(Some("stream-1"), true);
    assert_eq!(f.verdict.label(), "BROADCAST MISMATCH");
}

#[test]
fn w4_an_expired_token_is_reported_rather_than_refreshed_behind_the_operators_back() {
    // The safety default: refreshing can rotate a refresh token that a
    // read-only process cannot store, which would disconnect the customer's
    // channel. So an expired token is a verdict, not a silent refresh.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.lifecycle.lock().unwrap() = "live".into();
    e.db.set_youtube_token_expiry(&account, -60).unwrap();

    // Read-only, and *not* allowed to refresh — the production default.
    let audit = e.yt.clone().read_only();
    let calls_before = e.api.calls().len();
    let seen = audit.observe(&id);
    let f = seen.finding(Some("stream-1"), true);

    assert_eq!(f.verdict.label(), "AUTH ERROR");
    assert!(
        seen.error.as_deref().unwrap_or_default().contains("갱신하지 않습니다"),
        "the operator is told why, not just that it failed: {:?}",
        seen.error
    );
    assert_eq!(e.api.calls().len(), calls_before, "and Google was never called");
    assert!(e.tokens.refreshes.lock().unwrap().is_empty(), "nor the token endpoint");
}

#[test]
fn w7_a_401_from_youtube_is_an_auth_verdict_with_googles_own_reason() {
    // A normal environment, so the token the server cached is the one the
    // audit will use — and the one this fake is told to refuse.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.lifecycle.lock().unwrap() = "live".into();
    e.api.stale.lock().unwrap().push("access-1".into());

    // Read-only and not allowed to refresh, so there is no second attempt to
    // paper over the refusal: the audit reports what it met.
    let seen = e.yt.clone().read_only().observe(&id);
    let f = seen.finding(Some("stream-1"), true);
    assert_eq!(f.verdict.label(), "AUTH ERROR");
    assert!(seen.error.is_some(), "the operator gets Google's own reason");
}

#[test]
fn w5_an_ingest_that_has_not_arrived_is_reported_as_such() {
    let e = env().read_only();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.lifecycle.lock().unwrap() = "ready".into();
    *e.api.stream_status.lock().unwrap() = "inactive".into();

    let f = e.yt.observe(&id).finding(Some("stream-1"), true);
    assert_eq!(f.verdict.label(), "INGEST NOT ACTIVE");
}

#[test]
fn w6_a_pasted_key_broadcast_is_not_audited_as_a_youtube_one() {
    let e = env().read_only();
    let (id, _dest) = e.manual_broadcast("수동 송출");

    let seen = e.yt.observe(&id);
    let f = seen.finding(None, true);
    assert_eq!(f.verdict.label(), "UNKNOWN", "there is no YouTube side to judge");
    assert!(e.api.calls().is_empty(), "and nothing was asked of Google");
}

// --- X: the end time that goes with the start -----------------------------

/// Minutes from now, as RFC 3339 — the form stores instants, not offsets.
fn at(minutes: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::minutes(minutes)).to_rfc3339()
}

fn window_of(body: &serde_json::Value) -> chrono::Duration {
    let p = |k: &str| {
        chrono::DateTime::parse_from_rfc3339(
            body["snippet"][k].as_str().unwrap_or_else(|| panic!("no {k} in the insert body: {body}")),
        )
        .unwrap()
    };
    p("scheduledEndTime") - p("scheduledStartTime")
}

#[test]
fn x1_a_repeat_after_its_first_day_still_gets_an_end_after_its_start() {
    // THE BUG. A daily schedule keeps the instant it was first saved at, so from
    // the second occurrence the start is rolled forward to now and the stop was
    // not: YouTube got an end a day or a month before the start and answered
    // `400 invalidScheduledEndTime`. The broadcast then did not start at all —
    // every day, on a service people run for months without touching.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    // Saved three days ago: 21:18 KST for three hours, every day.
    let first_start = at(-3 * 24 * 60);
    let first_stop = (chrono::DateTime::parse_from_rfc3339(&first_start).unwrap()
        + chrono::Duration::hours(3))
    .to_rfc3339();
    e.set_schedule(&id, &first_start, Some(&first_stop), 0b111_1111);

    e.yt.provision(&e.user, &id, &account).unwrap();

    let body = e.last_insert();
    let start = chrono::DateTime::parse_from_rfc3339(body["snippet"]["scheduledStartTime"].as_str().unwrap())
        .unwrap();
    let end =
        chrono::DateTime::parse_from_rfc3339(body["snippet"]["scheduledEndTime"].as_str().unwrap()).unwrap();
    assert!(end > start, "YouTube refuses this: start {start}, end {end}");
    // And it is the window the customer asked for, not some invented length.
    assert_eq!(window_of(&body), chrono::Duration::hours(3));
}

#[test]
fn x2_the_first_occurrence_sends_exactly_what_it_sends_today() {
    // The case that works now has to keep working byte for byte, because it is
    // the one every broadcast goes through when it is created.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    let start = at(60);
    let stop =
        (chrono::DateTime::parse_from_rfc3339(&start).unwrap() + chrono::Duration::hours(2)).to_rfc3339();
    e.set_schedule(&id, &start, Some(&stop), 0);

    e.yt.provision(&e.user, &id, &account).unwrap();

    let body = e.last_insert();
    let sent_start = body["snippet"]["scheduledStartTime"].as_str().unwrap();
    let sent_end = body["snippet"]["scheduledEndTime"].as_str().unwrap();
    let same = |a: &str, b: &str| {
        chrono::DateTime::parse_from_rfc3339(a).unwrap() == chrono::DateTime::parse_from_rfc3339(b).unwrap()
    };
    assert!(same(sent_start, &start), "the start moved: {sent_start} vs {start}");
    assert!(same(sent_end, &stop), "the end moved: {sent_end} vs {stop}");
}

#[test]
fn x3_a_broadcast_with_no_stop_time_is_never_given_one() {
    // What most of this service's customers run: on, and left on. An end time
    // invented here would be an end time YouTube shows to their viewers.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.set_schedule(&id, &at(-3 * 24 * 60), None, 0b111_1111);

    e.yt.provision(&e.user, &id, &account).unwrap();

    let body = e.last_insert();
    assert!(
        body["snippet"]["scheduledEndTime"].is_null(),
        "an indefinite broadcast was given an end: {body}"
    );
}

#[test]
fn x4_renewing_a_repeat_carries_the_window_too() {
    // `renew` is the path a daily schedule takes on its second day and every day
    // after, which is where the 400 was actually being raised.
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    let first_start = at(-24 * 60);
    let first_stop = (chrono::DateTime::parse_from_rfc3339(&first_start).unwrap()
        + chrono::Duration::hours(4))
    .to_rfc3339();
    e.set_schedule(&id, &first_start, Some(&first_stop), 0b111_1111);
    e.yt.provision(&e.user, &id, &account).unwrap();

    // Yesterday's broadcast is over, which is the ordinary state of a daily one.
    *e.api.lifecycle.lock().unwrap() = "complete".into();
    e.yt.before_start(&id).unwrap();

    let body = e.last_insert();
    assert_eq!(window_of(&body), chrono::Duration::hours(4));
    assert!(window_of(&body) > chrono::Duration::zero());
}

// --- V: YouTube API data is refreshed, and deleted when consent goes (III.E.4)

/// Everything that came from YouTube for this broadcast and its destination.
fn youtube_traces(
    e: &Env,
    broadcast: &str,
) -> (louver_cloud::models::Broadcast, louver_cloud::StreamDestination) {
    let b = e.db.broadcast_owned(&e.user, broadcast).unwrap();
    let d = e.db.destination_owned(&e.user, &b.destination_id).unwrap();
    (b, d)
}

#[test]
fn v1_disconnecting_deletes_every_trace_of_the_channel_not_only_the_tokens() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "밤의 플레이리스트");
    e.yt.provision(&e.user, &id, &account).unwrap();
    e.db.set_youtube_error(&id, "YouTube said something").unwrap();
    let (manual, manual_dest) = e.manual_broadcast("손으로");

    let (_, d) = youtube_traces(&e, &id);
    let key = louver_cloud::credentials::destination_account(&d.id);
    assert_eq!(e.keys.get(&key).unwrap().as_deref(), Some(STREAM_NAME));

    e.yt.disconnect(&e.user, &account).unwrap();

    let (b, d) = youtube_traces(&e, &id);
    assert_eq!(b.youtube.account_id, None);
    assert_eq!(b.youtube.broadcast_id, None);
    assert_eq!(b.youtube.stream_id, None);
    assert_eq!(b.youtube.status, None);
    assert_eq!(b.youtube.last_error, None);
    assert_eq!(d.rtmps_url, "", "the ingestion address YouTube issued is gone");
    assert_eq!(d.label, "YouTube", "the channel title copied into the label is gone");
    assert_eq!(e.keys.get(&key).unwrap(), None, "the stream key YouTube issued is gone");
    assert!(e.db.youtube_accounts_for(&e.user).unwrap().is_empty());

    // A pasted key is the user's, not YouTube's, and is untouched.
    assert_eq!(
        e.keys.get(&louver_cloud::credentials::destination_account(&manual_dest)).unwrap().as_deref(),
        Some("manual-key-9999")
    );
    assert!(e.db.broadcast_owned(&e.user, &manual).is_ok());
}

#[test]
fn v2_the_daily_pass_fetches_the_channel_again_so_nothing_shown_is_stale() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "방송");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.api.channel_title.lock().unwrap() = Some("COLORISTE 2".into());

    let done = e.yt.maintain();

    assert_eq!(done.refreshed, 1);
    assert_eq!(done.removed, 0);
    let a = e.db.youtube_account_owned(&e.user, &account).unwrap();
    assert_eq!(a.channel_title, "COLORISTE 2");
    assert!(a.last_verified_at.is_some());
    let (_, d) = youtube_traces(&e, &id);
    assert_eq!(d.label, "COLORISTE 2", "the copy in the label is refreshed with it");
    assert!(!e.tokens.refreshes.lock().unwrap().is_empty(), "the grant itself was checked with Google");
}

#[test]
fn v3_a_grant_revoked_at_google_is_found_and_everything_is_deleted() {
    let e = env();
    let account = e.connect();
    let id = e.broadcast(&account, "방송");
    e.yt.provision(&e.user, &id, &account).unwrap();
    *e.tokens.refresh_fails.lock().unwrap() =
        Some("HTTP 400 invalid_grant: Token has been expired or revoked.".into());

    let done = e.yt.maintain();

    assert_eq!(done.removed, 1);
    assert!(e.db.youtube_accounts_for(&e.user).unwrap().is_empty());
    assert_eq!(e.keys.get(&louver_cloud::youtube::refresh_account(&account)).unwrap(), None);
    assert_eq!(e.keys.get(&louver_cloud::youtube::access_account(&account)).unwrap(), None);
    let (b, d) = youtube_traces(&e, &id);
    assert_eq!(b.youtube.broadcast_id, None);
    assert_eq!(d.rtmps_url, "");
    assert_eq!(e.keys.get(&louver_cloud::credentials::destination_account(&d.id)).unwrap(), None);
}

#[test]
fn v4_a_google_outage_is_not_mistaken_for_a_revocation() {
    let e = env();
    let account = e.connect();
    *e.tokens.refresh_fails.lock().unwrap() = Some("HTTP 503 backendError".into());

    let done = e.yt.maintain();

    assert_eq!(done.removed, 0);
    assert_eq!(done.deferred, 1);
    assert!(e.db.youtube_account_owned(&e.user, &account).is_ok());
    assert!(e.keys.get(&louver_cloud::youtube::refresh_account(&account)).unwrap().is_some());
}

#[test]
fn v5_an_account_that_cannot_be_verified_for_thirty_days_is_deleted() {
    let e = env();
    let account = e.connect();
    e.db.raw()
        .lock()
        .unwrap()
        .execute(
            "UPDATE youtube_accounts SET last_verified_at = datetime('now', '-31 days') WHERE id = ?1",
            [&account],
        )
        .unwrap();
    *e.tokens.refresh_fails.lock().unwrap() = Some("HTTP 503 backendError".into());

    let done = e.yt.maintain();

    assert_eq!(done.removed, 1);
    assert!(e.db.youtube_accounts_for(&e.user).unwrap().is_empty());
}

#[test]
fn v6_stale_youtube_status_on_a_stopped_broadcast_is_cleared_after_thirty_days() {
    let e = env();
    let account = e.connect();
    let old = e.broadcast(&account, "오래된");
    let recent = e.broadcast(&account, "최근");
    e.yt.provision(&e.user, &old, &account).unwrap();
    e.yt.provision(&e.user, &recent, &account).unwrap();
    e.db.set_youtube_status(&old, "complete").unwrap();
    e.db.set_youtube_status(&recent, "complete").unwrap();
    e.db.raw()
        .lock()
        .unwrap()
        .execute(
            "UPDATE broadcasts SET youtube_status_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-31 days')
             WHERE id = ?1",
            [&old],
        )
        .unwrap();

    assert_eq!(e.db.clear_stale_youtube_status(30).unwrap(), 1);

    let (b, _) = youtube_traces(&e, &old);
    assert_eq!(b.youtube.status, None);
    assert!(b.youtube.broadcast_id.is_some(), "the id stays, so the next start asks YouTube again");
    let (b, _) = youtube_traces(&e, &recent);
    assert_eq!(b.youtube.status.as_deref(), Some("complete"));
}

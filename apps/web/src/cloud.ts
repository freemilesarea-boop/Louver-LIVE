/**
 * The cloud domain, as the UI sees it.
 *
 * These mirror `louver-cloud`'s serialised models. A stream key is absent by
 * construction: the server sends `key_masked` and there is no field here for a
 * key, so no component can display one and no store can persist one.
 */

export type DesiredState = "stopped" | "running";

/** §2's lifecycle, in the server's own words. */
export type RuntimeState =
  | "CREATED"
  | "PREPARING"
  | "STARTING"
  | "RUNNING"
  | "RECONNECTING"
  | "STOPPING"
  | "STOPPED"
  | "FAILED";

export type MediaState =
  | "uploaded"
  | "analysing"
  | "preparing"
  | "ready"
  | "failed";

export interface Me {
  id: string;
  email: string;
  /** `user` or `admin`. Decides whether the operator console is offered; it
   * never decides whether it works — every admin route re-checks the database. */
  role?: string;
  plan_id: string;
  /** What this person is called. `null` on accounts made before signup asked
   * for a name — every reader falls back to the email. */
  name?: string | null;
  /** Mobile number, digits only. `null` until the member enters one. */
  phone?: string | null;
  /** True while the account has no name or no phone: the app asks first. */
  needs_contact?: boolean;
}

/** `01012345678` → `010-1234-5678`, for showing; the server stores digits. */
export function formatPhone(digits: string | null | undefined): string {
  const d = (digits ?? "").replace(/\D/g, "");
  if (d.length === 11) return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  return d;
}

/** The same rule as the server's `clean_phone`: 10–11 digits starting 01. */
export function isMobileNumber(raw: string): boolean {
  const d = raw.replace(/\D/g, "");
  return d.length >= 10 && d.length <= 11 && d.startsWith("01");
}

/** What to call this person in the interface, with a fallback that always works. */
export function displayName(me: Me): string {
  return me.name?.trim() || me.email;
}

/** The floor the server enforces too. Shown on the form so it is not a surprise. */
export const MIN_PASSWORD_CHARS = 10;
/** Matches `louver_cloud::db::MAX_NAME_CHARS`, counted in characters. */
export const MAX_NAME_CHARS = 60;

/**
 * A plan, exactly as the server describes it.
 *
 * The price and the concurrency figure are **not** duplicated anywhere in this
 * app. They arrive from `GET /api/plans`, so what the pricing page shows and
 * what the server charges cannot drift apart.
 */
export interface Plan {
  id: string;
  label: string;
  limits: Record<string, number>;
  monthly_price_krw: number;
  description: string;
  active: boolean;
  sort_order: number;
}

/**
 * Anything carrying the server's bag of limit names: a `Plan`, or an
 * {@link EnterpriseQuote} — a plan that does not exist yet. The readers below
 * take this rather than `Plan`, so a quote renders through the same helpers and
 * neither type has to borrow the other's fields.
 */
export interface Entitled {
  limits: Record<string, number>;
}

/**
 * What Enterprise would cost for a given channel count. `GET /api/plans/enterprise`.
 *
 * Enterprise is priced per channel, so there is a plan row per count and
 * `/api/plans` deliberately does not list them — a card per count is not a price
 * list. This is how the page shows a price for a number somebody typed, and it
 * is a *quote*, not a calculation: the figures come from the server, which
 * writes the same ones into the row a checkout then charges.
 */
export interface EnterpriseQuote {
  channels: number;
  /** The plan id a checkout for this count would buy. Not shown. */
  plan_id: string;
  label: string;
  monthly_price_krw: number;
  price_per_channel_krw: number;
  /** Where Enterprise begins. The input's floor, so the minimum is not
   *  something the customer learns by being refused. */
  min_channels: number;
  limits: Record<string, number>;
}

export interface Subscription {
  user_id: string;
  plan_id: string;
  plan_label: string;
  /** `active` or `unsubscribed`. */
  status: string;
  limits: Record<string, number>;
  /** The one question to ask. True only when a paid plan is active. */
  active?: boolean;
  /** `null` when there is no subscription — which is how "no plan" is told from
   * "Basic" without comparing plan ids here. */
  plan?: Plan | null;
  /**
   * May this account point a broadcast at a CCTV address?
   *
   * From the plan that is **paid for**, not from `plan` above: a free trial is
   * handed out as a grant, a grant raises quotas on purpose, and this is the
   * one thing it must not open. Absent means an older server, and the form
   * treats that as "no" rather than offering a field the save would refuse.
   */
  cctv_enabled?: boolean;
}

/**
 * One camera in the catalogue, as `GET /api/cctv/sources` serves it.
 *
 * Only cameras this server has opened are served there, so a row arriving here
 * is one the server saw video at — not merely one somebody listed.
 */
export interface CctvSource {
  id: string;
  /** An ISO 3166-1 alpha-2 code: `KR`, `US`, `JP`, `GB`. */
  region: string;
  provider: string;
  name: string;
  url: string;
  active: boolean;
  checked_at?: string | null;
  checked_ok: boolean;
  check_note?: string | null;
}

/** `KR` → `한국`. Falls back to the code, so a new country still reads. */
export const REGION_NAMES: Record<string, string> = {
  KR: "한국",
  US: "미국",
  JP: "일본",
  GB: "영국",
  TW: "대만",
  SG: "싱가포르",
  AU: "호주",
  CA: "캐나다",
  DE: "독일",
  FR: "프랑스",
  NL: "네덜란드",
};

/**
 * Where one camera's last captured frame is served from.
 *
 * A path and not a fetch, because the browser loads this with an `<img>`: the
 * session is a cookie, so the tag carries it without anything here doing so.
 */
export function cctvThumbUrl(id: string): string {
  return `/api/cctv/sources/${encodeURIComponent(id)}/thumb`;
}

export function regionName(code: string): string {
  return REGION_NAMES[code] ?? code;
}

/** Limit keys, matching `louver_cloud::entitlement`. */
export const MAX_CONCURRENT_STREAMS = "max_concurrent_streams";

/** How many broadcasts a plan may run at once. */
export function concurrentStreams(plan: Entitled): number {
  return plan.limits[MAX_CONCURRENT_STREAMS] ?? 0;
}

/** Per-account storage and per-file upload ceilings, in bytes. */
export const MAX_STORAGE_BYTES = "max_storage_bytes";
export const MAX_UPLOAD_BYTES = "max_upload_bytes";

/** This account's storage allowance. Per account; plans do not share a pool. */
export function storageLimit(plan: Entitled): number {
  return plan.limits[MAX_STORAGE_BYTES] ?? 0;
}

/** The largest single file this plan accepts. */
export function uploadLimit(plan: Entitled): number {
  return plan.limits[MAX_UPLOAD_BYTES] ?? 0;
}

/** Live video from a CCTV address instead of the playlist's own picture. */
export const CCTV_ENABLED = "cctv_enabled";

/**
 * May this plan point a broadcast at a CCTV address?
 *
 * Read from the plan payload, like every other entitlement on this page, so
 * what the pricing page claims is what the server enforces. The server reads
 * the *paid* plan for this one — a free trial is handed out as a grant and a
 * grant does not open it — which is why a card that says this is a statement
 * about the plan rather than about any one account.
 */
export function cctvEnabled(plan: Entitled): boolean {
  return (plan.limits[CCTV_ENABLED] ?? 0) > 0;
}

/**
 * `15GB`, the way the server words it: GiB (1024³) called "GB", whole when
 * it is whole, one decimal otherwise.
 */
export function formatPlanGb(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return Number.isInteger(gib) ? `${gib}GB` : `${gib.toFixed(1)}GB`;
}

/** ₩19,900 — whole won, grouped, never a decimal. */
export function formatWon(krw: number): string {
  return `₩${krw.toLocaleString("ko-KR")}`;
}

/**
 * What every paid plan includes.
 *
 * Marketing copy, not entitlements — which is why it lives here and the numbers
 * do not. Nothing branches on this list; it is only ever rendered.
 */
export const PLAN_FEATURES = [
  "24/7 클라우드 송출",
  "YouTube 계정 연결",
  "플레이리스트 방송",
  "예약 송출",
  "PC를 종료해도 계속 송출",
] as const;

/** Where a paid subscription has got to with PayApp. Matches `BillingStatus`. */
export type BillingStatusId =
  | "pending"
  | "registration_failed"
  | "active"
  | "cancel_at_period_end"
  | "cancelled"
  | "payment_failed";

export interface BillingSubscription {
  id: string;
  user_id: string;
  plan_id: string;
  provider: string;
  /** PayApp's own reference. Safe to show; it is what support asks for. */
  provider_subscription_id?: string | null;
  status: BillingStatusId;
  amount_krw: number;
  created_at: string;
  updated_at: string;
  activated_at?: string | null;
  cancelled_at?: string | null;
  last_paid_at?: string | null;
  current_period_end?: string | null;
}

export interface BillingStatusResponse {
  subscription: BillingSubscription | null;
  /** The entitlement's view, which can differ from the provider's. */
  plan: Subscription;
  provider: string;
  /** Can this deployment take a payment at all? */
  configured: boolean;
}

/** What a checkout hands back. The URL is PayApp's, not ours. */
export interface Checkout {
  payurl: string;
  billing_id: string;
  plan_id: string;
  amount_krw: number;
}

/** Korean for each billing state, so no component spells them itself. */
export const BILLING_STATUS_LABELS: Record<BillingStatusId, string> = {
  pending: "결제 대기",
  registration_failed: "등록 실패",
  active: "구독 중",
  cancel_at_period_end: "해지 예약",
  cancelled: "해지됨",
  payment_failed: "결제 실패",
};

/** Is PayApp still going to charge for this, or has it charged already? */
export function billingIsLive(b: BillingSubscription): boolean {
  return ["pending", "active", "payment_failed"].includes(b.status);
}

/** The plan singled out on the pricing page. A presentation choice, nothing more. */
export const RECOMMENDED_PLAN = "pro";

export interface CloudMedia {
  id: string;
  user_id: string;
  filename: string;
  /** Everything this video occupies: the upload, plus a converted copy if it
   * needed one. This is what counts against the account's storage. */
  size_bytes: number;
  /** The upload's own size. `null` on a video prepared before the two were
   * recorded separately — then only the total can be shown. */
  source_bytes?: number | null;
  /** What the converted copy costs. `0` means there is not one. */
  prepared_bytes?: number | null;
  state: MediaState;
  duration_secs: number;
  width: number;
  height: number;
  fps: number;
  video_codec: string;
  audio_codec?: string | null;
  container: string;
  bitrate_bps: number;
  prepared_duration_secs?: number | null;
  last_error?: string | null;
  created_at: string;
}

export interface StreamDestination {
  id: string;
  user_id: string;
  label: string;
  rtmps_url: string;
  /** Always dots. The key itself never leaves the server. */
  key_masked: string;
  created_at: string;
  /** `manual_rtmps` today. A connected account could carry a title and a
   * privacy to the platform; a pasted key cannot. */
  kind?: DestinationKind;
}

export type Privacy = "public" | "unlisted" | "private";
export type DestinationKind = "manual_rtmps" | "youtube_account";

/** When a broadcast starts by itself. Times are UTC; the UI shows local. */
export interface Schedule {
  enabled: boolean;
  start_at?: string | null;
  stop_at?: string | null;
  timezone: string;
  /** Minutes east of UTC, so a daily repeat keeps the user's clock time. */
  offset_minutes: number;
  /** Monday is bit 0. 0 means once. */
  repeat_days: number;
  last_run_at?: string | null;
}

export function emptySchedule(): Schedule {
  return {
    enabled: false,
    start_at: null,
    stop_at: null,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    offset_minutes: -new Date().getTimezoneOffset(),
    repeat_days: 0,
    last_run_at: null,
  };
}

/** One video in a broadcast's playlist. */
export interface BroadcastItem {
  id: string;
  broadcast_id: string;
  media_id: string;
  position: number;
  enabled: boolean;
  repeat_count: number;
  filename: string;
  duration_secs: number;
  state: MediaState;
}

/** What the API takes when the playlist is replaced. */
export interface NewItem {
  media_id: string;
  enabled: boolean;
  repeat_count: number;
}

export interface Broadcast {
  id: string;
  user_id: string;
  name: string;
  media_id: string;
  destination_id: string;
  loop_forever: boolean;
  desired_state: DesiredState;
  runtime_state: RuntimeState;
  restart_count: number;
  last_error?: string | null;
  created_at: string;
  started_at?: string | null;
  stopped_at?: string | null;
  last_heartbeat?: string | null;
  bytes_sent: number;
  uptime_secs: number;
  ffmpeg_exit_code?: number | null;
  ffmpeg_pid?: number | null;

  /** 247streams' own broadcast information. Not applied to YouTube — see
   * `DestinationKind`. */
  title: string;
  description: string;
  tags: string;
  category: string;
  privacy: Privacy;

  schedule: Schedule;

  /** Videos in the playlist, as the editor shows them. */
  item_count: number;
  /** Entries in one pass once repeats are expanded. What "2 / 8" counts. */
  play_count: number;
  current_index: number;
  current_item?: string | null;
  next_item?: string | null;
  current_position_secs: number;
  current_duration_secs: number;
  cycle_duration_secs: number;
  /**
   * A live video source for this broadcast — the traffic CCTV test.
   *
   * `null` on every ordinary broadcast, and that is the pipeline that has
   * always run: the playlist supplies both picture and sound. With a URL here
   * the picture comes from it and the sound still comes from the playlist.
   */
  cctv_url?: string | null;

  /**
   * Which catalogue camera `cctv_url` was picked from, if it was picked.
   *
   * `cctv_url` is a snapshot, and the Korean feeds expire the address in it
   * after about a day. This is the link back to the row that gets a fresh one,
   * so the server can move the broadcast onto it. `null` means the URL was
   * typed by hand and nobody refreshes it.
   */
  cctv_source_id?: string | null;

  /** Where this broadcast's YouTube resources are, when an account is
   * connected. Every field is null for a pasted stream key. §7. */
  youtube: YoutubeLink;
}

/** A broadcast with its playlist, for the screen that edits one. */
export interface BroadcastDetail extends Broadcast {
  items: BroadcastItem[];
}

/** Only the fields being changed need to be sent. */
export interface BroadcastPatch {
  name?: string;
  title?: string;
  description?: string;
  tags?: string;
  category?: string;
  privacy?: Privacy;
  loop_forever?: boolean;
  destination_id?: string;
  schedule?: Schedule;
  /** Set a live video source, or clear it with an empty string. */
  cctv_url?: string;
  /** Which catalogue camera the URL above came from. Empty string clears it,
   * which is what a hand-typed URL wants. */
  cctv_source_id?: string;
}

export interface NewBroadcast {
  name: string;
  /** A pasted-key destination. Empty when `youtube_account_id` is set. */
  destination_id: string;
  /** A connected channel, for a broadcast 247streams creates on YouTube. */
  youtube_account_id?: string;
  items: NewItem[];
  loop_forever: boolean;
  title?: string;
  description?: string;
  tags?: string;
  category?: string;
  privacy?: Privacy;
  schedule?: Schedule;
  /** A live video source. Absent is an ordinary broadcast. */
  cctv_url?: string;
  /** Which catalogue camera the URL above came from, when it was picked rather
   * than typed. Sending it is what lets the server keep this broadcast on a
   * working address after the camera's own one expires. */
  cctv_source_id?: string;
}

export interface Dashboard {
  plan_label: string;
  /** How many of this account's broadcasts hold a slot right now. */
  active: number;
  /** How many the plan allows. The server decides this; the UI only shows it. */
  allowed: number;
  broadcasts: Broadcast[];
  /** Is there an active subscription? Optional so a payload from an older
   * server still parses; absent is read as subscribed, which is what every
   * account on such a server is. */
  subscribed?: boolean;
  plan_id?: string;
}

/** Does this dashboard belong to an account that may broadcast? */
export function isSubscribed(d: Dashboard): boolean {
  return d.subscribed ?? true;
}

export interface BroadcastEvent {
  id: number;
  broadcast_id: string;
  at: string;
  level: string;
  message: string;
}

/** A connected YouTube channel. Carries no token — the API has no such field. */
export interface YoutubeAccount {
  id: string;
  user_id: string;
  provider: string;
  channel_id: string;
  channel_title: string;
  thumbnail_url?: string | null;
  token_expiry?: string | null;
  created_at: string;
  updated_at: string;
  last_verified_at?: string | null;
}

/** Whether this deployment can offer YouTube connecting at all. */
export interface YoutubeAvailability {
  configured: boolean;
  /** The exact URI to register in the Google console. Not a secret. */
  redirect_uri: string;
}

/** YouTube's own view of a broadcast, which is not FFmpeg's. §8. */
export type YoutubeStatus =
  | "waiting_for_ingest"
  | "ready"
  | "live"
  | "complete"
  | "error";

export interface YoutubeLink {
  account_id?: string | null;
  broadcast_id?: string | null;
  stream_id?: string | null;
  status?: YoutubeStatus | string | null;
  /** When `status` was last confirmed with YouTube (explicit-UTC, `...Z`). */
  checked_at?: string | null;
  watch_url?: string | null;
  last_error?: string | null;
}

export interface NewDestination {
  label: string;
  rtmps_url: string;
  /** Passed straight through to the server and never kept afterwards. */
  stream_key: string;
}

/** Korean labels for §2's states, so no component spells them itself. */
export const RUNTIME_LABELS: Record<RuntimeState, string> = {
  CREATED: "대기",
  PREPARING: "준비 중",
  STARTING: "시작 중",
  RUNNING: "송출 중",
  RECONNECTING: "재연결 중",
  STOPPING: "중지 중",
  STOPPED: "중지됨",
  FAILED: "실패",
};

export const MEDIA_LABELS: Record<MediaState, string> = {
  uploaded: "업로드됨",
  analysing: "분석 중",
  preparing: "변환 중",
  ready: "사용 가능",
  failed: "실패",
};

/** True when this broadcast is holding one of the plan's slots. */
export function holdsASlot(b: Broadcast): boolean {
  return ["PREPARING", "STARTING", "RUNNING", "RECONNECTING"].includes(
    b.runtime_state,
  );
}

/** What `/health` answers. No session needed: a monitor is usually asking. */
export interface Health {
  status: "ok" | "degraded";
  version: string;
  /** `local` — this computer. `cloud` — a server that stays on. */
  deployment: "local" | "cloud";
  checks: {
    api: boolean;
    database: boolean;
    ffmpeg: boolean;
    /** Whether this FFmpeg can publish to YouTube's RTMPS ingest at all. */
    ffmpeg_rtmps: boolean;
    storage: boolean;
  };
}

export interface BroadcastMetrics {
  id: string;
  name: string;
  runtime_state: RuntimeState;
  uptime_secs: number;
  bytes_sent: number;
  average_bitrate_bps: number;
  restart_count: number;
  last_error?: string | null;
  ffmpeg_pid?: number | null;
  last_heartbeat?: string | null;
}

export interface Metrics {
  deployment: "local" | "cloud";
  server: {
    cpu_percent: number;
    memory_total_bytes: number;
    memory_available_bytes: number;
    process_cpu_percent: number;
    process_memory_bytes: number;
    disk_available_bytes: number;
    egress_bytes: number;
  };
  broadcasts: BroadcastMetrics[];
}

/** What the header says about where this is running, and why it matters. */
export const DEPLOYMENT_LABELS: Record<
  Health["deployment"],
  { title: string; hint: string }
> = {
  local: {
    title: "LOCAL DEVELOPMENT",
    hint: "이 컴퓨터에서 서버가 실행 중입니다. 컴퓨터를 끄거나 절전되면 방송도 끝납니다.",
  },
  cloud: {
    title: "REMOTE CLOUD SERVER",
    hint: "서버에서 방송이 실행됩니다. 브라우저나 이 컴퓨터를 꺼도 방송은 계속됩니다.",
  },
};

export const PRIVACY_LABELS: Record<Privacy, string> = {
  public: "공개",
  unlisted: "일부 공개",
  private: "비공개",
};

/**
 * What YouTube itself last said. §8, §12.
 *
 * Deliberately separate from `RUNTIME_LABELS`: a running FFmpeg means bytes are
 * leaving this server, and it is not a promise that anything is on a channel.
 * The dashboard shows both, and neither is allowed to stand in for the other.
 */
export const YOUTUBE_STATUS_LABELS: Record<string, string> = {
  waiting_for_ingest: "연결 대기",
  ready: "신호 수신",
  // YouTube is receiving video into the monitor stream's private preview and
  // the public watch page has nothing to play. Its own label, because this is
  // the state customers were seeing as "예정 중" while we said 송출 중.
  testing: "미리보기 (시작 대기)",
  live: "라이브",
  complete: "종료",
  error: "오류",
};

/**
 * What the headline badge is allowed to say.
 *
 * FFmpeg running means bytes are leaving this server. For a pasted-key
 * destination that is the whole truth available, so RUNNING still reads 송출 중.
 * For a YouTube-connected broadcast it is not: the broadcast can be parked in
 * the preview, or waiting for a start nobody will press, and saying 송출 중 for
 * that is the fault this fixes. So the headline follows YouTube once YouTube is
 * the thing being sent to, and says plainly when it does not know.
 */
/**
 * How long a confirmation from YouTube is worth repeating.
 *
 * The watch asks every ten seconds at first and settles to one ask every five
 * minutes, so three missed confirmations in a row is the first point at which
 * silence means something. Shorter than this and a single slow poll would cry
 * wolf; longer and a dead API could keep a stale 방송 중 on screen for half an
 * hour.
 */
export const STATUS_STALE_AFTER_MS = 15 * 60 * 1000;

/**
 * Is the stored YouTube status still worth stating as fact?
 *
 * A status with no time behind it is not — that is a row from before this
 * column existed, or one nobody has managed to confirm yet. Unparseable is
 * treated the same way: this decides whether to make a confident claim, so
 * anything it cannot read means "do not".
 */
export function statusConfirmedRecently(
  b: Broadcast,
  now: number = Date.now(),
): boolean {
  const at = b.youtube?.checked_at;
  if (!at) return false;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return false;
  return now - t < STATUS_STALE_AFTER_MS;
}

export function liveLabel(b: Broadcast, now: number = Date.now()): string {
  const runtime = RUNTIME_LABELS[b.runtime_state];
  if (b.runtime_state !== "RUNNING") return runtime;
  if (!b.youtube?.account_id) return runtime; // nothing to check it against
  // A status we cannot vouch for any more is not a status. Deliberately not an
  // error and deliberately not a stop (§5-2): the encoder is still sending and
  // the broadcast is probably fine — we just stopped being able to ask, and
  // saying 방송 중 on the strength of an answer from an hour ago is the same
  // lie this change exists to remove, one step removed.
  if (!statusConfirmedRecently(b, now)) return "확인 불가";
  switch (b.youtube?.status) {
    case "live":
      return "방송 중";
    case "testing":
    case "ready":
      return "YouTube 시작 대기";
    case "waiting_for_ingest":
      return "연결 중";
    case "complete":
      return "YouTube 방송 종료";
    case "error":
      return "YouTube 오류";
    default:
      // Observed recently, but YouTube said something this build has no word
      // for. Honest, and not a success.
      return "확인 불가";
  }
}

/** The tone for {@link liveLabel}. Only a confirmed live broadcast reads ok. */
export function liveTone(
  b: Broadcast,
  now: number = Date.now(),
): "default" | "ok" | "warn" | "live" {
  if (b.runtime_state === "FAILED") return "live";
  if (b.runtime_state !== "RUNNING") return "default";
  if (!b.youtube?.account_id) return "ok";
  // Uncertainty, not failure: warn, never the red a stopped broadcast gets.
  if (!statusConfirmedRecently(b, now)) return "warn";
  switch (b.youtube?.status) {
    case "live":
      return "ok";
    case "error":
      return "live";
    case "testing":
    case "ready":
    case "complete":
      return "warn";
    default:
      return "default";
  }
}

export function youtubeStatusLabel(b: Broadcast): string | null {
  const s = b.youtube?.status;
  if (!s) return null;
  return YOUTUBE_STATUS_LABELS[s] ?? s;
}

/** Which provider is sending this broadcast, for the card. §12. */
export function providerLabel(b: Broadcast): string {
  return b.youtube?.account_id ? "YouTube 계정" : "수동 RTMPS";
}

export const DAY_NAMES = ["월", "화", "수", "목", "금", "토", "일"] as const;
export const EVERY_DAY = 0b111_1111;
export const WEEKDAYS = 0b001_1111;

export function dayOn(mask: number, day: number): boolean {
  return (mask & (1 << day)) !== 0;
}

export function toggleDayMask(mask: number, day: number): number {
  return mask ^ (1 << day);
}

/** "2 / 8" and the rest of what a card shows about the playlist. */
export function playlistLabel(b: Broadcast): string {
  const total = b.play_count || b.item_count;
  if (total <= 0) return "—";
  const at = b.current_index > 0 ? b.current_index : 1;
  return `${at} / ${total}`;
}

/** How far into the current video, 0–100. */
export function itemPercent(b: Broadcast): number {
  if (b.current_duration_secs <= 0) return 0;
  return Math.min(
    100,
    (b.current_position_secs / b.current_duration_secs) * 100,
  );
}

/** The schedule in the reader's own timezone, or null when there is none. */
export function scheduleLabel(s: Schedule): string | null {
  if (!s.enabled || !s.start_at) return null;
  const start = new Date(s.start_at);
  const time = start.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (s.repeat_days === EVERY_DAY) return `매일 ${time}`;
  if (s.repeat_days === WEEKDAYS) return `주중 ${time}`;
  if (s.repeat_days > 0) {
    const days = DAY_NAMES.filter((_, i) => dayOn(s.repeat_days, i)).join("·");
    return `${days} ${time}`;
  }
  return `${start.toLocaleDateString()} ${time}`;
}

/* ---------------------------------------------------------------------- *\
   Traffic CCTV (test).

   A broadcast normally takes its picture and its sound from the same videos.
   This test source replaces the picture with a live stream and keeps the sound,
   so the two values below are what a broadcast's visual source can be.
\* ---------------------------------------------------------------------- */

export type VideoSource = "playlist" | "traffic_cctv";

/** What `POST /api/cctv/test` answers. */
export interface CctvCheck {
  ok: boolean;
  /** A short cause when `ok` is false: `timeout`, `unauthorized`, `no_video`… */
  reason?: string;
  /** What to show the user. Always set. */
  message: string;
  video_codec?: string;
  width?: number;
  height?: number;
  fps?: string;
  /** FFmpeg's name for the container, e.g. `hls`. */
  stream_type?: string;
  /** Whether the source has sound. It is never sent: the playlist is. */
  has_audio: boolean;
}

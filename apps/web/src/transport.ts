/**
 * The one seam between the UI and whatever is behind it (§11).
 *
 * Components never call `fetch`, never call `invoke`, and never look at an
 * environment variable. They take a {@link Transport} from context, so the
 * difference between "this is running in the desktop app" and "this is running
 * in a browser against a server" lives in exactly two classes in this file.
 */
import type {
  Broadcast,
  BroadcastDetail,
  BroadcastEvent,
  BroadcastItem,
  BroadcastPatch,
  CctvCheck,
  CctvSource,
  CloudMedia,
  Dashboard,
  EnterpriseQuote,
  Health,
  Me,
  Metrics,
  NewBroadcast,
  NewDestination,
  BillingStatusResponse,
  BillingSubscription,
  Checkout,
  NewItem,
  Plan,
  StreamDestination,
  Subscription,
  YoutubeAccount,
  YoutubeAvailability,
} from "./cloud";
import type { LouverError } from "@/types";

export interface Transport {
  /** Which kind of backend this is, for the few places that must say so. */
  readonly kind: "web" | "desktop";

  /** Make an account. `name` is required by the server, which validates it again. */
  register(
    name: string,
    email: string,
    password: string,
    phone: string,
  ): Promise<Me>;
  login(email: string, password: string): Promise<Me>;
  logout(): Promise<void>;
  me(): Promise<Me>;
  /** Phone number, and a name for an account that has none yet. */
  setContact(phone: string, name?: string): Promise<Me>;
  changePassword(current: string, next: string): Promise<void>;
  /** "아이디 찾기": the masked addresses a name and phone belong to. */
  findId(name: string, phone: string): Promise<{ emails: string[] }>;
  /** "비밀번호 찾기": mail a reset link. Same answer for any address. */
  requestPasswordReset(email: string): Promise<void>;
  confirmPasswordReset(token: string, password: string): Promise<void>;
  subscription(): Promise<Subscription>;
  /** The plans on offer. Prices and limits come from here, never from the UI. */
  plans(): Promise<Plan[]>;

  /** What the payment provider knows about this account, and what it is entitled to. */
  billingStatus(): Promise<BillingStatusResponse>;
  /**
   * Start a recurring payment, and get the URL to approve it at.
   *
   * No amount is sent: the server reads the price from its own plans table, so
   * there is no field through which a browser could name one.
   */
  startCheckout(planId: string, recvphone: string): Promise<Checkout>;
  /**
   * What Enterprise costs for this many channels, and what it allows.
   *
   * Public, like {@link plans}. Omitting the count asks for the entry level,
   * which is what the card shows before anybody has typed a number.
   */
  enterpriseQuote(channels?: number): Promise<EnterpriseQuote>;
  /**
   * Start a recurring payment for an Enterprise plan of this size.
   *
   * A count, not an amount — the same rule as {@link startCheckout}. The server
   * turns the count into a plan row and charges that row's price, so there is
   * still no field through which a browser could name what it pays.
   */
  startEnterpriseCheckout(
    channels: number,
    recvphone: string,
  ): Promise<Checkout>;
  /** Stop the next charge. Does not end the period already paid for. */
  cancelBilling(): Promise<BillingSubscription>;

  listMedia(): Promise<CloudMedia[]>;
  uploadMedia(
    file: File,
    onProgress?: (fraction: number) => void,
  ): Promise<CloudMedia>;
  deleteMedia(id: string): Promise<void>;

  listDestinations(): Promise<StreamDestination[]>;
  createDestination(input: NewDestination): Promise<StreamDestination>;
  deleteDestination(id: string): Promise<void>;

  dashboard(): Promise<Dashboard>;
  createBroadcast(input: NewBroadcast): Promise<BroadcastDetail>;
  /** One broadcast with its playlist. */
  getBroadcast(id: string): Promise<BroadcastDetail>;
  updateBroadcast(id: string, patch: BroadcastPatch): Promise<Broadcast>;
  /** Replace the playlist with this list, in this order. */
  replaceItems(id: string, items: NewItem[]): Promise<BroadcastItem[]>;
  startBroadcast(id: string): Promise<Broadcast>;
  stopBroadcast(id: string): Promise<Broadcast>;
  restartBroadcast(id: string): Promise<Broadcast>;
  deleteBroadcast(id: string): Promise<void>;
  logs(id: string, limit?: number): Promise<BroadcastEvent[]>;

  /**
   * Check a live video URL (the traffic-CCTV test).
   *
   * The server opens the address, so this is where the address is judged: it
   * refuses loopback, private ranges and metadata endpoints before ffprobe is
   * ever started. A reachable stream with no video answers `ok: false` rather
   * than throwing — that is a fact about the stream, not a failed request.
   */
  testCctv(url: string): Promise<CctvCheck>;

  /**
   * The cameras this account may choose from.
   *
   * Business only — the server answers 402 otherwise, which is a different
   * thing from an empty catalogue and the form says so differently.
   */
  listCctvSources(): Promise<CctvSource[]>;

  /** Live dashboard updates. Returns an unsubscribe function. */
  watchDashboard(onSnapshot: (d: Dashboard) => void): () => void;

  /** Can this deployment offer YouTube connecting, and with which redirect URI? */
  youtubeAvailability(): Promise<YoutubeAvailability>;
  /** The connected channels. Never carries a token. */
  listYoutubeAccounts(): Promise<YoutubeAccount[]>;
  /**
   * Where the browser has to be sent to connect a channel.
   *
   * Two steps rather than a link, so that a server without Google credentials
   * produces an error in the page instead of a raw JSON body in a new tab.
   */
  youtubeConsentUrl(): Promise<string>;
  disconnectYoutubeAccount(id: string): Promise<void>;

  /** Where this is running and whether every part of it works. No session. */
  health(): Promise<Health>;
  /** Per-broadcast and machine numbers, for a long test and for costing. */
  metrics(): Promise<Metrics>;
}

/** Every rejection reaches the UI in the shape its error banner already knows. */
function asLouverError(
  code: string,
  message: string,
  detail?: string,
): LouverError {
  return { code_str: code, message, detail };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly louver: LouverError,
  ) {
    super(louver.message);
  }
}

/**
 * Talks to the Louver server.
 *
 * The session lives in an `HttpOnly` cookie the server sets, so there is
 * nothing here that reads or writes a token — `credentials: 'include'` is the
 * whole of it. That is deliberate: a token this code could read is a token an
 * injected script could read too.
 */
export class WebTransport implements Transport {
  readonly kind = "web" as const;

  constructor(private readonly base = "") {}

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        credentials: "include",
        ...init,
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      });
    } catch (e) {
      throw new HttpError(
        0,
        asLouverError(
          "LL-NET",
          "서버에 연결할 수 없습니다.",
          e instanceof Error ? e.message : undefined,
        ),
      );
    }
    return this.unwrap<T>(res);
  }

  private async unwrap<T>(res: Response): Promise<T> {
    const text = await res.text();
    if (!res.ok) {
      let message = "요청을 처리할 수 없습니다.";
      try {
        const body = JSON.parse(text) as { error?: string };
        if (body.error) message = body.error;
      } catch {
        /* a proxy's HTML error page; the status is what matters */
      }
      throw new HttpError(
        res.status,
        asLouverError(codeFor(res.status), message),
      );
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  register(name: string, email: string, password: string, phone: string) {
    // No password confirmation: the two boxes matching is the form's business,
    // and sending the password twice would only put another copy of it on the
    // wire.
    return this.json<Me>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ name, email, password, phone }),
    });
  }

  setContact(phone: string, name?: string) {
    return this.json<Me>("/api/me/contact", {
      method: "POST",
      body: JSON.stringify(name ? { phone, name } : { phone }),
    });
  }

  async changePassword(current: string, next: string) {
    await this.json<void>("/api/me/password", {
      method: "POST",
      body: JSON.stringify({ current_password: current, new_password: next }),
    });
  }

  findId(name: string, phone: string) {
    return this.json<{ emails: string[] }>("/api/auth/find-id", {
      method: "POST",
      body: JSON.stringify({ name, phone }),
    });
  }

  async requestPasswordReset(email: string) {
    await this.json<void>("/api/auth/password-reset", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
  }

  async confirmPasswordReset(token: string, password: string) {
    await this.json<void>("/api/auth/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ token, password }),
    });
  }

  login(email: string, password: string) {
    return this.json<Me>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
  }

  async logout() {
    await this.json<void>("/api/auth/logout", { method: "POST" });
  }

  me() {
    return this.json<Me>("/api/me");
  }

  subscription() {
    return this.json<Subscription>("/api/me/subscription");
  }

  plans() {
    return this.json<Plan[]>("/api/plans");
  }

  billingStatus() {
    return this.json<BillingStatusResponse>("/api/billing/status");
  }

  startCheckout(planId: string, recvphone: string) {
    return this.json<Checkout>("/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ plan_id: planId, recvphone }),
    });
  }

  enterpriseQuote(channels?: number) {
    const q = channels === undefined ? "" : `?channels=${channels}`;
    return this.json<EnterpriseQuote>(`/api/plans/enterprise${q}`);
  }

  startEnterpriseCheckout(channels: number, recvphone: string) {
    return this.json<Checkout>("/api/billing/enterprise/checkout", {
      method: "POST",
      body: JSON.stringify({ channels, recvphone }),
    });
  }

  cancelBilling() {
    return this.json<BillingSubscription>("/api/billing/cancel", {
      method: "POST",
    });
  }

  listMedia() {
    return this.json<CloudMedia[]>("/api/media");
  }

  /**
   * Uploads with `XMLHttpRequest`, not `fetch`, for one reason: a progress
   * event. A 4 GB video with no visible progress looks broken.
   */
  uploadMedia(
    file: File,
    onProgress?: (fraction: number) => void,
  ): Promise<CloudMedia> {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      form.append("file", file, file.name);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${this.base}/api/media/upload`);
      xhr.withCredentials = true;
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
        };
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(JSON.parse(xhr.responseText) as CloudMedia);
          return;
        }
        let message = "업로드에 실패했습니다.";
        try {
          const body = JSON.parse(xhr.responseText) as { error?: string };
          if (body.error) message = body.error;
        } catch {
          /* no JSON body */
        }
        reject(
          new HttpError(
            xhr.status,
            asLouverError(codeFor(xhr.status), message),
          ),
        );
      };
      xhr.onerror = () =>
        reject(
          new HttpError(
            0,
            asLouverError("LL-NET", "업로드 중 연결이 끊겼습니다."),
          ),
        );
      xhr.send(form);
    });
  }

  async deleteMedia(id: string) {
    await this.json<void>(`/api/media/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  listDestinations() {
    return this.json<StreamDestination[]>("/api/stream-destinations");
  }

  /**
   * Sends the key once and keeps no copy.
   *
   * The response is built from the row, so what comes back is a mask. Nothing
   * in this class writes to `localStorage` — §9's rule is kept by there being
   * no code that could break it.
   */
  createDestination(input: NewDestination) {
    return this.json<StreamDestination>("/api/stream-destinations", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async deleteDestination(id: string) {
    await this.json<void>(
      `/api/stream-destinations/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
      },
    );
  }

  dashboard() {
    return this.json<Dashboard>("/api/broadcasts");
  }

  createBroadcast(input: NewBroadcast) {
    return this.json<BroadcastDetail>("/api/broadcasts", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  getBroadcast(id: string) {
    return this.json<BroadcastDetail>(
      `/api/broadcasts/${encodeURIComponent(id)}`,
    );
  }

  updateBroadcast(id: string, patch: BroadcastPatch) {
    return this.json<Broadcast>(`/api/broadcasts/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  replaceItems(id: string, items: NewItem[]) {
    return this.json<BroadcastItem[]>(
      `/api/broadcasts/${encodeURIComponent(id)}/items`,
      {
        method: "PUT",
        body: JSON.stringify(items),
      },
    );
  }

  startBroadcast(id: string) {
    return this.json<Broadcast>(
      `/api/broadcasts/${encodeURIComponent(id)}/start`,
      { method: "POST" },
    );
  }

  stopBroadcast(id: string) {
    return this.json<Broadcast>(
      `/api/broadcasts/${encodeURIComponent(id)}/stop`,
      { method: "POST" },
    );
  }

  listCctvSources() {
    return this.json<CctvSource[]>("/api/cctv/sources");
  }

  testCctv(url: string) {
    return this.json<CctvCheck>("/api/cctv/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    });
  }

  restartBroadcast(id: string) {
    return this.json<Broadcast>(
      `/api/broadcasts/${encodeURIComponent(id)}/restart`,
      {
        method: "POST",
      },
    );
  }

  async deleteBroadcast(id: string) {
    await this.json<void>(`/api/broadcasts/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  logs(id: string, limit = 100) {
    return this.json<BroadcastEvent[]>(
      `/api/broadcasts/${encodeURIComponent(id)}/logs?limit=${limit}`,
    );
  }

  youtubeAvailability() {
    return this.json<YoutubeAvailability>("/api/youtube");
  }

  listYoutubeAccounts() {
    return this.json<YoutubeAccount[]>("/api/youtube/accounts");
  }

  async youtubeConsentUrl() {
    const { url } = await this.json<{ url: string }>(
      "/api/youtube/oauth/start",
    );
    return url;
  }

  async disconnectYoutubeAccount(id: string) {
    await this.json<void>(`/api/youtube/accounts/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  health() {
    return this.json<Health>("/health");
  }

  metrics() {
    return this.json<Metrics>("/api/metrics");
  }

  /**
   * Server-sent events, and a poll when the browser has no `EventSource`.
   *
   * SSE because the traffic is one-way, it survives a proxy that knows nothing
   * of upgrades, and the browser reconnects on its own — which matters when the
   * thing being watched is expected to run for weeks.
   */
  watchDashboard(onSnapshot: (d: Dashboard) => void): () => void {
    if (typeof EventSource === "undefined") {
      const timer = setInterval(() => {
        this.dashboard()
          .then(onSnapshot)
          .catch(() => undefined);
      }, 3000);
      return () => clearInterval(timer);
    }
    const source = new EventSource(`${this.base}/api/events`, {
      withCredentials: true,
    });
    source.addEventListener("dashboard", (e) => {
      try {
        onSnapshot(JSON.parse((e as MessageEvent<string>).data) as Dashboard);
      } catch {
        /* a half-written frame; the next one is two seconds away */
      }
    });
    return () => source.close();
  }
}

function codeFor(status: number): string {
  if (status === 401) return "LL-AUTH";
  if (status === 402) return "LL-PLAN";
  if (status === 404) return "LL-NOTFOUND";
  return `LL-HTTP-${status}`;
}

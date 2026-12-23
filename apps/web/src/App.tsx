/**
 * The web app: sign in, then three screens against one account.
 *
 * There is no environment check anywhere below here. The transport was chosen in
 * `main.tsx`, and this file only knows that it has one.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui";
import { CloudDashboard } from "./pages/CloudDashboard";
import { Destinations } from "./pages/Destinations";
import { MediaLibrary } from "./pages/MediaLibrary";
import { Pricing } from "./pages/Pricing";
import { CameraGallery } from "./pages/CameraGallery";
import {
  BillingComplete,
  BillingPanel,
  isBillingComplete,
} from "./pages/Billing";
import { LegalPage, legalPageFor } from "./pages/Legal";
import { DeploymentBanner, ServerStatus } from "./pages/ServerStatus";
import { SignIn } from "./pages/SignIn";
import {
  AccountPanel,
  ContactGate,
  ResetPasswordPage,
  isResetPath,
} from "./pages/Account";
import { AdminApp, AdminDenied, isAdminPath } from "./admin/AdminApp";
import { MarketingPage, PublicNotFound } from "./seo/Marketing";
import { pageFor } from "./seo/content";
import { markNoIndex } from "./seo/robots-meta";
import { useTransport } from "./TransportContext";
import { displayName } from "./cloud";
import type { Me } from "./cloud";

/**
 * The service's name, in one place — now `brand.tsx`, re-exported here because
 * this is where the rest of the app has always imported it from.
 */
import { Wordmark } from "./brand";
export { Wordmark };

type Tab =
  | "broadcasts"
  | "media"
  | "cameras"
  | "destinations"
  | "pricing"
  | "status"
  | "account";

const TABS: { id: Tab; label: string }[] = [
  { id: "broadcasts", label: "방송" },
  { id: "media", label: "영상" },
  // Shown to everyone, like the disabled CCTV option in the form: an account
  // without the feature should be able to see that it exists, and the page
  // itself says which plan carries it.
  { id: "cameras", label: "CCTV" },
  { id: "destinations", label: "송출 대상" },
  { id: "pricing", label: "요금제" },
  { id: "status", label: "서버 상태" },
  { id: "account", label: "내 정보" },
];

/**
 * What the OAuth callback left in the URL.
 *
 * The callback cannot render anything itself — it is a redirect, because what
 * arrives there is a person in a browser — so it hands the outcome over as two
 * query parameters and this reads them once. The parameters are then removed, so
 * a reload does not repeat the message.
 */
function consentOutcome(): { outcome: string; detail: string } | null {
  if (typeof window === "undefined") return null;
  const q = new URLSearchParams(window.location.search);
  const outcome = q.get("youtube");
  if (!outcome) return null;
  const detail = q.get("detail") ?? "";
  q.delete("youtube");
  q.delete("detail");
  const rest = q.toString();
  window.history.replaceState(
    {},
    "",
    `${window.location.pathname}${rest ? `?${rest}` : ""}`,
  );
  return { outcome, detail };
}

export function App() {
  const t = useTransport();
  // Two static documents signup has to be able to link to. Read once from the
  // URL rather than through a router: two paths are not a routing problem, and
  // adding one would change every screen's import graph for no benefit.
  // The page a password-reset email links to. Reachable signed out, like the
  // legal pages.
  const [resetting] = useState(
    () =>
      typeof window !== "undefined" && isResetPath(window.location.pathname),
  );
  const [legal] = useState(() =>
    typeof window === "undefined"
      ? null
      : legalPageFor(window.location.pathname),
  );
  // Where PayApp's `returnurl` sends the browser. It proves nothing on its own —
  // the page it renders asks the server what actually happened.
  const [returnedFromPayment, setReturnedFromPayment] = useState(
    () =>
      typeof window !== "undefined" &&
      isBillingComplete(window.location.pathname),
  );
  // `/pricing` opens the tab it names. Still not a router: one more path read
  // once, rather than a dependency every screen would then import.
  const [landedOnPricing] = useState(
    () =>
      typeof window !== "undefined" &&
      window.location.pathname.replace(/\/+$/, "") === "/pricing",
  );
  // The operator console lives under `/admin`. Read once, like the paths above;
  // what it gates on is `me.role`, and the server checks that again on every
  // request the console makes.
  const [wantsAdmin] = useState(
    () =>
      typeof window !== "undefined" && isAdminPath(window.location.pathname),
  );
  // The public, crawlable pages. `pageFor` answers for `/` as well, so this is
  // non-null on the app's own front door; which of the two is shown there still
  // depends on whether anybody is signed in.
  const [publicPage] = useState(() =>
    typeof window === "undefined" ? null : pageFor(window.location.pathname),
  );
  // A path with nothing behind it. Worked out from the same predicates the
  // branches below use, so a URL this misses is a URL that renders something.
  const [unknownPath] = useState(() => {
    if (typeof window === "undefined") return false;
    const path = window.location.pathname;
    return (
      !pageFor(path) &&
      !legalPageFor(path) &&
      !isBillingComplete(path) &&
      !isAdminPath(path) &&
      !isResetPath(path)
    );
  });
  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);
  const [consent] = useState(consentOutcome);
  /** A camera picked in the gallery, waiting for the form to open on it. */
  const [pendingCamera, setPendingCamera] = useState<{
    url: string;
    sourceId: string;
  } | null>(null);
  const [tab, setTab] = useState<Tab>(
    consent ? "destinations" : landedOnPricing ? "pricing" : "broadcasts",
  );
  const [notice, setNotice] = useState<{
    outcome: string;
    detail: string;
  } | null>(consent);

  // Nothing public lives under `/admin` or `/billing/complete`, and a URL with
  // no page behind it is not a page. The prerendered public pages already carry
  // their own `robots` tag from the server, and are left alone.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const path = window.location.pathname;
    if (
      unknownPath ||
      isAdminPath(path) ||
      isBillingComplete(path) ||
      isResetPath(path)
    ) {
      markNoIndex();
    }
  }, [unknownPath]);

  useEffect(() => {
    let live = true;
    // The cookie may already be valid from a previous visit, so ask before
    // showing a sign-in form.
    t.me()
      .then((m) => live && setMe(m))
      .catch(() => undefined)
      .finally(() => live && setChecked(true));
    return () => {
      live = false;
    };
  }, [t]);

  // Before the session check, so the terms are readable without an account —
  // which is the whole point of linking to them from the signup form.
  if (legal) {
    return <LegalPage which={legal} />;
  }

  if (resetting) {
    return <ResetPasswordPage />;
  }

  // A URL with nothing behind it. The server answers it with this bundle and a
  // 200 — it answers *every* unknown path that way, which is what makes the
  // signed-in deep links work without a router on the server — so the only
  // place the truth can be told is here. See `seo/robots-meta.ts`.
  if (unknownPath) {
    return <PublicNotFound path={window.location.pathname} />;
  }

  // The landing pages. Rendered before the session check, because they say the
  // same thing to everybody and a spinner is the wrong first thing to show
  // somebody who arrived from a search result.
  if (
    publicPage &&
    publicPage.path !== "/" &&
    publicPage.path !== "/pricing/"
  ) {
    return <MarketingPage page={publicPage} />;
  }

  if (!checked) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-ink-500">
        불러오는 중…
      </div>
    );
  }

  // `/` and `/pricing/` are public pages too, but unlike the landings they are
  // also the signed-in app's own URLs: a member who opens them gets the app,
  // exactly as before. A visitor who is not signed in gets the public page —
  // with the sign-in card on `/`, so the way in has not moved.
  if (!me) {
    const page = publicPage;
    // The banner says which kind of deployment this is — "REMOTE CLOUD SERVER",
    // and that a broadcast survives closing the browser. That is for somebody
    // operating a broadcast, and it is still shown to every signed-in member
    // and on every other screen. On the public home page it was the first text
    // on the document: a line about where the software runs, above the line
    // that says what the service is for, and Google was quoting it as the
    // search snippet. So the home page does not render it. Nothing is removed
    // here — the banner, its wording and the health request behind it are
    // untouched.
    const publicHome = page?.path === "/";
    return (
      <>
        {!publicHome && <DeploymentBanner />}
        {page ? (
          <MarketingPage
            page={page}
            signIn={<SignIn onSignedIn={setMe} heading={false} />}
          />
        ) : (
          <SignIn onSignedIn={setMe} />
        )}
      </>
    );
  }

  // Once per account: a phone number (and a name, for accounts made before
  // signup asked) before anything else. Broadcasts keep running meanwhile.
  if (me.needs_contact && t.kind === "web") {
    return (
      <ContactGate
        me={me}
        onSaved={setMe}
        onLogout={async () => {
          await t.logout();
          setMe(null);
        }}
      />
    );
  }

  // Answered here rather than by hiding a menu item: `/admin` is a URL anyone
  // can type. A member who types it is told no, and the console is not rendered
  // for them at all — and even if it were, every route it calls is refused.
  if (wantsAdmin) {
    return me.role === "admin" ? (
      <AdminApp email={me.email} />
    ) : (
      <AdminDenied />
    );
  }

  // After the sign-in gate, unlike the legal pages: knowing whether a payment
  // landed means knowing whose payment it was.
  if (returnedFromPayment) {
    return (
      <BillingComplete
        onDone={() => {
          // Back into the app, without the return path left in the URL. The flag
          // has to be cleared as well: it is read once from the path, so leaving
          // it set keeps this page on screen however the URL is rewritten.
          window.history.replaceState({}, "", "/");
          setReturnedFromPayment(false);
          setTab("broadcasts");
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-ink-950 text-ink-100">
      <DeploymentBanner />
      {/* Wraps rather than overflows: at 375px the tabs and the sign-out button
          do not fit on one line, and a header that overflows takes the whole
          page with it — the document becomes wider than the screen and every
          page scrolls sideways. */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-ink-700 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 sm:gap-6">
          <Wordmark />
          <nav className="flex flex-wrap gap-1">
            {TABS.map((x) => (
              <button
                key={x.id}
                onClick={() => setTab(x.id)}
                aria-current={tab === x.id ? "page" : undefined}
                className={`rounded-md px-3 py-1.5 text-sm ${
                  tab === x.id
                    ? "bg-ink-800 text-ink-100"
                    : "text-ink-400 hover:text-ink-100"
                }`}
              >
                {x.label}
              </button>
            ))}
          </nav>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {/* The name when there is one, the email for every account made
              before signup asked for one. Rendered as text by React, so a name
              containing markup is shown, never run. */}
          <span className="max-w-[40vw] truncate text-xs text-ink-500">
            {displayName(me)}
          </span>
          {/* Only offered to an account the server already called an admin.
              Hiding it is not what keeps members out — refusing the requests is. */}
          {me.role === "admin" && (
            <a
              href="/admin"
              className="rounded-md border border-live-dim px-2.5 py-1 text-xs text-live hover:bg-ink-800"
            >
              관리자
            </a>
          )}
          <Button
            size="sm"
            onClick={async () => {
              await t.logout();
              setMe(null);
            }}
          >
            로그아웃
          </Button>
        </div>
      </header>
      <main className="mx-auto max-w-4xl p-4 sm:p-6">
        {notice && (
          <div
            role="status"
            className={`mb-4 flex items-start justify-between gap-4 rounded-md border px-4 py-3 text-sm ${
              notice.outcome === "connected"
                ? "border-ok/40 bg-ok/10 text-ok"
                : "border-live/40 bg-live/10 text-live"
            }`}
          >
            <span>
              {notice.outcome === "connected"
                ? `YouTube 계정을 연결했습니다${notice.detail ? `: ${notice.detail}` : ""}`
                : `YouTube 계정을 연결하지 못했습니다${notice.detail ? `: ${notice.detail}` : ""}`}
            </span>
            <button
              onClick={() => setNotice(null)}
              aria-label="알림 닫기"
              className="text-ink-400"
            >
              ✕
            </button>
          </div>
        )}
        {tab === "broadcasts" && (
          <CloudDashboard
            onSeePricing={() => setTab("pricing")}
            {...(pendingCamera ? { startWithCctv: pendingCamera } : {})}
            onStartConsumed={() => setPendingCamera(null)}
          />
        )}
        {tab === "media" && <MediaLibrary />}
        {tab === "cameras" && (
          <CameraGallery
            onUse={(camera) => {
              // Carried in state rather than in the URL: the form is a tab,
              // not a route, and a camera chosen here is a draft nobody has
              // saved yet.
              setPendingCamera(camera);
              setTab("broadcasts");
            }}
          />
        )}
        {tab === "destinations" && <Destinations />}
        {tab === "pricing" && (
          <div className="space-y-6">
            {/* The account's own subscription first: somebody opening this tab
                usually wants to know what they are on, not what is on offer. */}
            <BillingPanel />
            <Pricing onClose={() => setTab("broadcasts")} />
          </div>
        )}
        {tab === "status" && <ServerStatus />}
        {tab === "account" && <AccountPanel me={me} onChanged={setMe} />}
      </main>
    </div>
  );
}

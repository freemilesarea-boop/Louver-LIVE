/**
 * The public pages, the tags they carry, and the app they live in front of.
 *
 * Three groups:
 *  - the content and the head builders, which is what ends up in the HTML;
 *  - the pages as rendered, which is what a visitor and a rendering crawler see;
 *  - `App.tsx`'s routing, which is where a mistake would cost the signed-in
 *    application rather than a search ranking.
 *
 * The prices are checked against `SEED_PLANS` in the server's own source, by
 * parsing it. That is the only honest way to assert it: the pages are written
 * at build time, when there is no API to ask.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { App } from "../App";
import { TransportProvider } from "../TransportContext";
import type { Transport } from "../transport";
import { DEPLOYMENT_LABELS } from "../cloud";
import type { Me } from "../cloud";
import {
  GIB,
  enterpriseTerms,
  seedPlans,
} from "../../../../scripts/seo-plan-source.mjs";
import {
  LEGAL_PAGES,
  PATH_LABELS,
  PRIVATE_PATHS,
  PUBLIC_PAGES,
  PUBLIC_ENTERPRISE,
  PUBLIC_PLANS,
  SITE_ORIGIN,
  normalisePath,
  pageFor,
  prerenderedPaths,
  sitemapPaths,
} from "./content";
import { headFor, headInputFor, robotsTxt, sitemapXml } from "./head";
import { LegalArticle, MarketingPage, PlanCards, PublicNotFound } from "./Marketing";

/* ------------------------------------------------------------- the content */

describe("the public route table", () => {
  it("gives every page its own path, title and description", () => {
    const paths = PUBLIC_PAGES.map((p) => p.path);
    const titles = PUBLIC_PAGES.map((p) => p.title);
    const descriptions = PUBLIC_PAGES.map((p) => p.description);
    expect(new Set(paths).size).toBe(paths.length);
    expect(new Set(titles).size).toBe(titles.length);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  it("spells every path the way the server serves it", () => {
    for (const path of prerenderedPaths()) {
      expect(path.startsWith("/")).toBe(true);
      // The trailing slash is the real URL — `ServeDir` redirects to it — so
      // every canonical, link and sitemap entry has to carry it.
      if (path !== "/") expect(path.endsWith("/")).toBe(true);
      expect(path).not.toContain("//");
      expect(normalisePath(path.replace(/\/$/, ""))).toBe(path);
    }
  });

  it("links only to pages that exist, and labels every one of them", () => {
    const known = new Set(prerenderedPaths());
    for (const page of PUBLIC_PAGES) {
      for (const link of page.related) {
        expect(known.has(link)).toBe(true);
        expect(PATH_LABELS[link]).toBeTruthy();
      }
      expect(page.related).not.toContain(page.path);
    }
    for (const path of known) expect(PATH_LABELS[path]).toBeTruthy();
  });

  it("gives every page a heading, a lead and some questions", () => {
    for (const page of PUBLIC_PAGES) {
      expect(page.h1.length).toBeGreaterThan(1);
      expect(page.lead.length).toBeGreaterThan(20);
      expect(page.faq.length).toBeGreaterThanOrEqual(3);
      for (const f of page.faq) expect(f.a.length).toBeGreaterThan(15);
    }
  });

  it("asks a different set of questions on each page", () => {
    const questions = PUBLIC_PAGES.flatMap((p) => p.faq.map((f) => f.q));
    expect(new Set(questions).size).toBe(questions.length);
  });
});

describe("the prices on the public pages", () => {
  it("are the prices the server charges", async () => {
    const plans = await seedPlans();
    for (const plan of PUBLIC_PLANS) {
      const seeded = plans[plan.id];
      expect(seeded, `${plan.id} is not in SEED_PLANS`).toBeTruthy();
      expect(plan.label).toBe(seeded!.label);
      expect(plan.monthlyKrw).toBe(seeded!.monthly_price_krw);
      expect(plan.concurrent).toBe(seeded!.limits.max_concurrent_streams);
      expect(plan.broadcasts).toBe(seeded!.limits.max_broadcasts);
      expect(plan.storageGb * GIB).toBe(seeded!.limits.max_storage_bytes);
      expect(plan.uploadGb * GIB).toBe(seeded!.limits.max_upload_bytes);
    }
  });

  it("quote Enterprise's rate and minimum as the server holds them", async () => {
    // Enterprise has no seeded row: it is a rate and a minimum, and the rows are
    // written per channel count as people buy them. So the public page carries
    // the terms, and this is the check that keeps them honest.
    const terms = await enterpriseTerms();
    expect(PUBLIC_ENTERPRISE.minChannels).toBe(terms.min_channels);
    expect(PUBLIC_ENTERPRISE.pricePerChannelKrw).toBe(terms.price_per_channel_krw);
    expect(PUBLIC_ENTERPRISE.storageGbPerChannel * GIB).toBe(terms.storage_per_channel_bytes);
    expect(PUBLIC_ENTERPRISE.uploadGb * GIB).toBe(terms.upload_bytes);
    expect(PUBLIC_ENTERPRISE.broadcastsPerChannel).toBe(terms.broadcasts_per_channel);
  });

  it("start Enterprise above the plan Business tops out at", async () => {
    // The reason the minimum is where it is: three channels are cheaper on
    // Business, and the fourth is where paying per channel starts to win.
    const plans = await seedPlans();
    const business = plans["business"]!;
    const four = PUBLIC_ENTERPRISE.minChannels * PUBLIC_ENTERPRISE.pricePerChannelKrw;
    expect(four).toBeGreaterThan(business.monthly_price_krw);
    expect(PUBLIC_ENTERPRISE.pricePerChannelKrw).toBeLessThan(
      business.monthly_price_krw / business.limits.max_concurrent_streams!,
    );
    expect(PUBLIC_ENTERPRISE.minChannels).toBe(business.limits.max_concurrent_streams! + 1);
  });

  it("covers every plan that is on sale, and nothing that is not", async () => {
    const plans = await seedPlans();
    const onSale = Object.entries(plans)
      .filter(([, p]) => p.active)
      .map(([id]) => id)
      .sort();
    expect(PUBLIC_PLANS.map((p) => p.id).sort()).toEqual(onSale);
  });
});

/* ---------------------------------------------------------------- the head */

describe("the head of a public page", () => {
  const head = (path: string) => {
    const page = PUBLIC_PAGES.find((p) => p.path === path);
    return headFor(headInputFor(page!));
  };

  it("carries one title, one description and one canonical", () => {
    const html = head("/youtube-24-live/");
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/name="description"/g)).toHaveLength(1);
    expect(html).toContain(
      `<link rel="canonical" href="${SITE_ORIGIN}/youtube-24-live/" />`,
    );
  });

  it("puts the production origin on every absolute URL", () => {
    for (const page of [...PUBLIC_PAGES, ...LEGAL_PAGES]) {
      const html = headFor(headInputFor(page));
      for (const [, url] of html.matchAll(/href="(https?:[^"]+)"/g)) {
        expect(url!.startsWith(`${SITE_ORIGIN}/`)).toBe(true);
      }
      expect(html).toContain(`content="${SITE_ORIGIN}${page.path}"`);
    }
  });

  it("asks to be indexed, and says so once", () => {
    const html = head("/pricing/");
    expect(html.match(/name="robots"/g)).toHaveLength(1);
    expect(html).toContain('content="index,follow,max-image-preview:large"');
  });

  it("escapes what it puts in an attribute", () => {
    const html = headFor({
      path: "/pricing/",
      title: 'a "quoted" <title>',
      description: "a & b",
      indexable: true,
      shortTitle: "x",
    });
    expect(html).toContain("&quot;quoted&quot;");
    expect(html).toContain("a &amp; b");
    expect(html).not.toContain("<title>a \"");
  });

  it("describes the page in structured data, and invents nothing", () => {
    for (const page of PUBLIC_PAGES) {
      const html = headFor(headInputFor(page));
      const json = html.match(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
      );
      expect(json, `${page.path} has no JSON-LD`).toBeTruthy();
      const graph = JSON.parse(json![1]!)["@graph"] as { "@type": string }[];
      expect(graph.map((n) => n["@type"])).toContain("Organization");
      expect(graph.map((n) => n["@type"])).toContain("WebSite");
      const serialised = JSON.stringify(graph);
      for (const invented of ["aggregateRating", "ratingValue", "Review", "review"]) {
        expect(serialised).not.toContain(invented);
      }
      const faq = graph.find((n) => n["@type"] === "FAQPage") as
        | { mainEntity: { name: string; acceptedAnswer: { text: string } }[] }
        | undefined;
      // Every question in the schema is a question on the page, which is the
      // rule Google actually enforces.
      expect(faq?.mainEntity.map((q) => q.name)).toEqual(page.faq.map((f) => f.q));
      expect(faq?.mainEntity.map((q) => q.acceptedAnswer.text)).toEqual(
        page.faq.map((f) => f.a),
      );
    }
  });

  it("prices the product from the plan table", () => {
    const html = headFor(headInputFor(PUBLIC_PAGES.find((p) => p.path === "/pricing/")!));
    const graph = JSON.parse(
      html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!,
    )["@graph"] as { "@type": string; offers?: { name: string; price: string }[] }[];
    const app = graph.find((n) => n["@type"] === "SoftwareApplication");
    expect(app?.offers?.map((o) => [o.name, o.price])).toEqual(
      PUBLIC_PLANS.map((p) => [p.label, String(p.monthlyKrw)]),
    );
  });
});

describe("robots.txt and sitemap.xml", () => {
  it("declares the sitemap and keeps crawlers off the private paths", () => {
    const robots = robotsTxt();
    expect(robots).toContain(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`);
    expect(robots).toMatch(/^User-agent: \*$/m);
    expect(robots).toMatch(/^Allow: \/$/m);
    for (const path of PRIVATE_PATHS) {
      expect(robots).toContain(`Disallow: ${path}`);
    }
    for (const page of PUBLIC_PAGES) {
      expect(robots).not.toMatch(new RegExp(`^Disallow: ${page.path}$`, "m"));
    }
  });

  it("lists every public page once, absolutely, and nothing private", () => {
    const xml = sitemapXml();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);
    expect(locs).toEqual(sitemapPaths().map((p) => `${SITE_ORIGIN}${p}`));
    expect(new Set(locs).size).toBe(locs.length);
    for (const loc of locs) {
      expect(loc.startsWith(`${SITE_ORIGIN}/`)).toBe(true);
      for (const path of PRIVATE_PATHS) {
        expect(loc.slice(SITE_ORIGIN.length).startsWith(path)).toBe(false);
      }
    }
  });

  it("leaves a page that is not indexable out of the sitemap", () => {
    for (const page of PUBLIC_PAGES) {
      if (page.indexable) continue;
      expect(sitemapPaths()).not.toContain(page.path);
    }
  });
});

/* --------------------------------------------------------------- the pages */

describe("a rendered public page", () => {
  it("has exactly one h1, and it is the page's own heading", () => {
    for (const page of PUBLIC_PAGES) {
      const { unmount } = render(<MarketingPage page={page} />);
      const headings = screen.getAllByRole("heading", { level: 1 });
      expect(headings).toHaveLength(1);
      expect(headings[0]).toHaveTextContent(page.h1);
      unmount();
    }
  });

  it("writes the questions and the answers into the markup", () => {
    const page = PUBLIC_PAGES.find((p) => p.path === "/youtube-24-live/")!;
    render(<MarketingPage page={page} />);
    for (const f of page.faq) {
      expect(screen.getByText(f.q)).toBeInTheDocument();
      expect(screen.getByText(f.a)).toBeInTheDocument();
    }
  });

  it("links to the other pages, so one of them found is all of them found", () => {
    const page = PUBLIC_PAGES.find((p) => p.path === "/playlist-live/")!;
    render(<MarketingPage page={page} />);
    for (const link of [...page.related, "/terms/", "/privacy/"]) {
      expect(
        document.querySelector(`a[href="${link}"]`),
        `no link to ${link}`,
      ).toBeTruthy();
    }
    // Nothing points at a URL that is not a page.
    for (const a of Array.from(document.querySelectorAll("a[href^='/']"))) {
      const href = a.getAttribute("href")!;
      expect(prerenderedPaths()).toContain(href);
    }
  });

  it("shows the plan numbers the plan table holds, each against its own label", () => {
    render(<PlanCards />);
    // Read each figure from the row it belongs to rather than from the card as
    // a whole. Two rows can legitimately carry the same number — Basic's
    // account ceiling and its per-file ceiling are both 10GB — and a bare text
    // query then either throws on the duplicate or, worse, passes while the two
    // values are the wrong way round.
    const figure = (card: HTMLElement, label: string) => {
      const dt = within(card).getByText(label);
      const dd = dt.parentElement?.querySelector("dd");
      if (!dd) throw new Error(`"${label}" 행에 값이 없습니다`);
      return dd.textContent;
    };
    for (const plan of PUBLIC_PLANS) {
      const card = screen.getByRole("heading", { name: plan.label }).closest("section")!;
      expect(within(card).getByText(`₩${plan.monthlyKrw.toLocaleString("en-US")}`)).toBeInTheDocument();
      expect(figure(card, "저장 용량")).toBe(`${plan.storageGb}GB`);
      expect(figure(card, "파일 하나 최대")).toBe(`${plan.uploadGb}GB`);
      expect(figure(card, "동시 송출")).toBe(`${plan.concurrent}개`);
      expect(figure(card, "저장 방송 수")).toBe(`${plan.broadcasts}개`);
    }
  });

  it("renders a legal document from the same words the app shows", () => {
    render(<LegalArticle page={LEGAL_PAGES[0]!} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("이용약관");
    expect(screen.getByRole("heading", { name: "제5조 (YouTube 연동)" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "YouTube 서비스 약관" })).toHaveAttribute(
      "href",
      "https://www.youtube.com/t/terms",
    );
  });

  it("the privacy policy carries what the YouTube API audit asks for", () => {
    render(<LegalArticle page={LEGAL_PAGES[1]!} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("개인정보처리방침");
    for (const href of [
      "https://www.youtube.com/t/terms",
      "https://policies.google.com/privacy",
      "https://myaccount.google.com/permissions",
    ]) {
      expect(screen.getAllByRole("link").some((a) => a.getAttribute("href") === href)).toBe(true);
    }
  });

  it("says a URL does not exist rather than pretending it does", () => {
    render(<PublicNotFound path="/nope" />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "페이지를 찾을 수 없습니다",
    );
    expect(screen.getByText("/nope")).toBeInTheDocument();
  });
});

/* ----------------------------------------------------------------- routing */

const ME: Me = {
  id: "u1",
  email: "a@b.kr",
  name: "운영자",
  role: "member",
  plan_id: "pro",
};

/** Only the methods the screens under test actually call. */
function transport(over: Partial<Transport> = {}): Transport {
  return {
    kind: "web",
    me: vi.fn().mockRejectedValue(new Error("signed out")),
    logout: vi.fn().mockResolvedValue(undefined),
    login: vi.fn(),
    register: vi.fn(),
    plans: vi.fn().mockResolvedValue([]),
    billingStatus: vi
      .fn()
      .mockResolvedValue({ subscription: null, provider: "payapp", configured: true }),
    listMedia: vi.fn().mockResolvedValue([]),
    listDestinations: vi.fn().mockResolvedValue([]),
    dashboard: vi
      .fn()
      .mockResolvedValue({ plan_label: "Pro", active: 0, allowed: 2, broadcasts: [] }),
    watchDashboard: vi.fn().mockReturnValue(() => undefined),
    health: vi.fn().mockResolvedValue({
      status: "ok",
      version: "test",
      deployment: "cloud",
      checks: { api: true, database: true, ffmpeg: true, ffmpeg_rtmps: true, storage: true },
    }),
    subscription: vi.fn().mockResolvedValue({ active: true }),
    ...over,
  } as unknown as Transport;
}

function at(path: string, t: Transport = transport()): ReactElement {
  window.history.replaceState({}, "", path);
  document.head.innerHTML = "";
  return <TransportProvider value={t}>{<App />}</TransportProvider>;
}

describe("where the app sends each URL", () => {
  it("shows a landing page without waiting for the session check", () => {
    const t = transport({ me: vi.fn(() => new Promise<Me>(() => undefined)) });
    render(at("/youtube-24-live/", t));
    // Not a spinner: the heading is there on the first paint.
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "유튜브 24시간 라이브 방송",
    );
    expect(screen.queryByText("불러오는 중…")).not.toBeInTheDocument();
  });

  it("keeps the way in on the front page, under the marketing copy", async () => {
    render(at("/"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
        pageFor("/")!.h1,
      ),
    );
    // The sign-in form is still on `/`, which is where every existing member
    // expects it to be.
    expect(screen.getByLabelText("이메일")).toBeInTheDocument();
    expect(screen.getByLabelText("비밀번호")).toBeInTheDocument();
    // And only one h1 — the page's, not the form's.
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("shows the public price list to a visitor who is not signed in", async () => {
    render(at("/pricing/"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("요금제"),
    );
    expect(screen.getByRole("heading", { name: "Basic" })).toBeInTheDocument();
  });

  it("still gives a signed-in member the app on its own URLs", async () => {
    const t = transport({ me: vi.fn().mockResolvedValue(ME) });
    render(at("/", t));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "로그아웃" })).toBeInTheDocument(),
    );
    // The app's tabs, not a marketing page.
    expect(screen.getByRole("button", { name: "방송" })).toBeInTheDocument();
    expect(screen.queryByText(pageFor("/")!.lead)).not.toBeInTheDocument();
  });

  it("still opens the pricing tab for a signed-in member", async () => {
    const t = transport({ me: vi.fn().mockResolvedValue(ME) });
    render(at("/pricing/", t));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "요금제" })).toHaveAttribute(
        "aria-current",
        "page",
      ),
    );
  });

  it("keeps the deployment banner off the public home page", async () => {
    render(at("/"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
        pageFor("/")!.h1,
      ),
    );
    // The banner reads "REMOTE CLOUD SERVER / 서버에서 방송이 실행됩니다…", which
    // was the first text on the document and the sentence Google quoted as the
    // snippet. It is not rendered here — and it is not removed from anywhere
    // else, which the next two tests hold.
    expect(screen.queryByTestId("deployment-banner")).not.toBeInTheDocument();
    expect(screen.queryByText("REMOTE CLOUD SERVER")).not.toBeInTheDocument();
    expect(
      screen.queryByText(DEPLOYMENT_LABELS.cloud.hint),
    ).not.toBeInTheDocument();
    // What a search result should quote instead is on the page.
    expect(screen.getByText(pageFor("/")!.lead)).toBeInTheDocument();
  });

  it("still shows a signed-in member the deployment banner", async () => {
    const t = transport({ me: vi.fn().mockResolvedValue(ME) });
    render(at("/", t));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "로그아웃" })).toBeInTheDocument(),
    );
    const banner = await screen.findByTestId("deployment-banner");
    expect(banner).toHaveAttribute("data-deployment", "cloud");
    expect(banner).toHaveTextContent("REMOTE CLOUD SERVER");
    expect(banner).toHaveTextContent(DEPLOYMENT_LABELS.cloud.hint);
  });

  it("leaves the banner on the other signed-out screens", async () => {
    // `/pricing/` is deliberately untouched: the change is the home page only.
    render(at("/pricing/"));
    expect(await screen.findByTestId("deployment-banner")).toHaveTextContent(
      "REMOTE CLOUD SERVER",
    );
  });

  it("answers an unknown URL honestly, and asks not to be indexed for it", async () => {
    render(at("/no-such-page"));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "페이지를 찾을 수 없습니다",
    );
    await waitFor(() =>
      expect(
        document.querySelector('meta[name="robots"]')?.getAttribute("content"),
      ).toBe("noindex,follow"),
    );
    // And it does not keep the home page's canonical, which would hand the
    // `noindex` to the home page.
    expect(document.querySelector('link[rel="canonical"]')).toBeNull();
  });

  it("marks the console noindex and leaves the refusal to the server", async () => {
    const t = transport({ me: vi.fn().mockResolvedValue(ME) });
    render(at("/admin", t));
    await waitFor(() =>
      expect(
        document.querySelector('meta[name="robots"]')?.getAttribute("content"),
      ).toBe("noindex,follow"),
    );
    // A member typing the URL is still told no — unchanged by any of this.
    //
    // `findByText`, not `getByText`: the robots tag above is written while the
    // page is still loading, so waiting for it says nothing about whether the
    // refusal has rendered. On a loaded Windows runner the assertion ran
    // against `불러오는 중…` and the job failed on behaviour that is correct.
    expect(await screen.findByText("관리자만 열 수 있는 페이지입니다.")).toBeInTheDocument();
  });

  it("does not touch the robots tag the server sent for a real page", async () => {
    document.head.innerHTML =
      '<meta name="robots" content="index,follow"><link rel="canonical" href="https://247streams.kr/pricing/">';
    window.history.replaceState({}, "", "/pricing/");
    render(
      <TransportProvider value={transport()}>
        <App />
      </TransportProvider>,
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("요금제"),
    );
    expect(
      document.querySelector('meta[name="robots"]')?.getAttribute("content"),
    ).toBe("index,follow");
    expect(document.querySelector('link[rel="canonical"]')).not.toBeNull();
  });
});

/* ------------------------------------------------- search consoles and GEO */

describe("what the search consoles and answer engines read", async () => {
  const head = await import("./head");
  const content = await import("./content");

  it("writes a verification tag only for a code that has been filled in", () => {
    const home = head.headFor(head.headInputFor(content.PUBLIC_PAGES[0]!));
    for (const [name, code] of [
      ["google-site-verification", content.SITE_VERIFICATION.google],
      ["naver-site-verification", content.SITE_VERIFICATION.naver],
    ] as const) {
      expect(home.includes(`name="${name}"`)).toBe(code !== "");
      if (code) expect(home).toContain(`content="${code}"`);
    }
  });

  it("names a share image of the size it says", () => {
    const html = head.headFor(head.headInputFor(content.PUBLIC_PAGES[1]!));
    expect(html).toContain(`content="${content.SITE_ORIGIN}${content.OG_IMAGE.path}"`);
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
  });

  it("gives every named crawler the same private paths as everyone else", () => {
    const robots = head.robotsTxt();
    const groups = robots.split("\n\n").filter((g) => g.startsWith("User-agent"));
    expect(groups.length).toBe(2);
    for (const g of groups) {
      for (const p of content.PRIVATE_PATHS) expect(g).toContain(`Disallow: ${p}`);
    }
    for (const bot of head.NAMED_CRAWLERS) expect(robots).toContain(`User-agent: ${bot}\n`);
  });

  it("lists in llms.txt and rss.xml every URL the sitemap lists", () => {
    const llms = head.llmsTxt();
    const rss = head.rssXml();
    for (const path of content.sitemapPaths()) {
      expect(llms).toContain(`(${content.canonicalFor(path)})`);
    }
    for (const page of content.PUBLIC_PAGES.filter((p) => p.indexable)) {
      expect(rss).toContain(`<link>${content.canonicalFor(page.path)}</link>`);
    }
  });

  it("puts every question from the pages into llms-full.txt", () => {
    const full = head.llmsFullTxt();
    for (const page of content.PUBLIC_PAGES) {
      for (const f of page.faq) expect(full).toContain(f.q);
    }
  });
});

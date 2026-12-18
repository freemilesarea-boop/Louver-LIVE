/**
 * The `<head>` of every public page, `robots.txt` and `sitemap.xml`.
 *
 * Strings, not JSX, because the only consumer that matters is the build-time
 * prerender: these tags have to exist in the HTML the server sends, before any
 * script runs, or a crawler that does not render JavaScript sees none of them.
 *
 * Every structured-data object below describes something that is visible on the
 * same page. There is no rating, no review and no customer count anywhere in
 * this file, because none of those exist to describe.
 */
import {
  LEGAL_PAGES,
  LOGO_PATH,
  OG_IMAGE,
  PATH_LABELS,
  PLAN_INCLUDES,
  PUBLIC_ENTERPRISE,
  SITE_VERIFICATION,
  formatKrw,
  PRIVATE_PATHS,
  PUBLIC_PAGES,
  PUBLIC_PLANS,
  SITE_NAME,
  SITE_ORIGIN,
  canonicalFor,
  sitemapPaths,
} from "./content";
import type { LegalSeo, PublicPage } from "./content";
import { LEGAL_CONTENT, OPERATOR } from "../pages/legal-content";

/** What the head builder needs, whichever kind of page it is. */
export interface HeadInput {
  path: string;
  title: string;
  description: string;
  indexable: boolean;
  /** The page's own name, for the breadcrumb. The `<h1>`, not the `<title>`. */
  shortTitle: string;
  faq?: { q: string; a: string }[];
}

export function headInputFor(page: PublicPage | LegalSeo): HeadInput {
  if ("h1" in page) {
    return {
      path: page.path,
      title: page.title,
      description: page.description,
      indexable: page.indexable,
      shortTitle: page.h1,
      faq: page.faq,
    };
  }
  return {
    path: page.path,
    title: page.title,
    description: page.description,
    // A legal page is thin on purpose, but it is a real page with its own URL
    // and its own canonical, so it is indexable rather than hidden.
    indexable: true,
    shortTitle: LEGAL_CONTENT[page.which].title,
  };
}

/** HTML-escapes text going into an attribute or a text node. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Escapes a JSON-LD payload.
 *
 * Only `<` needs it, and only because `</script` inside a string would end the
 * element early. `JSON.stringify` has already quoted everything else.
 */
function jsonLd(value: unknown): string {
  const json = JSON.stringify(value).replace(/</g, "\\u003c");
  return `<script type="application/ld+json">${json}</script>`;
}

const ORGANISATION = {
  "@type": "Organization",
  "@id": `${SITE_ORIGIN}/#organization`,
  name: SITE_NAME,
  url: `${SITE_ORIGIN}/`,
  logo: `${SITE_ORIGIN}${LOGO_PATH}`,
  description:
    "업로드한 영상을 클라우드 서버에서 YouTube로 송출하는 24시간 라이브 송출 서비스",
  ...(OPERATOR.email
    ? {
        contactPoint: {
          "@type": "ContactPoint",
          contactType: "customer support",
          email: OPERATOR.email,
          availableLanguage: ["ko"],
        },
      }
    : {}),
};

const WEBSITE = {
  "@type": "WebSite",
  "@id": `${SITE_ORIGIN}/#website`,
  name: SITE_NAME,
  url: `${SITE_ORIGIN}/`,
  inLanguage: "ko-KR",
  publisher: { "@id": `${SITE_ORIGIN}/#organization` },
};

/**
 * The product, with its real prices.
 *
 * `offers` is built from `PUBLIC_PLANS`, which a test holds equal to the
 * server's own plan table — so the price in the search result, the price on the
 * page and the price PayApp is asked for are one number.
 */
function softwareApplication() {
  return {
    "@type": "SoftwareApplication",
    "@id": `${SITE_ORIGIN}/#service`,
    name: SITE_NAME,
    url: `${SITE_ORIGIN}/`,
    applicationCategory: "MultimediaApplication",
    applicationSubCategory: "라이브 스트리밍 송출",
    operatingSystem: "Web",
    inLanguage: "ko-KR",
    description:
      "영상을 업로드하면 서버가 YouTube로 24시간 라이브를 송출합니다. 플레이리스트 송출, 예약 시작, 자동 재연결을 제공합니다.",
    publisher: { "@id": `${SITE_ORIGIN}/#organization` },
    offers: PUBLIC_PLANS.map((p) => ({
      "@type": "Offer",
      name: p.label,
      price: String(p.monthlyKrw),
      priceCurrency: "KRW",
      category: "월 구독",
      url: canonicalFor("/pricing/"),
    })),
  };
}

function faqPage(path: string, faq: { q: string; a: string }[]) {
  return {
    "@type": "FAQPage",
    "@id": `${canonicalFor(path)}#faq`,
    mainEntity: faq.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
}

function breadcrumb(path: string, title: string) {
  return {
    "@type": "BreadcrumbList",
    "@id": `${canonicalFor(path)}#breadcrumb`,
    itemListElement: [
      {
        "@type": "ListItem",
        position: 1,
        name: SITE_NAME,
        item: `${SITE_ORIGIN}/`,
      },
      { "@type": "ListItem", position: 2, name: title, item: canonicalFor(path) },
    ],
  };
}

/** Everything in one `@graph`, which is one script tag instead of four. */
export function structuredData(input: HeadInput): string {
  const graph: unknown[] = [ORGANISATION, WEBSITE];
  if (input.path === "/" || input.path === "/pricing/") {
    graph.push(softwareApplication());
  }
  if (input.faq && input.faq.length > 0) {
    graph.push(faqPage(input.path, input.faq));
  }
  if (input.path !== "/") {
    graph.push(breadcrumb(input.path, input.shortTitle));
  }
  return jsonLd({ "@context": "https://schema.org", "@graph": graph });
}

/**
 * The head of one page, as HTML.
 *
 * `canonical` is always absolute and always on the production origin, in the
 * one spelling the server serves: with the trailing slash. A query string never
 * reaches it, so `?utm_source=...` and the bare URL collapse to one page.
 */
export function headFor(input: HeadInput): string {
  const url = canonicalFor(input.path);
  const title = escapeHtml(input.title);
  const description = escapeHtml(input.description);
  const robots = input.indexable
    ? "index,follow,max-image-preview:large"
    : "noindex,follow";
  const image = `${SITE_ORIGIN}${OG_IMAGE.path}`;
  const verification =
    input.path === "/"
      ? [
          SITE_VERIFICATION.google &&
            `<meta name="google-site-verification" content="${escapeHtml(SITE_VERIFICATION.google)}" />`,
          SITE_VERIFICATION.naver &&
            `<meta name="naver-site-verification" content="${escapeHtml(SITE_VERIFICATION.naver)}" />`,
        ].filter((t): t is string => !!t)
      : [];
  return [
    ...verification,
    `<title>${title}</title>`,
    `<meta name="description" content="${description}" />`,
    `<meta name="robots" content="${robots}" />`,
    `<link rel="canonical" href="${url}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${SITE_NAME}" />`,
    `<meta property="og:locale" content="ko_KR" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:url" content="${url}" />`,
    `<meta property="og:image" content="${image}" />`,
    `<meta property="og:image:width" content="${OG_IMAGE.width}" />`,
    `<meta property="og:image:height" content="${OG_IMAGE.height}" />`,
    `<meta property="og:image:alt" content="${escapeHtml(OG_IMAGE.alt)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${description}" />`,
    `<meta name="twitter:image" content="${image}" />`,
    `<link rel="alternate" type="application/rss+xml" title="${SITE_NAME}" href="${SITE_ORIGIN}/rss.xml" />`,
    structuredData(input),
  ].join("\n    ");
}

/* ------------------------------------------------------------ robots.txt */

/**
 * `robots.txt`.
 *
 * The disallowed paths are not protected by this file — the server checks every
 * request again, and `/admin` refuses a member whether or not a crawler was
 * told to stay away. What this does is keep the signed-out rendering of private
 * screens out of the index, and keep the crawl budget on the pages that have
 * something to read.
 */
/**
 * Crawlers named on purpose: 네이버 (Yeti), Daum, Bing, and the AI search and
 * answer engines. `*` already lets them in; naming them is for the reader of
 * this file — the decision that answer engines may read the public pages was
 * made deliberately, so that a question about 24시간 유튜브 라이브 can be
 * answered with this service in it. A named group replaces `*` for that bot,
 * so it carries the same Disallow lines.
 */
export const NAMED_CRAWLERS = [
  "Yeti",
  "Daumoa",
  "Bingbot",
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-SearchBot",
  "Claude-User",
  "PerplexityBot",
  "Google-Extended",
] as const;

export function robotsTxt(): string {
  const rules = ["Allow: /", ...PRIVATE_PATHS.map((p) => `Disallow: ${p}`)];
  return [
    "User-agent: *",
    ...rules,
    "",
    ...NAMED_CRAWLERS.map((bot) => `User-agent: ${bot}`),
    ...rules,
    "",
    `Sitemap: ${SITE_ORIGIN}/sitemap.xml`,
    "",
  ].join("\n");
}

/* ----------------------------------------------------------- sitemap.xml */

/**
 * `sitemap.xml`.
 *
 * `<loc>` and nothing else. `lastmod` would have to be a real content date and
 * the build does not know one — stamping every URL with the build time on every
 * deploy is a lie that search engines learn to ignore. `changefreq` and
 * `priority` Google states it does not use.
 */
export function sitemapXml(): string {
  const urls = sitemapPaths()
    .map((p) => `  <url><loc>${canonicalFor(p)}</loc></url>`)
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    urls,
    "</urlset>",
    "",
  ].join("\n");
}

/** Every page the prerender writes, with the head it gets. */
export function allHeadInputs(): HeadInput[] {
  return [
    ...PUBLIC_PAGES.map((p) => headInputFor(p)),
    ...LEGAL_PAGES.map((p) => headInputFor(p)),
  ];
}

/* ------------------------------------------------------------- llms.txt */

function planLines(): string[] {
  return [
    ...PUBLIC_PLANS.map(
      (p) =>
        `- ${p.label}: 월 ${formatKrw(p.monthlyKrw)} — 동시 송출 ${p.concurrent}개, 저장 ${p.storageGb}GB, 파일당 최대 ${p.uploadGb}GB, 저장 방송 ${p.broadcasts}개`,
    ),
    `- Enterprise: 채널 ${PUBLIC_ENTERPRISE.minChannels}개 이상, 채널당 월 ${formatKrw(PUBLIC_ENTERPRISE.pricePerChannelKrw)} — 채널당 저장 ${PUBLIC_ENTERPRISE.storageGbPerChannel}GB`,
  ];
}

const LLMS_SUMMARY =
  "247streams는 업로드한 영상 파일을 클라우드 서버가 YouTube 라이브로 24시간 송출하는 한국어 웹 서비스입니다. 이용자의 PC나 OBS를 켜 두지 않아도 방송이 유지되며, 플레이리스트 송출, 반복 재생, 예약 시작·종료, 끊김 시 자동 재연결을 제공합니다. 실시간 카메라·화면 캡처 방송은 지원하지 않습니다.";

/**
 * `/llms.txt` — the site in one page, for answer engines.
 *
 * Written from the same content as the HTML, so it cannot say anything the
 * pages do not. The format is the llms.txt proposal: a title, a one-paragraph
 * summary, then sections of links with a line each.
 */
export function llmsTxt(): string {
  const pages = [...PUBLIC_PAGES, ...LEGAL_PAGES];
  return [
    `# ${SITE_NAME}`,
    "",
    `> ${LLMS_SUMMARY}`,
    "",
    "## 요금제 (월 정기결제, PayApp)",
    "",
    ...planLines(),
    "",
    "## 모든 요금제에 포함",
    "",
    ...PLAN_INCLUDES.map((f) => `- ${f}`),
    "",
    "## 페이지",
    "",
    ...pages.map((p) => `- [${PATH_LABELS[p.path] ?? p.title}](${canonicalFor(p.path)}): ${p.description}`),
    "",
    "## 자세한 내용",
    "",
    `- [전체 본문](${SITE_ORIGIN}/llms-full.txt): 모든 안내 페이지의 본문과 자주 묻는 질문`,
    "",
  ].join("\n");
}

/** `/llms-full.txt` — every public page's text and questions, in Markdown. */
export function llmsFullTxt(): string {
  const out: string[] = [`# ${SITE_NAME}`, "", `> ${LLMS_SUMMARY}`, ""];
  for (const page of PUBLIC_PAGES.filter((p) => p.indexable)) {
    out.push(`## ${page.h1}`, "", `출처: ${canonicalFor(page.path)}`, "", page.lead, "");
    for (const section of page.sections) {
      out.push(`### ${section.heading}`, "");
      for (const para of section.body) out.push(para, "");
      if (section.points) out.push(...section.points.map((pt) => `- ${pt}`), "");
    }
    if (page.path === "/pricing/") {
      out.push("### 요금표", "", ...planLines(), "");
    }
    out.push("### 자주 묻는 질문", "");
    for (const f of page.faq) out.push(`**${f.q}**`, "", f.a, "");
  }
  return out.join("\n");
}

/* --------------------------------------------------------------- rss.xml */

/**
 * `/rss.xml` — the guide pages as a feed. 네이버 서치어드바이저 takes an RSS
 * feed alongside the sitemap and uses it to find pages. No `pubDate`: the build
 * knows no real date for a page, for the same reason the sitemap has no
 * `lastmod`.
 */
export function rssXml(): string {
  const x = (v: string) => escapeHtml(v);
  const items = PUBLIC_PAGES.filter((p) => p.indexable).map((p) =>
    [
      "    <item>",
      `      <title>${x(p.title)}</title>`,
      `      <link>${canonicalFor(p.path)}</link>`,
      `      <guid isPermaLink="true">${canonicalFor(p.path)}</guid>`,
      `      <description>${x(p.description)}</description>`,
      "    </item>",
    ].join("\n"),
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    "  <channel>",
    `    <title>${SITE_NAME}</title>`,
    `    <link>${SITE_ORIGIN}/</link>`,
    `    <description>${x(LLMS_SUMMARY)}</description>`,
    "    <language>ko</language>",
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}

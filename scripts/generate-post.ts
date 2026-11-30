/**
 * AI 블로그 자동 글 생성 스크립트
 * 사용법: npx tsx scripts/generate-post.ts
 * 크론탭: 0 9 * * 1-5 cd /path/to/my-blog && npx tsx scripts/generate-post.ts
 *
 * 동작 순서:
 *  1. products.json에 미사용 상품이 있으면 → 상품 리뷰 포스팅 생성 (쿠팡 파트너스 링크 포함)
 *  2. 상품이 없으면 → topics.ts 기반 일반 포스팅 생성
 *  3. 주제도 소진되면 → 자동 주제 모드: 형제 채널 최근 글 + 계절로 구매 가이드 주제 추론 (auto-topic.ts)
 */

import Anthropic from "@anthropic-ai/sdk";
import { withCodexWriter } from "./writer";
import { planQueries, pickImage } from "./images";
import { Pool } from "pg";
import { allTopics, Topic } from "./topics";
import { inferAutoTopic, AUTO_GUIDE_RULES } from "./auto-topic";
import { loadProducts, saveProducts, Product } from "./add-product";
import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";

// .env.local 로드
dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

// ── DB 연결 (Neon PostgreSQL) ─────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// ── Claude 클라이언트 ─────────────────────────────
// ANTHROPIC_API_KEY는 Claude Code CLI가 자동으로 읽어 구독 인증을 덮어쓰므로 사용하지 않음.
// 우선순위: CLAUDE_CODE_OAUTH_TOKEN(구독) → BLOG_ANTHROPIC_API_KEY(스크립트 전용 API 키)
const oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const apiKey = process.env.BLOG_ANTHROPIC_API_KEY;
if (!oauthToken && !apiKey) {
  console.error(
    "❌ CLAUDE_CODE_OAUTH_TOKEN 또는 BLOG_ANTHROPIC_API_KEY가 .env.local에 필요합니다.\n" +
      "   구독 사용: `claude setup-token` 실행 후 CLAUDE_CODE_OAUTH_TOKEN에 토큰 입력"
  );
  process.exit(1);
}
// 집필은 Codex(ChatGPT 구독)가 먼저, 실패하면 Claude가 대신 쓴다 (2026-11-23, scripts/writer.ts · WRITER=claude로 되돌림)
const anthropic = withCodexWriter(oauthToken
  ? new Anthropic({ authToken: oauthToken })
  : new Anthropic({ apiKey: apiKey! }), "deuktem");

// ── 카테고리 → Unsplash 검색어 맵 ────────────────
const CATEGORY_QUERY: Record<string, string> = {
  bidding: "real estate auction people meeting",
  law:     "lawyer people office consultation",
  before:  "house inspection people property",
  after:   "house keys family moving people",
  tax:     "finance advisor meeting people",
  ai:      "technology people computer office",
  // 상품 카테고리
  가전:    "home appliance electronics product",
  생활:    "home living product lifestyle",
  주방:    "kitchen cooking utensil product",
  식품:    "food healthy nutrition product",
  패션:    "fashion clothing style product",
  뷰티:    "beauty skincare cosmetics product",
  스포츠:  "sports fitness exercise product",
  육아:    "baby child parenting product",
  반려동물: "pet animal care product",
  상품리뷰: "shopping product review lifestyle",
};

interface UnsplashResult {
  url: string;
  attribution: string;
}

// ── DB에서 이미 사용된 이미지 URL 조회 ──
async function getUsedImageIds(): Promise<Set<string>> {
  const { rows } = await pool.query(
    "SELECT thumbnail_url, content FROM posts WHERE status = 'published'"
  );
  const ids = new Set<string>();
  const inlineRegex = /src="(https:\/\/images\.unsplash\.com\/[^"?]+)/g;

  for (const row of rows) {
    if (row.thumbnail_url) {
      ids.add((row.thumbnail_url as string).split("?")[0]);
    }
    let match;
    while ((match = inlineRegex.exec(row.content as string)) !== null) {
      ids.add(match[1]);
    }
    inlineRegex.lastIndex = 0;
  }
  return ids;
}

// ── Unsplash 이미지 여러 장 가져오기 ─
async function fetchUnsplashImages(category: string, count: number, usedIds: Set<string> = new Set()): Promise<UnsplashResult[]> {
  const unsplashKey = process.env.UNSPLASH_ACCESS_KEY;
  if (!unsplashKey) {
    writeLog("⚠️  UNSPLASH_ACCESS_KEY 미설정 — 이미지 없이 진행");
    return [];
  }

  const query = CATEGORY_QUERY[category] ?? "product shopping lifestyle";

  try {
    const results: UnsplashResult[] = [];
    let page = 1;

    while (results.length < count && page <= 3) {
      const url = new URL("https://api.unsplash.com/search/photos");
      url.searchParams.set("query", query);
      url.searchParams.set("per_page", "10");
      url.searchParams.set("orientation", "landscape");
      url.searchParams.set("page", String(page));

      const res = await fetch(url.toString(), {
        headers: { Authorization: `Client-ID ${unsplashKey}` },
      });

      if (!res.ok) {
        writeLog(`⚠️  Unsplash API 오류 (${res.status}) — 이미지 없이 진행`);
        break;
      }

      const data = await res.json() as {
        results: Array<{
          id: string;
          urls: { regular: string };
          user: { name: string };
          links: { html: string };
        }>;
      };

      if (!data.results?.length) break;

      for (const photo of data.results) {
        const baseUrl = photo.urls.regular.split("?")[0];
        if (usedIds.has(baseUrl)) continue;
        usedIds.add(baseUrl);
        results.push({
          url: photo.urls.regular,
          attribution: `<a href="${photo.links.html}?utm_source=my_blog&utm_medium=referral" rel="noopener noreferrer" style="color:rgba(255,255,255,0.9);">${photo.user.name}</a> / Unsplash`,
        });
        if (results.length >= count) break;
      }

      page++;
    }

    if (!results.length) writeLog("⚠️  Unsplash 미사용 이미지 없음 — 이미지 없이 진행");
    return results;
  } catch (err) {
    writeLog(`⚠️  Unsplash fetch 실패: ${err instanceof Error ? err.message : String(err)} — 이미지 없이 진행`);
    return [];
  }
}

// ── Unsplash 이미지 삽입 (일반 포스팅용) ─────────
function injectImagesIntoContent(html: string, images: UnsplashResult[]): string {
  if (!images.length) return html;

  const DELIMITER = "</h2>";
  const parts = html.split(DELIMITER);

  // h2 이후 섹션마다 순서대로 이미지 삽입
  let imgIdx = 0;
  for (let i = 1; i < parts.length && imgIdx < images.length; i++) {
    const img = images[imgIdx++];
    const caption = img.attribution
      ? [
          `<figcaption style="position:absolute;bottom:8px;right:10px;font-size:0.65rem;`,
          `color:rgba(255,255,255,0.85);background:rgba(0,0,0,0.45);`,
          `padding:2px 7px;border-radius:4px;line-height:1.5;white-space:nowrap;">`,
          img.attribution,
          `</figcaption>`,
        ].join("")
      : "";
    const figure = [
      `<figure style="margin:1.75em 0;position:relative;display:block;">`,
      `<img src="${img.url}" alt="관련 이미지" loading="lazy"`,
      ` style="width:100%;max-height:400px;object-fit:cover;border-radius:10px;border:1px solid var(--border);display:block;" />`,
      caption,
      `</figure>`,
    ].join("");
    parts[i] = parts[i] + figure;
  }

  return parts.join(DELIMITER);
}

// ── 네이버 이미지 검색으로 상품 이미지 가져오기 ──
interface NaverImage { url: string; width: number; height: number; }

async function fetchNaverImages(query: string, count: number = 6): Promise<NaverImage[]> {
  const clientId = process.env.NAVER_CLIENT_ID;
  const clientSecret = process.env.NAVER_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    writeLog("⚠️  NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 미설정");
    return [];
  }

  try {
    writeLog(`🖼️  네이버 이미지 검색 중: "${query}"`);

    const url = new URL("https://openapi.naver.com/v1/search/image");
    url.searchParams.set("query", query);
    url.searchParams.set("display", String(count * 2)); // 여유있게 요청
    url.searchParams.set("sort", "sim");
    url.searchParams.set("filter", "large");

    const res = await fetch(url.toString(), {
      headers: {
        "X-Naver-Client-Id": clientId,
        "X-Naver-Client-Secret": clientSecret,
      },
    });

    if (!res.ok) {
      writeLog(`⚠️  네이버 API 오류 (${res.status})`);
      return [];
    }

    const data = await res.json() as {
      items: Array<{ link: string; thumbnail: string; sizewidth: string; sizeheight: string }>;
    };

    // 워터마크 스톡 이미지 도메인 제외 (CLAUDE.md 저작권 주의)
    const BLOCKED_DOMAINS = ["depositphotos", "shutterstock", "istockphoto", "gettyimages", "123rf", "alamy", "dreamstime", "freepik", "stock.adobe"];
    // 작은 이미지 제외, 최대 count장 (width·height 포함 반환)
    const images = data.items
      .filter(item => Number(item.sizewidth) >= 300 && item.link.startsWith("http"))
      .filter(item => !BLOCKED_DOMAINS.some(d => item.link.toLowerCase().includes(d)))
      .map(item => ({
        url: item.link,
        width: Number(item.sizewidth) || 0,
        height: Number(item.sizeheight) || 0,
      }))
      .slice(0, count);

    writeLog(`🖼️  네이버 이미지 ${images.length}장 수집 완료`);
    return images;
  } catch (err) {
    writeLog(`⚠️  네이버 이미지 검색 실패: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

// ── 이미지 비율에 맞는 figure HTML 생성 ──────────
function buildImageFigure(img: NaverImage, alt: string, loading: "eager" | "lazy", linkUrl?: string): string {
  const isPortrait = img.height > img.width * 1.2; // 세로가 긴 이미지
  const isSquare = Math.abs(img.width - img.height) / Math.max(img.width, img.height) < 0.15;

  // 세로형: 너무 넓게 펼치지 않고 중앙 정렬로 자연스럽게
  const wrapStyle = isPortrait
    ? `margin:1.5em auto;display:block;max-width:420px;border-radius:10px;overflow:hidden;border:1px solid var(--border);background:#f8f8f8;`
    : `margin:1.5em 0;display:block;border-radius:10px;overflow:hidden;border:1px solid var(--border);background:#f8f8f8;`;

  // 이미지 자체는 잘리지 않도록 height:auto 고정, max-height 제거
  const imgStyle = `width:100%;height:auto;display:block;`;

  const sizeAttr = img.width && img.height
    ? `width="${img.width}" height="${img.height}"`
    : "";

  const imgTag = `<img src="${img.url}" alt="${alt}" loading="${loading}" ${sizeAttr} referrerpolicy="no-referrer" style="${imgStyle}" />`;

  const inner = linkUrl
    ? `<a href="${linkUrl}" target="_blank" rel="noopener noreferrer sponsored" style="display:block;">${imgTag}</a>`
    : imgTag;

  return `
<figure style="${wrapStyle}">
  ${inner}
</figure>`;
}

// ── 상품 이미지를 h2 섹션마다 삽입 ──────────────
function injectProductImages(html: string, images: NaverImage[], productName: string, productUrl?: string): string {
  if (!images.length) return html;

  const DELIMITER = "</h2>";
  const parts = html.split(DELIMITER);

  // 첫 번째 이미지: 글 최상단 (상품 링크 연결)
  parts[0] = parts[0] + buildImageFigure(images[0], productName, "eager", productUrl);

  // 나머지 이미지: h2 섹션마다 순서대로 (상품 링크 연결)
  let imgIdx = 1;
  for (let i = 1; i < parts.length && imgIdx < images.length; i++) {
    parts[i] = parts[i] + buildImageFigure(images[imgIdx], `${productName} 이미지 ${imgIdx + 1}`, "lazy", productUrl);
    imgIdx++;
  }

  return parts.join(DELIMITER);
}

// ── 쿠팡 파트너스 고정 링크 (모든 포스팅 공통) ───
const COUPANG_GENERAL_URL = "https://link.coupang.com/a/eJzg1eIyu4";

// ── 쿠팡 공통 배너 (글 상단 삽입) ───────────────
function coupangTopBanner(): string {
  return `
<div style="margin:0 0 0.6em 0;padding:14px 20px;background:linear-gradient(135deg,#e4003a 0%,#ff4d6d 100%);
            border-radius:10px 10px 0 0;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
  <span style="color:#fff;font-weight:600;font-size:0.95rem;">🛒 쿠팡에서 다양한 상품을 만나보세요</span>
  <a href="${COUPANG_GENERAL_URL}"
     target="_blank"
     rel="noopener noreferrer sponsored"
     style="display:inline-block;padding:8px 22px;background:#fff;color:#e4003a;
            font-size:0.88rem;font-weight:700;border-radius:6px;text-decoration:none;white-space:nowrap;">
    쿠팡 바로가기 →
  </a>
</div>
<p style="margin:0 0 2em 0;padding:8px 14px;background:#fff5f7;border:1px solid #ffd0d8;border-top:none;
          border-radius:0 0 10px 10px;font-size:0.78rem;color:#888;line-height:1.5;">
  이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
</p>`;
}

// ── 쿠팡 파트너스 상품 구매 버튼 + 배너 태그 삽입 ─
function injectAffiliateButton(html: string, product: Product): string {
  // 쿠팡 파트너스 배너 태그 (상품별 제공되는 <a><img></a> 태그)
  const bannerTag = product.tag
    ? `<div style="display:flex;justify-content:center;margin-bottom:1.2em;">${product.tag}</div>`
    : "";

  const button = `
<div style="margin:2.5em 0;text-align:center;">
  ${bannerTag}
  <a href="${product.url}"
     target="_blank"
     rel="noopener noreferrer sponsored"
     style="display:inline-block;padding:16px 40px;background:#e4003a;color:#fff;
            font-size:1.1rem;font-weight:700;border-radius:8px;text-decoration:none;
            box-shadow:0 4px 14px rgba(228,0,58,0.35);letter-spacing:0.02em;">
    🛒 쿠팡에서 최저가 확인하기
  </a>
  <p style="margin-top:8px;font-size:0.78rem;color:var(--text-muted,#888);">
    또는 <a href="${COUPANG_GENERAL_URL}" target="_blank" rel="noopener noreferrer sponsored"
            style="color:#e4003a;text-decoration:underline;">쿠팡 전체 상품 둘러보기</a>
  </p>
  <p style="margin-top:6px;font-size:0.78rem;color:var(--text-muted,#888);">
    ※ 이 링크는 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
  </p>
</div>`;

  return coupangTopBanner() + html + button;
}

// ── 다음 미사용 상품 가져오기 ─────────────────────
// ── 카테고리 정규화 ───────────────────────────────
// 홈 메뉴 키(src/app/page.tsx CATEGORIES)에 없는 값으로 저장하면 카테고리 필터에서 글이 사라진다.
// (2026-10-13 컨트롤타워 점검: 주방·쇼핑정보·패션잡화·생활용품 21건이 메뉴에서 안 보였음)
const CATEGORY_ALIAS: Record<string, string> = {
  주방: "생활",
  생활용품: "생활",
  패션잡화: "패션",
  쇼핑정보: "상품리뷰",
};
function normalizeCategory(category: string): string {
  return CATEGORY_ALIAS[category] ?? category;
}

// 최근 글과 다른 카테고리 상품을 우선 고른다 — 같은 품목군(수납함 등) 연속 편중 방지
async function getNextProduct(): Promise<Product | null> {
  const unused = loadProducts().filter((p) => !p.used);
  if (unused.length === 0) return null;
  const { rows } = await pool.query(
    "SELECT category FROM posts WHERE status = 'published' ORDER BY published_at DESC LIMIT 2"
  );
  const recent = new Set(rows.map((r: { category: string }) => normalizeCategory(r.category)));
  return unused.find((p) => !recent.has(normalizeCategory(p.category))) ?? unused[0];
}

// ── 상품을 사용 완료로 표시 ───────────────────────
function markProductUsed(product: Product): void {
  const products = loadProducts();
  const target = products.find((p) => p.id === product.id);
  if (target) {
    target.used = true;
    saveProducts(products);
  }
}

// ── 최근 발행 제목 조회 (중복 방지용) ───────────
async function getRecentTitles(count: number = 7): Promise<string[]> {
  const { rows } = await pool.query(
    "SELECT title FROM posts WHERE status = 'published' ORDER BY published_at DESC LIMIT $1",
    [count]
  );
  return rows.map((r: { title: string }) => r.title);
}

// ── 다음 발행할 주제 결정 ─────────────────────────
async function getNextTopic(): Promise<Topic | null> {
  const { rows } = await pool.query(
    "SELECT slug FROM posts WHERE slug ~ '^(basic|mid|adv)-[0-9]+$'"
  );
  const existingSlugs = new Set(rows.map((r: { slug: string }) => r.slug));

  for (const topic of allTopics) {
    if (!existingSlugs.has(topic.slug)) {
      return topic;
    }
  }
  return null;
}

// ── 상품 리뷰 프롬프트 생성 ───────────────────────
function buildProductPrompt(product: Product): string {
  const siteName = process.env.NEXT_PUBLIC_SITE_NAME || "내 블로그";
  return `당신은 "${siteName}" 블로그의 구매 가이드 작가입니다.
${product.name}을(를) 살지 고민하는 사람을 위한 구매 가이드를 작성해주세요.

[가장 중요한 원칙 — 사용 후기 금지]
- 글쓴이는 이 제품을 써 보지 않았다. 직접 써 본 것처럼 쓰지 않는다.
- 금지 표현: "써봤", "써본", "먹어봤", "사용해 봤", "한 달 사용", "직접 써보니", "제가 써보니", "저희 집에서는", "솔직 후기", "실사용 후기", 사용 기간·사용 장면을 지어낸 묘사
- 대신 쓰는 관점: "이런 분께 맞아요", "고를 때 이 점을 보세요", "상세페이지 기준으로는", "구매 전에 확인할 점"
- 상세페이지·공식 정보로 확인되지 않는 스펙·구성·수명·가격은 단정하지 않는다 (가격은 "글 작성 시점 기준", 바뀔 수 있음)
- 구매자 평이나 평점을 지어내지 않는다 ("구매자들이 ~라고 해요" 같은 문장 금지)

상품명(쿠팡 원문): ${product.name}
카테고리: ${product.category}
${product.keywords ? `키워드: ${product.keywords}` : ""}
${product.referenceUrl ? `참조 영상: ${product.referenceUrl} (영상에 나온 특징·주의점만 참고한다. 글쓴이가 써 본 것처럼 옮기지 않는다)` : ""}

[출력 형식 - 반드시 이 형식으로]
첫 줄에 반드시 아래 형식으로 제목을 출력하고, 빈 줄 하나 후 HTML 본문을 시작하세요.
TITLE: <여기에 블로그 제목>

[상품명 표기 규칙]
- 본문·제목에서는 쿠팡 원문 상품명을 그대로 쓰지 말고 "브랜드 + 핵심 품목" 15자 내외로 줄여 쓴다
  (예: "대용량 수납함 접이식 패브릭 생활 수납함 스타일리쉬한 이불 옷 정리함" → "패브릭 접이식 수납함")
- [겨울 특가], [1+1] 같은 판매 태그와 과장 수식어는 쓰지 않는다

[제목 작성 규칙]
- 이모지 1~2개 포함
- 호기심 유발은 하되 효과를 단정하지 않는다 (예: "고르기 전 체크할 점", "장단점 정리", "이런 분께 맞아요")
- 사용 후기처럼 보이는 제목 금지 ("써본", "후기", "먹어봤어요", "한 달 사용")
- 금지: "끝!", "끝판왕", "달라진다", "이건 진짜야", "인생템"처럼 효과를 보장·단정하는 표현
- 30자 이내
- 좋은 예: "패브릭 수납함 고르기 전 체크할 5가지 📦", "냉동 고기만두, 사기 전에 볼 장단점 🥟"
- 나쁜 예: "옷장 정리 이걸로 끝! 인생 수납함 🔥", "Apple 2025 에어팟 프로 3 USB-C 블루투스 이어폰 상세 리뷰"

[문체 규칙 - 반드시 지킬 것]
1. 문장은 짧게, 1~2줄마다 줄바꿈 (<br> 또는 새 <p> 태그)
2. 친근한 구어체 존댓말 ("~해요", "~거든요", "~예요") — 체험을 전하는 "~더라고요", "~했어요"는 쓰지 않는다
3. 이모지를 문장 앞이나 뒤에 자연스럽게 삽입 (📦 ✅ 💡 😊 ⭐ 👍 등)
4. 첫 문장은 구매 고민에 공감하며 시작 (예: "수납함, 사이즈만 보고 샀다가 안 맞은 적 있으시죠? 📦")
5. 딱딱한 표현 금지 → 대화하듯 자연스럽게
6. 강조할 내용은 <strong>태그</strong>로 굵게
7. "여러분", "독자님" 호칭 금지

[구성 - 이 순서대로]
① 공감 오프닝 — 이 물건을 살 때 흔히 하는 고민 (2~3문장)
② 이런 분께 맞아요 / 이런 분께는 안 맞아요 (bullet 각 2~3개)
③ 상세페이지 기준 핵심 특징·스펙 3가지 (이모지 + 짧은 설명)
④ 같은 종류 제품을 고를 때 보는 기준 — 표(<table>)로 정리 (예: 크기·소재·세척·전력 등 품목에 맞게)
⑤ 아쉬운 점·주의할 점 (구조상 예상되는 한계, 반드시 1개 이상 구체적으로)
⑥ 구매 전 체크리스트 (bullet 3~5개)
⑦ FAQ 3개 (Q&A 형식)

[HTML 출력 규칙]
- 순수 HTML만 출력, 마크다운 금지
- 사용 태그: <h2> <h3> <p> <br> <ul> <ol> <li> <strong> <blockquote> <table> <thead> <tbody> <tr> <th> <td>
- <h1> 금지
- <strong>은 핵심 단어·수치에만 최소 사용 (문장 전체를 감싸거나 연속 사용 금지)
- 인라인 style 속성 절대 사용 금지
- 각 문단 사이 <br> 충분히 넣어서 여백 확보
- h2 섹션 제목에도 이모지 포함 (예: <h2>📦 이 제품, 뭐가 다를까요?</h2>)`;
}

// ── 일반 주제 프롬프트 생성 ──────────────────────
function buildPrompt(topic: Topic, recentTitles: string[] = []): string {
  const siteName = process.env.NEXT_PUBLIC_SITE_NAME || "내 블로그";
  const avoidSection = recentTitles.length > 0
    ? `[최근 발행된 글 — 다른 각도로 작성할 것]\n아래 글들과 핵심 사례·설명 방식이 겹치지 않도록 새로운 관점으로 접근해주세요:\n${recentTitles.map(t => `- ${t}`).join('\n')}\n\n`
    : '';
  return avoidSection + `당신은 "${siteName}" 블로그 작가입니다.
네이버 블로그 감성으로 아래 주제의 글을 작성해주세요.

주제: ${topic.title}
카테고리: ${topic.category}

[문체 규칙 - 반드시 지킬 것]
1. 문장은 짧게, 1~2줄마다 줄바꿈 (<br> 또는 새 <p> 태그)
2. 친근하고 솔직한 구어체 존댓말 ("~해요", "~거든요", "~더라고요", "~했어요")
3. 이모지를 문장 앞이나 뒤에 자연스럽게 삽입 (📌 ✅ 💡 😊 🔥 ⭐ 👍 등)
4. 첫 문장은 공감·후킹으로 시작 (인사말 금지)
5. 딱딱한 표현 금지 → 대화하듯 자연스럽게
6. 강조할 내용은 <strong>태그</strong>로 굵게
7. h2 섹션 제목에도 이모지 포함 (예: <h2>📌 꼭 알아야 할 핵심 3가지</h2>)
8. "여러분", "독자님" 호칭 금지
9. 글쓴이가 특정 제품을 직접 써 본 것처럼 쓰지 않는다 ("써봤", "제가 써보니", "저희 집에서는", 사용 기간 묘사 금지) — "고를 때 이 점을 보세요" 관점

[구성]
- 공감 오프닝 → 핵심 내용 3~5개 섹션 → 마무리 정리
- 숫자·비교 내용은 표로 정리
- 각 문단 사이 <br> 충분히 넣어서 여백 확보

[HTML 출력 규칙]
- 순수 HTML만 출력, 마크다운 금지
- 사용 태그: <h2> <h3> <p> <br> <ul> <ol> <li> <strong> <blockquote> <table> <thead> <tbody> <tr> <th> <td>
- <h1> 금지, 제목 출력 금지
- <strong>은 핵심 단어·수치에만 최소 사용 (문장 전체를 감싸거나 연속 사용 금지)
- 인라인 style 속성 절대 사용 금지`;
}

// ── Claude 응답에서 TITLE 추출 ────────────────────
function extractTitle(raw: string): { title: string; body: string } {
  const match = raw.match(/^TITLE:\s*(.+)/m);
  if (match) {
    const title = match[1].trim();
    const body = raw.replace(/^TITLE:\s*.+\n?/m, "").trim();
    return { title, body };
  }
  return { title: "", body: raw };
}

// ── HTML 정리 ──────────────────────────────────────
// 요약문은 본문 <p> 문단에서만 뽑는다. 쿠팡 배너·구매 버튼·제휴 고지·이미지·소제목은
// 문단 단위로 걸러내므로, 배너를 붙인 뒤의 HTML이 들어와도 광고 문구가 섞이지 않는다.
const AD_PARAGRAPH = /link\.coupang\.com|coupang\.com|rel="[^"]*sponsored|쿠팡 파트너스|수수료를 제공/;

function buildMetaDescription(html: string, fallback: string): string {
  const paragraphs = [...html.matchAll(/<p[\s>][\s\S]*?<\/p>/gi)]
    .map((m) => m[0])
    .filter((p) => !AD_PARAGRAPH.test(p))
    .map((p) => p
      .replace(/^<p[^>]*>\s*(?:[^<]{0,4})?<strong>[^<]{1,40}<\/strong>\s*<br\s*\/?>/i, "") // "① 특징<br>" 같은 소제목 라벨
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&")
      .replace(/&[a-z]+;/g, " ")
      .replace(/\s+/g, " ")
      .trim())
    .filter((t) => t.length >= 20);

  let text = "";
  for (const t of paragraphs) {
    text = text ? `${text} ${t}` : t;
    if (text.length >= 80) break;
  }
  if (!text) return fallback;
  if (text.length <= 140) return text;
  // 140자 안에서 마지막 문장 끝(. ! ? 요/다 + 공백)에서 자르고, 없으면 어절 단위로 자른다
  const head = text.slice(0, 140);
  const end = Math.max(...[...head.matchAll(/[.!?](?=\s)|[요다](?=[.!?]?\s)/g)].map((m) => m.index! + 1), 0);
  return end >= 60 ? head.slice(0, end).trim() : text.slice(0, 137).replace(/\s\S*$/, "") + "…";
}

function cleanHtml(raw: string): string {
  return raw
    .replace(/```html\s*/gi, "")
    .replace(/```\s*/g, "")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/^#{1,6}\s+(.+)$/gm, "<p>$1</p>")
    .replace(/<i\b[^>]*class="[^"]*(?:material-icons|fa|fas|far|fab)[^"]*"[^>]*>.*?<\/i>/gi, "")
    .replace(/<span\b[^>]*class="[^"]*(?:material-icons|material-symbols)[^"]*"[^>]*>.*?<\/span>/gi, "")
    .replace(/<i\b[^>]*>([a-z_]{3,30})<\/i>/gi, "")
    .trim();
}

// ── DB에 글 저장 ──────────────────────────────────
interface PostData {
  title: string;
  slug: string;
  category: string;
  keywords: string;
  meta_description: string;
}

// 검수관 게이트(2026-10-14): 워크플로가 POST_STATUS=draft로 저장하면 컨트롤타워 검수관이 검수 후 공개한다. 로컬 수동 실행은 바로 공개.
const POST_STATUS = process.env.POST_STATUS === "draft" ? "draft" : "published";

async function savePost(post: PostData, content: string, thumbnailUrl: string | null): Promise<number> {
  const { rows } = await pool.query(
    `INSERT INTO posts
      (title, content, slug, category, thumbnail_url, meta_description, keywords, status, published_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
     RETURNING id`,
    [
      post.title,
      content,
      post.slug,
      normalizeCategory(post.category),
      thumbnailUrl,
      post.meta_description,
      post.keywords,
      POST_STATUS,
    ]
  );
  return rows[0].id as number;
}

// ── 로그 파일 기록 ────────────────────────────────
function writeLog(message: string): void {
  const logPath = path.resolve(process.cwd(), "scripts/generate.log");
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${message}\n`;
  fs.appendFileSync(logPath, line, "utf-8");
  console.log(message);
}

// ── 메인 실행 ─────────────────────────────────────
async function main() {
  writeLog("=== 글 자동 생성 시작 ===");

  try {
    // ① 미사용 상품이 있으면 상품 리뷰 포스팅 우선
    const product = await getNextProduct();

    if (product) {
      writeLog(`🛒 상품 리뷰 모드: [${product.id}] ${product.name}`);

      // Claude로 상품 리뷰 생성
      writeLog("🤖 상품 글 생성 중 (Codex → 실패 시 Claude)...");
      const prompt = buildProductPrompt(product);
      const result = await anthropic.messages.create({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 4096,
        messages: [{ role: "user", content: prompt }],
      });
      const rawContent = result.content[0].type === "text" ? result.content[0].text : "";
      const { title: generatedTitle, body: rawBody } = extractTitle(rawContent);
      let content = cleanHtml(rawBody);
      writeLog(`✍️  생성 완료 (${content.length}자)`);
      if (generatedTitle) writeLog(`📝 제목: ${generatedTitle}`);

      // 네이버 이미지 검색으로 상품 이미지 가져오기
      const naverImages = await fetchNaverImages(product.name, 6);
      const thumbnailUrl = naverImages[0]?.url ?? null;

      // 이미지를 h2 섹션마다 삽입 (이미지 클릭 시 상품 링크로 이동)
      if (naverImages.length > 0) {
        content = injectProductImages(content, naverImages, product.name, product.url);
        writeLog(`🖼️  상품 이미지 ${naverImages.length}장 삽입 완료`);
      } else {
        // 폴백: Unsplash (API 키 있을 때)
        const usedIds = await getUsedImageIds();
        const fallbackImages = await fetchUnsplashImages(product.category, 5, usedIds);
        if (fallbackImages.length) {
          content = injectImagesIntoContent(content, fallbackImages);
          writeLog(`🖼️  Unsplash 폴백 이미지 ${fallbackImages.length}장 삽입`);
        }
      }

      // 요약문은 쿠팡 배너를 붙이기 전에 뽑는다 (배너 문구가 검색 요약·홈 카드에 나오던 문제)
      const metaDescription = buildMetaDescription(content, generatedTitle || product.name);

      // 쿠팡 파트너스 구매 버튼 삽입
      content = injectAffiliateButton(content, product);

      if (thumbnailUrl) writeLog(`🖼️  썸네일: ${thumbnailUrl} (${naverImages[0]?.width}x${naverImages[0]?.height})`);

      // 포스팅 데이터 구성
      const postData: PostData = {
        title: generatedTitle || `${product.name} 고르기 전 체크할 점 ✅`,
        slug: product.slug,
        category: product.category,
        keywords: product.keywords || product.name,
        // 모든 글이 같은 요약문이면 검색 결과에서 구분이 안 된다 — 본문 첫 문단에서 뽑는다
        meta_description: metaDescription,
      };

      // 이미지 없이 발행 방지: 썸네일과 본문 이미지가 모두 있어야 발행한다.
      if (!thumbnailUrl || !/<img\s/i.test(content)) {
        writeLog("❌ 이미지 없이 발행 방지 — 썸네일 또는 본문 이미지가 없어 발행을 중단합니다 (네이버/Unsplash 이미지 수집 실패). 상품은 미사용으로 남아 다음 실행 때 재시도됩니다.");
        process.exit(1);
      }

      // DB 저장
      const postId = await savePost(postData, content, thumbnailUrl);
      writeLog(`💾 DB 저장 완료 (id: ${postId}, slug: ${product.slug})`);
      writeLog(`🌐 URL: ${process.env.NEXT_PUBLIC_SITE_URL}/posts/${product.slug}`);

      // 상품 사용 완료 표시
      markProductUsed(product);
      writeLog(`✅ 상품 [${product.id}] 발행 완료 표시`);

      // 남은 상품 수 확인
      const remaining = loadProducts().filter((p) => !p.used).length;
      writeLog(`📦 남은 상품: ${remaining}개`);

    } else {
      // ② 상품 없으면 일반 주제 포스팅
      writeLog("📝 일반 주제 모드 (등록된 상품 없음)");
      // 주제까지 소진되면 발행을 멈추지 않고 자동 주제 모드로 넘어간다 (대표님 개입 없이 운영)
      const topic = (await getNextTopic()) ?? (await inferAutoTopic(anthropic, pool, writeLog));

      if (!topic) {
        writeLog("❌ 상품·주제 소진 + 자동 주제 추론 실패 — 발행 중단");
        await pool.end();
        process.exit(1);
      }
      const isAuto = topic.slug.startsWith("auto-");

      writeLog(`📝 주제 선택: [${topic.level}] ${topic.index}/130 - ${topic.title}`);

      writeLog("🤖 글 생성 중 (Codex → 실패 시 Claude)...");
      const recentTitles = await getRecentTitles(7);
      const prompt = buildPrompt(topic, recentTitles) + (isAuto ? AUTO_GUIDE_RULES : "");
      const result = await anthropic.messages.create({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 4096,
        messages: [{ role: "user", content: prompt }],
      });
      const rawContent = result.content[0].type === "text" ? result.content[0].text : "";
      const content = cleanHtml(rawContent);
      writeLog(`✍️  생성 완료 (${content.length}자)`);

      // 2026-11-30 대표님 지시: 일반 주제 글은 ChatGPT가 검색어를 정하고 사진을 직접 확인한다(scripts/images.ts, 지구촌TMI와 같은 방식).
      // 예전엔 네이버 이미지 검색 결과를 출처 표기·확인 없이 썼다(저작권 위험, KoreaSpots 2026-11-23 사례) → 일반 주제 글에서는 쓰지 않는다.
      // 맞는 사진이 부족하면 예전 카테고리 Unsplash 사진(검사 없음)으로 채워 발행이 멈추지 않게 한다.
      writeLog("🖼️  이미지 가져오는 중...");
      const usedIds = await getUsedImageIds();
      const headings = [...content.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").trim());
      const slotHeads = headings.slice(0, 2);
      const fallbackQuery = CATEGORY_QUERY[topic.category] ?? "product shopping lifestyle";
      const q = planQueries(topic.title, slotHeads, fallbackQuery);
      writeLog(`🔎 사진 검색어: 대표 "${q.thumb}" · ${q.sections.map((x) => `"${x}"`).join(", ")}`);
      let thumbnail: { url: string } | null = await pickImage(q.thumb, `글 제목: 「${topic.title}」 (대표 이미지)`, usedIds, writeLog);
      const inline: UnsplashResult[] = [];
      for (let i = 0; i < slotHeads.length; i++) {
        const img = await pickImage(q.sections[i], `글 제목: 「${topic.title}」\n이 칸의 소제목: 「${slotHeads[i]}」`, usedIds, writeLog);
        if (img) inline.push(img);
      }
      if (!thumbnail || inline.length < slotHeads.length) {
        const old = await fetchUnsplashImages(topic.category, 3, usedIds);
        if (!thumbnail) thumbnail = old.shift() ?? null;
        while (inline.length < slotHeads.length && old.length) inline.push(old.shift()!);
        writeLog("⚠️  맞는 사진이 부족해 일부 칸을 카테고리 사진(검사 없음)으로 채움");
      }
      const bodyWithImages = injectImagesIntoContent(content, inline);
      const contentWithImages = coupangTopBanner() + bodyWithImages;
      if (thumbnail) writeLog(`🖼️  썸네일: ${thumbnail.url}`);

      const postData: PostData = {
        title: topic.title,
        slug: topic.slug,
        category: topic.category,
        keywords: topic.keywords,
        meta_description: topic.meta_description || buildMetaDescription(content, topic.title),
      };

      // 이미지 없이 발행 방지: 썸네일과 본문 이미지가 모두 있어야 발행한다.
      // slug를 소비하지 않고 중단 → 다음 실행 때 재시도.
      if (!thumbnail || !/<img\s/i.test(contentWithImages)) {
        writeLog("❌ 이미지 없이 발행 방지 — 썸네일 또는 본문 이미지가 없어 발행을 중단합니다 (Unsplash 레이트리밋/키 점검 필요).");
        process.exit(1);
      }

      const postId = await savePost(postData, contentWithImages, thumbnail?.url ?? null);
      writeLog(`💾 DB 저장 완료 (id: ${postId}, slug: ${topic.slug})`);
      writeLog(`🌐 URL: ${process.env.NEXT_PUBLIC_SITE_URL}/posts/${topic.slug}`);
    }

    writeLog("=== 완료 ===\n");

  } catch (error) {
    writeLog(`❌ 오류 발생: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

main();

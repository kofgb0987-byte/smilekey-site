// middleware.js — 봇(AI·검색·미리보기) 방문을 Redis에 집계한다. (2026-09-24)
// 목적: AI 크롤러(GPTBot·ClaudeBot·PerplexityBot…)가 실제로 어떤 페이지를 읽어 가는지 보기 위한 측정.
// 모든 화면 요청을 응답을 기다리지 않고(waitUntil) Redis에 한 번 적는다(봇은 봇 집계에도). Redis가 죽어 있어도 응답에는 영향 없음(2.5초 타임아웃, 실패 무시).
// 키: smilekey:bots:<YYYYMMDD>          해시 봇→횟수        90일 보관
//     smilekey:bots:<YYYYMMDD>:paths    해시 봇|경로→횟수   45일 보관
// 조회: node infra/tmp/bot_report.mjs [일수] [smilekey|mitra]
import { NextResponse } from "next/server";

const PREFIX = "smilekey";

// 위에서부터 첫 일치가 라벨. 구체적인 것(OAI-SearchBot·GoogleOther)을 포괄적인 것(GPTBot·Googlebot)보다 앞에.
const BOTS = [
  // AI
  ["oai-search", /OAI-SearchBot/i],
  ["chatgpt-user", /ChatGPT-User/i],
  ["gptbot", /GPTBot/i],
  ["claude-user", /Claude-User|Claude-SearchBot/i],
  ["claudebot", /ClaudeBot|Claude-Web|anthropic-ai/i],
  ["perplexity-user", /Perplexity-User/i],
  ["perplexity", /PerplexityBot/i],
  ["google-other", /Google-Extended|GoogleOther/i],
  ["bytespider", /Bytespider/i],
  ["amazonbot", /Amazonbot/i],
  ["meta-fetch", /meta-externalfetcher/i], // robots.txt 를 안 따르는 메타 AI 가져오기(하루 약 700건, 2026-12-17) → 아래에서 403
  ["meta-ai", /meta-externalagent|FacebookBot/i],
  ["ccbot", /CCBot/i],
  ["mistral", /MistralAI-User/i],
  ["duckassist", /DuckAssistBot/i],
  ["cohere", /cohere-ai/i],
  ["youbot", /YouBot/i],
  // 검색
  ["googlebot", /Googlebot/i],
  ["bingbot", /bingbot/i],
  ["yeti", /Yeti/i],
  ["applebot", /Applebot/i],
  ["duckduckbot", /DuckDuckBot/i],
  ["yandex", /YandexBot/i],
  ["daum", /Daum/i],
  // 미리보기(메신저·SNS 링크 카드)
  ["fb-preview", /facebookexternalhit/i],
  ["kakao", /kakaotalk-scrap/i],
  ["twitter", /Twitterbot/i],
  ["slack", /Slackbot/i],
  ["telegram", /TelegramBot/i],
];

function classify(ua) {
  for (const [label, re] of BOTS) if (re.test(ua)) return label;
  return null;
}

// 봇 목록에 안 잡히는 방문까지 시간대별로 센다(2026-12-16). 12/15 17~19시에 함수 호출이 평소의 7배로 뛰었는데
// 봇 집계에는 안 보여 누구인지 알 수 없었음. 키(전부 KST):
//   smilekey:hits:<YYYYMMDD>      해시 "HH|분류|나라"→횟수   분류 = 봇 라벨 / browser / tool(브라우저가 아닌 프로그램)   30일
//   smilekey:hits:<YYYYMMDD>:who  해시 "HH|IP 앞 세 자리|UA 앞 60자"→횟수   사람·tool만, 3일 뒤 지움
// 조회: node infra/tmp/hits_report.mjs [YYYYMMDD]
const TOOL = /bot|crawl|spider|scrap|fetch|http|python|curl|wget|node|axios|java|go-|headless|lighthouse|monitor|preview/i;

function kstNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
  return { day: d.slice(0, 10).replace(/-/g, ""), hour: d.slice(11, 13) };
}

export function middleware(req, event) {
  const ua = req.headers.get("user-agent") || "";
  let bot = classify(ua);
  // 메타 AI 수집은 이름을 숨기고 브라우저인 척 온다(57.141.x.x, 12/19 확인: 이름으로 막은 것이 안 걸림) → 주소 대역으로 가린다. 링크 미리보기는 제외.
  const ip0 = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (ip0.startsWith("57.141.") && bot !== "fb-preview") bot = "meta-fetch";

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    const { day, hour } = kstNow();
    const path = req.nextUrl.pathname.slice(0, 120);
    const country = req.headers.get("x-vercel-ip-country") || "??";
    const kind = bot || (!ua || TOOL.test(ua) ? "tool" : "browser");
    const kh = `${PREFIX}:hits:${day}`;
    const cmds = [
      ["HINCRBY", kh, `${hour}|${kind}|${country}`, "1"],
      ["EXPIRE", kh, "2592000"],
    ];
    if (bot) {
      const k = `${PREFIX}:bots:${day}`;
      const kp = `${k}:paths`;
      cmds.push(["HINCRBY", k, bot, "1"], ["EXPIRE", k, "7776000"], ["HINCRBY", kp, `${bot}|${path}`, "1"], ["EXPIRE", kp, "3888000"]);
    } else {
      const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
      const net = ip.includes(":") ? ip.split(":").slice(0, 3).join(":") : ip.split(".").slice(0, 3).join(".");
      const kw = `${kh}:who`;
      cmds.push(["HINCRBY", kw, `${hour}|${net}|${ua.slice(0, 60)}`, "1"], ["EXPIRE", kw, "259200"]);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    event.waitUntil(
      fetch(`${url.replace(/\/$/, "")}/pipeline`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(cmds),
        signal: ctrl.signal,
      })
        .catch(() => {})
        .finally(() => clearTimeout(timer)),
    );
  }
  // robots.txt 로 막아도 계속 오는 메타 AI 수집은 화면을 만들지 않고 돌려보낸다(집계는 위에서 이미 함). 링크 미리보기(facebookexternalhit)는 그대로 둔다.
  if (bot === "meta-fetch" || bot === "meta-ai") return new NextResponse("Forbidden", { status: 403, headers: { "x-bot": bot } });
  const res = NextResponse.next();
  if (bot) res.headers.set("x-bot", bot); // curl 검증용
  return res;
}

// 정적 자산·API는 제외. llms.txt·sitemap.xml·robots.txt는 AI 봇이 읽는 대상이라 포함(txt/xml은 제외하지 않음).
export const config = {
  matcher: ["/((?!_next/|api/|favicon\\.ico|.*\\.(?:png|jpe?g|gif|svg|ico|webp|avif|css|js|map|woff2?|ttf|otf)$).*)"],
};

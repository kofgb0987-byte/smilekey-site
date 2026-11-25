#!/usr/bin/env node
// scripts/daegu-ig.mjs — 대구 소식 글 한 편을 인스타그램 카드 묶음으로 만들어 올린다 (집 서버에서 실행)
//
//   node scripts/daegu-ig.mjs                 # 가장 최근 글
//   node scripts/daegu-ig.mjs --id <글 id>
//   node scripts/daegu-ig.mjs --dry           # 카드·글귀만 만들고 올리지 않음
//   node scripts/daegu-ig.mjs --force         # 이미 올린 글도 다시
//   node scripts/daegu-ig.mjs --ready         # 계정 연결 여부만 확인(종료 코드 0=연결됨)
//
// 흐름: 로컬 저장소에서 글 읽기 → claude -p 로 카드 글귀 압축(글에 있는 사실만)
//       → 크롬으로 1080x1350 카드 그리기 → 페이지에 미공개 사진으로 올려 주소 확보 → 인스타 묶음 게시
// 계정: infra/daegu-social.env 의 DAEGU_PAGE_ID / DAEGU_PAGE_TOKEN / DAEGU_IG_USER_ID
//       (없으면 카드만 만들고 끝낸다)
// 결과: infra/daegu-ig/<날짜>-<id 앞 8자>/ c01..cNN.png, cards.json, caption.txt, posted.json
// 사진은 공공기관이 낸 것(대구시·한국관광공사)만 표지에 쓴다. 언론사 사진은 쓰지 않고 글자 표지로 간다.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const INFRA = path.resolve(ROOT, "..", "infra");
const OUT_ROOT = path.join(INFRA, "daegu-ig");
const SOCIAL_ENV = path.join(INFRA, "daegu-social.env");
const SRH_ENV = path.join(INFRA, "wsl", "smilekey", "srh.env");
const SRH_URL = process.env.SMILEKEY_SRH_URL || "http://localhost:8078";
const FONT = path.resolve(ROOT, "..", "kr-migrant-portal", "scripts", "fonts", "NotoSansKR.ttf");
const G = "https://graph.facebook.com/v21.0";
const SITE = "smilekey.me/daegu";
const CW = 1080, CH = 1350;

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d; };
const DRY = flag("dry"), FORCE = flag("force");
const MODEL = String(opt("model", "opus"));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), "[ig]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readEnv(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs.readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)
      .filter((l) => l && !l.startsWith("#") && l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()])
  );
}
const social = readEnv(SOCIAL_ENV);
const PAGE = social.DAEGU_PAGE_ID, TOKEN = social.DAEGU_PAGE_TOKEN, IG = social.DAEGU_IG_USER_ID;
const CONNECTED = !!(PAGE && TOKEN && IG);
const HANDLE = social.DAEGU_IG_HANDLE || "";

if (flag("ready")) process.exit(CONNECTED ? 0 : 3);

// ---------- 글 읽기 (집 서버의 로컬 저장소) ----------
async function redis(cmd) {
  const token = process.env.SRH_TOKEN || readEnv(SRH_ENV).SRH_TOKEN;
  if (!token) throw new Error("SRH_TOKEN 없음");
  const r = await fetch(SRH_URL, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd), signal: AbortSignal.timeout(10000) });
  const d = await r.json();
  if (d.error) throw new Error(`저장소: ${d.error}`);
  return d.result;
}
async function loadPost(id) {
  if (!id) id = (await redis(["LRANGE", "smilekey:daegu:list:v1", "0", "0"]))?.[0];
  if (!id) throw new Error("글이 없음");
  const flat = await redis(["HGETALL", `smilekey:daegu:${id}`]);
  if (!flat?.length) throw new Error(`글 없음: ${id}`);
  const post = {};
  for (let i = 0; i < flat.length; i += 2) post[flat[i]] = flat[i + 1];
  for (const k of ["sections", "tags", "sources", "images"]) { try { post[k] = JSON.parse(post[k]); } catch { post[k] = []; } }
  post.id = id;
  return post;
}

// ---------- 카드 글귀 ----------
function runClaude(prompt) {
  const cmd = process.platform === "win32" ? "claude.cmd" : "claude";
  const args = ["-p", "--model", MODEL, "--output-format", "text", "--tools", '""', "--no-session-persistence"];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, shell: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("claude 타임아웃")); }, 240000);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); code !== 0 && !out.trim() ? reject(new Error(`claude ${code}: ${err.slice(0, 300)}`)) : resolve(out); });
    child.stdin.end(prompt, "utf8");
  });
}

function buildPrompt(post) {
  return `아래 "대구 소식" 글을 인스타그램 카드 묶음(이미지 여러 장)용 글귀로 줄여라.
지역 소식 인기 계정처럼 표지는 한눈에 읽히는 굵은 제목으로, 안쪽 장은 짧고 또렷하게 쓴다.

규칙:
- 글에 적힌 사실만 쓴다. 날짜·시간·장소·금액·숫자는 글에 있는 그대로. 글에 없는 내용, 추측, 과장 금지.
- 글이 "예정"이라고 한 일을 끝난 일처럼, 끝난 일을 진행 중인 것처럼 바꾸지 않는다.
- 사건·사고·재난·사망·범죄 글이면 "serious": true 로 하고, lead 는 빈 문자열, 이모지·감탄·흥미 유발 표현 없이 차분하게 쓴다.
- lead: 표지 제목 위에 얹는 한 줄. 16자 이내. 누구에게 해당하는 소식인지나 왜 볼 만한지를 말하듯 짧게(예: "수험생이라면 주목", "이번 주말 어디 갈지 고민이라면"). 거짓 긴급함("속보", "충격", "난리")은 쓰지 않는다.
- cover: 표지 제목. 2~3줄, 줄바꿈은 \\n 으로, 한 줄은 띄어쓰기 포함 9자 이내. 핵심 사실 하나를 신문 제목처럼.
- highlight: cover 안에 그대로 들어 있는 낱말이나 구절 하나(색으로 강조할 부분, 행사 이름·숫자·핵심 낱말).
- sub: 표지 아래 한 줄. 28자 이내(언제·어디서 같은 핵심).
- points: 3~4개. 각 {"kicker": 10자 이내 꼬리표(예: "언제", "어디서", "얼마", "달라지는 점"), "text": 본문}.
  - 한 장에는 읽는 사람이 얻어 가는 정보 하나만 담는다(언제·어디서·무슨 일·얼마·어떻게 하면 되는지·무엇이 달라지는지). 서로 다른 이야기 두 개를 한 장에 넣지 않는다.
  - "아직 알려지지 않았다", "확인되지 않았다"처럼 모른다는 말만으로 한 장을 만들지 않는다. 보도마다 엇갈리는 숫자는 한 장의 주제로 삼지 않는다. 쓸 만한 정보가 3개뿐이면 3장만 만든다.
  - text 는 2~4줄. 줄바꿈은 \\n 으로 직접 넣는다. 한 줄은 띄어쓰기 포함 12자 이내, 뜻이 이어지는 말 덩어리 단위로 끊는다(낱말 중간, 꾸미는 말과 꾸밈 받는 말 사이, 숫자와 단위 사이에서 끊지 않는다). 문장이 둘이면 문장이 끝나는 곳에서 줄을 바꾼다. 전체 50자 이내.
  - 강조: text 에서 그 장의 핵심 정보(날짜·시간·장소·숫자·금액·이름) 한 곳만 [[ ]] 로 감싼다. "아직", "꼭", "바로" 같은 부사나 서술어는 강조하지 않는다. 강조할 핵심 정보가 없으면 감싸지 않는다. [[ ]] 안에서는 줄을 바꾸지 않는다.
- caption: 인스타 본문. 2~4줄, 줄마다 한 문장. 첫 줄은 표지와 같은 핵심. 해시태그·주소(URL) 넣지 않는다.
- hashtags: 6~8개, "#" 없이 낱말만. 대구 관련 + 글 주제. 띄어쓰기 없는 낱말.

JSON 하나만 출력: {"serious":false,"lead":"","cover":"","highlight":"","sub":"","points":[{"kicker":"","text":""}],"caption":"","hashtags":[""]}

[글]
제목: ${post.title}
소개: ${post.hook || ""}
발행일: ${post.date || ""}
${(post.sections || []).map((s) => `## ${s.heading}\n${s.body}`).join("\n\n")}`;
}

const clip = (s, n) => { s = String(s || "").replace(/[ \t]+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const oneLine = (s) => String(s || "").replace(/\s+/g, " ").trim();

function normalizeCards(obj, post) {
  const points = (Array.isArray(obj?.points) ? obj.points : [])
    .map((p) => ({ kicker: clip(oneLine(p?.kicker), 14), text: clip(String(p?.text || "").replace(/\\n/g, "\n").split("\n").map(oneLine).filter(Boolean).slice(0, 5).join("\n"), 90) }))
    .filter((p) => p.text).slice(0, 4);
  if (!obj?.cover || points.length < 2) return null;
  const tags = (Array.isArray(obj.hashtags) ? obj.hashtags : [])
    .map((t) => String(t).replace(/[#\s]/g, "")).filter((t) => /^[\p{L}\p{N}_]+$/u.test(t));
  const serious = !!obj.serious;
  const cover = clip(String(obj.cover).replace(/\\n/g, "\n").split("\n").map(oneLine).filter(Boolean).slice(0, 3).join("\n"), 40);
  const highlight = oneLine(obj.highlight);
  return {
    serious,
    lead: serious ? "" : clip(oneLine(obj.lead), 20),
    cover,
    highlight: highlight && cover.includes(highlight) ? highlight : "",
    sub: clip(oneLine(obj.sub || post.hook), 36),
    points,
    caption: String(obj.caption || post.hook || "").replace(/https?:\/\/\S+/g, "").replace(/#\S+/g, "").trim(),
    hashtags: [...new Set(["대구", "대구소식", ...tags])].slice(0, 9),
  };
}

// 모델 호출이 안 되면 글 자체에서 그대로 떼어 쓴다(새 사실이 끼어들 일이 없다)
function fallbackCards(post) {
  const first = (t) => clip(String(t || "").split(/(?<=[.!?다요])\s/)[0], 80);
  return normalizeCards({
    cover: post.title, sub: post.hook,
    points: (post.sections || []).slice(0, 4).map((s) => ({ kicker: s.heading, text: first(s.body) })),
    caption: post.hook, hashtags: post.tags,
  }, post);
}

function buildCaption(cards, post) {
  return [
    cards.caption,
    "",
    `자세한 내용과 출처는 ${SITE} 에서 볼 수 있습니다. (프로필 링크)`,
    "여러 보도와 공식 발표를 바탕으로 AI가 정리한 글입니다.",
    "",
    cards.hashtags.map((t) => `#${t}`).join(" "),
  ].join("\n").slice(0, 2100);
}

// ---------- 카드 그리기 ----------
// 모양은 지역 소식 인기 계정들을 따른다: 표지는 사진 + 어두운 바탕 위 굵은 흰 제목(핵심 낱말은 노랑),
// 왼쪽 위 작은 이름표. 안쪽 장은 흰 바탕에 꼬리표와 굵은 본문.
const ACCENTS = ["#FF5A1F", "#2F6BFF", "#12A150", "#E0336F", "#7B4DFF"];
const YELLOW = "#FFE600";
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const mark = (s) => esc(s).replace(/\[\[(.+?)\]\]/g, "<b>$1</b>").replace(/\[\[|\]\]/g, "");

// 사진은 공공기관이 낸 것만 쓴다(대구시 보도사진, 한국관광공사). 언론사 사진은 쓰지 않는다.
const OFFICIAL = [[/(^|\.)daegu\.go\.kr$/, "대구시"], [/(^|\.)visitkorea\.or\.kr$/, "한국관광공사"]];
async function officialPhoto(post) {
  for (const u of Array.isArray(post.images) ? post.images : []) {
    try {
      const q = new URL(u, "https://smilekey.me");
      if (q.searchParams.get("sig")) continue;
      const host = new URL(q.searchParams.get("url")).hostname;
      const hit = OFFICIAL.find(([re]) => re.test(host));
      if (!hit) continue;
      const r = await fetch(q, { signal: AbortSignal.timeout(15000) });
      const type = r.headers.get("content-type") || "";
      if (!r.ok || !type.startsWith("image/")) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 20000) continue;
      return { data: `data:${type};base64,${buf.toString("base64")}`, credit: hit[1] };
    } catch {}
  }
  return null;
}

function cardHtml(kind, i, total, look, d) {
  const { accent, photo, serious } = look;
  const fontFace = fs.existsSync(FONT) ? `@font-face{font-family:"K";src:url("${pathToFileURL(FONT).href}");font-weight:100 900;}` : "";
  const hl = serious ? "#FFFFFF" : YELLOW;
  let coverTitle = esc(d.cover || "");
  if (d.highlight) coverTitle = coverTitle.replace(esc(d.highlight), `<em>${esc(d.highlight)}</em>`);
  coverTitle = coverTitle.replace(/\n/g, "<br>");
  const badge = `<div class="badge"><i></i>대구 소식</div>`;
  let body;
  if (kind === "cover") {
    body = `<div class="cover ${photo ? "has-photo" : "no-photo"}">
      ${photo ? `<div class="blur" style="background-image:url('${photo.data}')"></div><div class="shot"><img src="${photo.data}"></div><div class="credit">사진 ${esc(photo.credit)}</div>` : `<div class="glow"></div>`}
      <div class="shade"></div>
      ${badge}<div class="date">${esc(d.date)}</div>
      <div class="head"><div class="fit">
        ${d.lead ? `<div class="lead">${esc(d.lead)}</div>` : ""}
        <h1>${coverTitle}</h1>
        <p class="sub">${esc(d.sub)}</p>
      </div></div>
      <div class="swipe">넘겨서 보기 ›</div>
    </div>`;
  } else if (kind === "point") {
    body = `<div class="inner">
      <div class="top"><span class="mini">${esc(look.title)}</span><span class="pg">${i} / ${total - 2}</span></div>
      <div class="fit grow"><div class="kicker">${esc(d.kicker)}</div><p class="text">${mark(d.text)}</p></div>
      <div class="foot"><span><i></i>대구 소식</span><span>${esc(HANDLE ? "@" + HANDLE : "")}</span></div>
    </div>`;
  } else {
    body = `<div class="inner end">
      <div class="fit grow center"><p class="cta1">자세한 내용과 출처는</p><p class="cta2">프로필 링크</p>
      <p class="cta3">${SITE}</p><p class="cta4">대구 소식을 매일 정리해 올립니다<br>저장해 두면 다시 보기 편해요</p></div>
      <div class="foot"><span><i></i>대구 소식</span><span>${esc(HANDLE ? "@" + HANDLE : "")}</span></div>
    </div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><style>
${fontFace}
*{box-sizing:border-box;margin:0;padding:0}
body{width:${CW}px;height:${CH}px;font-family:"K","Malgun Gothic",sans-serif;word-break:keep-all;overflow:hidden;background:#fff;color:#111}
i{font-style:normal}
.cover{position:relative;width:100%;height:100%;background:#0E0F12;color:#fff;overflow:hidden}
.blur{position:absolute;inset:-60px;background-size:cover;background-position:center;filter:blur(38px) brightness(.55) saturate(1.2)}
.shot{position:absolute;left:0;top:124px;width:100%;height:608px;overflow:hidden}
.shot img{width:100%;height:100%;object-fit:cover}
.glow{position:absolute;inset:0;background:radial-gradient(900px 700px at 85% 8%,${serious ? "#4A5160" : accent} 0%,transparent 62%),radial-gradient(700px 600px at 0% 100%,${serious ? "#2B2F36" : accent + "66"} 0%,transparent 60%),#0E0F12}
.shade{position:absolute;left:0;right:0;bottom:0;height:${photo ? 640 : 900}px;background:linear-gradient(180deg,transparent 0%,rgba(8,9,11,.82) 42%,rgba(8,9,11,.96) 100%)}
.badge{position:absolute;left:56px;top:52px;display:flex;align-items:center;gap:14px;font-size:38px;font-weight:900;letter-spacing:-.5px;text-shadow:0 2px 10px rgba(0,0,0,.5)}
.badge i{width:20px;height:20px;border-radius:50%;background:${serious ? "#fff" : accent};box-shadow:0 0 0 6px rgba(255,255,255,.18)}
.date{position:absolute;right:56px;top:58px;font-size:30px;font-weight:700;opacity:.85;text-shadow:0 2px 10px rgba(0,0,0,.5)}
.credit{position:absolute;right:24px;top:690px;font-size:22px;font-weight:600;color:#fff;opacity:.8;text-shadow:0 1px 6px #000}
.head{position:absolute;left:56px;right:56px;bottom:112px;height:${photo ? 490 : 860}px;display:flex;flex-direction:column;justify-content:flex-end}

.lead{display:inline-block;background:${serious ? "rgba(255,255,255,.16)" : accent};color:#fff;font-size:40px;font-weight:800;padding:10px 22px;border-radius:12px;margin-bottom:26px}
h1{font-size:${photo ? 94 : 114}px;line-height:1.17;font-weight:900;letter-spacing:-3px;text-shadow:0 4px 18px rgba(0,0,0,.55)}
h1 em{font-style:normal;color:${hl}}
.sub{margin-top:26px;font-size:42px;line-height:1.4;font-weight:600;opacity:.92}
.swipe{position:absolute;right:56px;bottom:50px;font-size:32px;font-weight:800;color:${hl}}
.inner{width:100%;height:100%;padding:70px 72px 60px;display:flex;flex-direction:column;border-top:18px solid ${serious ? "#2B2F36" : accent}}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:30px;font-size:30px;font-weight:700;color:#8A8F98;padding-bottom:26px;border-bottom:2px solid #ECEEF1}
.mini{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pg{flex:none;color:${serious ? "#2B2F36" : accent};font-weight:900}
.grow{flex:1;display:flex;flex-direction:column;justify-content:center;min-height:0}
.center{align-items:center;text-align:center}
.kicker{align-self:flex-start;background:#111;color:#fff;font-size:44px;font-weight:900;padding:12px 26px;border-radius:14px;margin-bottom:46px}
.text{font-size:76px;line-height:1.38;font-weight:800;letter-spacing:-2px;white-space:pre-line;text-wrap:balance}
.text b{font-weight:900;white-space:nowrap;background:linear-gradient(transparent 60%,${serious ? "#D9DDE3" : YELLOW} 58%)}
.cta1{font-size:52px;font-weight:700;color:#555}
.cta2{margin:22px 0 30px;font-size:128px;font-weight:900;letter-spacing:-4px;background:linear-gradient(transparent 60%,${serious ? "#D9DDE3" : YELLOW} 60%)}
.cta3{font-size:54px;font-weight:900;color:${serious ? "#2B2F36" : accent}}
.cta4{margin-top:70px;font-size:36px;line-height:1.5;font-weight:600;color:#8A8F98}
.foot{display:flex;justify-content:space-between;align-items:center;font-size:30px;font-weight:800;color:#111}
.foot span:first-child{display:flex;align-items:center;gap:12px}
.foot i{width:16px;height:16px;border-radius:50%;background:${serious ? "#2B2F36" : accent}}
.foot span:last-child{color:#8A8F98;font-weight:600}
</style></head><body>${body}</body></html>`;
}

async function render(cards, post, dir) {
  const { chromium } = await import("playwright-core");
  const photo = cards.serious ? null : await officialPhoto(post);
  const look = {
    accent: ACCENTS[parseInt(post.id.slice(0, 6), 16) % ACCENTS.length],
    photo, serious: cards.serious, title: cards.cover.replace(/\n/g, " "),
  };
  const pages = [
    ["cover", { ...cards, date: String(post.date || "").slice(5).replace("-", ".") }],
    ...cards.points.map((p) => ["point", p]),
    ["cta", {}],
  ];
  for (const f of fs.readdirSync(dir)) if (/^c\d\d\.png$/.test(f)) fs.unlinkSync(path.join(dir, f));
  const browser = await chromium.launch({ channel: "chrome" });
  const files = [];
  try {
    const page = await browser.newPage({ viewport: { width: CW, height: CH }, deviceScaleFactor: 1 });
    for (let i = 0; i < pages.length; i++) {
      await page.setContent(cardHtml(pages[i][0], i, pages.length, look, pages[i][1]), { waitUntil: "load" });
      await page.evaluate(async () => {
        await document.fonts.ready;
        // 글이 길어 칸을 넘치면 넘치지 않을 때까지 줄인다
        const box = document.querySelector(".fit");
        const room = box.parentElement.classList.contains("head") ? box.parentElement : box;
        for (let z = 1; z > 0.5 && box.getBoundingClientRect().height > room.clientHeight + 1; z -= 0.04) box.style.zoom = String(z);
      });
      const f = path.join(dir, `c${String(i + 1).padStart(2, "0")}.png`);
      await page.screenshot({ path: f });
      files.push(f);
    }
  } finally { await browser.close(); }
  log(`사진: ${photo ? photo.credit : "없음"}`);
  return files;
}

// ---------- 게시 ----------
async function gapi(method, p, params = {}, form = null, retry = true) {
  const u = new URL(`${G}/${p}`);
  for (let attempt = 0; ; attempt++) {
    let body;
    if (form) { body = new FormData(); for (const [k, v] of form) body.append(k, v); body.append("access_token", TOKEN); }
    else body = new URLSearchParams({ ...params, access_token: TOKEN });
    const r = method === "GET" ? await fetch(`${u}?${body}`) : await fetch(u, { method, body });
    const d = await r.json();
    if (!d.error) return d;
    // 호출 한도 오류는 잠깐 뒤 풀린다
    if (retry && [4, 17, 32, 613].includes(d.error.code) && attempt < 3) { await sleep(60000 * 2 ** attempt); continue; }
    throw new Error(`${d.error.code} ${d.error.message}`);
  }
}

async function publish(files, caption) {
  // 인스타는 공개 주소의 이미지만 받는다 → 페이지에 미공개 사진으로 올려 주소를 얻는다(페이지에는 안 보임)
  const urls = [];
  for (const f of files) {
    const r = await gapi("POST", `${PAGE}/photos`, {}, [["source", new Blob([fs.readFileSync(f)], { type: "image/png" }), path.basename(f)], ["published", "false"]]);
    const info = await gapi("GET", `${r.id}`, { fields: "images" });
    const url = (info.images || []).sort((a, b) => b.width - a.width)[0]?.source;
    if (!url) throw new Error("이미지 주소를 못 받음");
    urls.push(url);
  }
  const children = [];
  for (const url of urls) children.push((await gapi("POST", `${IG}/media`, { image_url: url, is_carousel_item: "true" })).id);
  const waitDone = async (ids) => {
    for (let i = 0; i < 30; i++) {
      const st = await Promise.all(ids.map((id) => gapi("GET", id, { fields: "status_code,status" })));
      if (st.every((s) => s.status_code === "FINISHED")) return;
      if (st.some((s) => s.status_code === "ERROR")) throw new Error("이미지 처리 오류 " + st.map((s) => s.status).join(" / "));
      await sleep(4000);
    }
    throw new Error("이미지 처리 대기 시간 초과");
  };
  await waitDone(children);
  const car = await gapi("POST", `${IG}/media`, { media_type: "CAROUSEL", children: children.join(","), caption });
  await waitDone([car.id]);
  // 게시 호출은 다시 시도하지 않는다: 오류를 돌려주고도 실제로는 올라간 적이 있어 두 번 올라간다.
  // 오류면 방금 올라온 묶음 글이 있는지 보고 성공 여부를 가린다.
  const t0 = Date.now() - 10 * 60000;
  try {
    const pub = await gapi("POST", `${IG}/media_publish`, { creation_id: car.id }, null, false);
    const m = await gapi("GET", pub.id, { fields: "permalink" }).catch(() => ({}));
    return m.permalink || pub.id;
  } catch (e) {
    await sleep(15000);
    const recent = await gapi("GET", `${IG}/media`, { fields: "timestamp,media_type,permalink", limit: "3" });
    const hit = (recent.data || []).find((x) => x.media_type === "CAROUSEL_ALBUM" && Date.parse(x.timestamp) >= t0);
    if (!hit) throw e;
    return hit.permalink || hit.id;
  }
}

// ---------- 본체 ----------
async function main() {
  const post = await loadPost(opt("id", ""));
  const dir = path.join(OUT_ROOT, `${post.date || "nodate"}-${post.id.slice(0, 8)}`);
  const postedFile = path.join(dir, "posted.json");
  if (!FORCE && fs.existsSync(postedFile)) { log(`이미 올린 글: ${post.title}`); return { ok: true, skipped: "이미 올림" }; }
  fs.mkdirSync(dir, { recursive: true });
  log(`글: ${post.title} (${post.id.slice(0, 8)})`);

  let cards = null;
  const cache = path.join(dir, "cards.json");
  if (!FORCE && fs.existsSync(cache)) cards = JSON.parse(fs.readFileSync(cache, "utf8"));
  if (!cards) {
    try {
      const raw = await runClaude(buildPrompt(post));
      const m = raw.match(/\{[\s\S]*\}/);
      cards = normalizeCards(m ? JSON.parse(m[0]) : null, post);
      if (!cards) log("글귀 형식이 맞지 않아 글에서 그대로 뗀다");
    } catch (e) { log(`글귀 만들기 실패(${e.message}) — 글에서 그대로 뗀다`); }
    cards = cards || fallbackCards(post);
    if (!cards) throw new Error("카드로 만들 내용이 부족함");
    fs.writeFileSync(cache, JSON.stringify(cards, null, 1));
  }
  const caption = buildCaption(cards, post);
  fs.writeFileSync(path.join(dir, "caption.txt"), caption);

  const files = await render(cards, post, dir);
  log(`카드 ${files.length}장 → ${dir}`);

  if (DRY) return { ok: true, dry: true, dir };
  if (!CONNECTED) { log(`계정 미연결(${SOCIAL_ENV} 없음) — 카드만 만듦`); return { ok: true, skipped: "계정 미연결", dir }; }

  const link = await publish(files, caption);
  fs.writeFileSync(postedFile, JSON.stringify({ at: new Date().toISOString(), id: post.id, title: post.title, ig: link }, null, 1));
  log(`게시 완료: ${link}`);
  return { ok: true, ig: link, dir };
}

main()
  .then((r) => { console.log("IG_RESULT " + JSON.stringify(r)); process.exit(0); })
  .catch((e) => { console.error("IG_FATAL " + (e?.stack || e)); process.exit(1); });

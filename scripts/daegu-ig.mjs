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
// 사진은 쓰지 않는다(언론사 사진은 남의 것). 글자 카드만.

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
  for (const k of ["sections", "tags", "sources"]) { try { post[k] = JSON.parse(post[k]); } catch { post[k] = []; } }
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

규칙:
- 글에 적힌 사실만 쓴다. 날짜·시간·장소·금액·숫자는 글에 있는 그대로. 글에 없는 내용, 추측, 과장 금지.
- 글이 "예정"이라고 한 일을 끝난 일처럼, 끝난 일을 진행 중인 것처럼 바꾸지 않는다.
- 사건·사고·재난·사망·범죄 글이면 "serious": true 로 하고, 이모지·감탄·흥미 유발 표현 없이 차분하게 쓴다.
- 광고 말투, 낚시 제목, "꼭 가보세요" 같은 권유 금지. 정보 전달 말투.
- cover: 표지 제목. 22자 이내, 핵심 사실 하나.
- sub: 표지 아래 한 줄. 30자 이내(언제·어디서 같은 핵심).
- points: 3~4개. 각 {"kicker": 12자 이내의 꼬리표(예: "기간", "장소", "입장료", "달라지는 점"), "text": 60자 이내 한두 문장}.
- caption: 인스타 본문. 2~4줄, 줄마다 한 문장. 해시태그·주소(URL) 넣지 않는다.
- hashtags: 6~8개, "#" 없이 낱말만. 대구 관련 + 글 주제. 띄어쓰기 없는 낱말.

JSON 하나만 출력: {"serious":false,"cover":"","sub":"","points":[{"kicker":"","text":""}],"caption":"","hashtags":[""]}

[글]
제목: ${post.title}
소개: ${post.hook || ""}
발행일: ${post.date || ""}
${(post.sections || []).map((s) => `## ${s.heading}\n${s.body}`).join("\n\n")}`;
}

const clip = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

function normalizeCards(obj, post) {
  const points = (Array.isArray(obj?.points) ? obj.points : [])
    .map((p) => ({ kicker: clip(p?.kicker, 16), text: clip(p?.text, 80) }))
    .filter((p) => p.text).slice(0, 4);
  if (!obj?.cover || points.length < 2) return null;
  const tags = (Array.isArray(obj.hashtags) ? obj.hashtags : [])
    .map((t) => String(t).replace(/[#\s]/g, "")).filter((t) => /^[\p{L}\p{N}_]+$/u.test(t));
  return {
    serious: !!obj.serious,
    cover: clip(obj.cover, 30),
    sub: clip(obj.sub || post.hook, 40),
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
const PALETTES = [
  { bg: "#FFF6E9", ink: "#1E1B16", accent: "#E8590C", soft: "#FFE3C2" },
  { bg: "#EEF6FF", ink: "#14202E", accent: "#1C6DD0", soft: "#D3E6FF" },
  { bg: "#EFFAF1", ink: "#14251A", accent: "#1F8A4C", soft: "#CFEFD8" },
  { bg: "#FFF0F3", ink: "#2A1519", accent: "#D6336C", soft: "#FFD6E0" },
];
const SERIOUS = { bg: "#F1F2F4", ink: "#1B1D21", accent: "#3B4350", soft: "#DDE0E5" };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function cardHtml(kind, i, total, pal, d) {
  const fontFace = fs.existsSync(FONT) ? `@font-face{font-family:"K";src:url("${pathToFileURL(FONT).href}");font-weight:100 900;}` : "";
  const body =
    kind === "cover"
      ? `<div class="tag">대구 소식 · ${esc(d.date)}</div>
         <div class="fit grow"><h1>${esc(d.cover)}</h1><p class="sub">${esc(d.sub)}</p></div>
         <div class="hint">옆으로 넘겨 보기 →</div>`
      : kind === "point"
      ? `<div class="num">${String(i).padStart(2, "0")}</div>
         <div class="fit grow"><div class="kicker">${esc(d.kicker)}</div><p class="text">${esc(d.text)}</p></div>`
      : `<div class="fit grow center"><p class="cta1">자세한 내용과 출처</p><p class="cta2">${SITE}</p>
         <p class="cta3">프로필 링크에서 바로 볼 수 있습니다</p></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
${fontFace}
*{box-sizing:border-box;margin:0;padding:0}
body{width:${CW}px;height:${CH}px;background:${pal.bg};color:${pal.ink};font-family:"K","Malgun Gothic",sans-serif;word-break:keep-all;overflow:hidden}
.wrap{width:100%;height:100%;padding:96px 88px 84px;display:flex;flex-direction:column;position:relative}
.wrap:before{content:"";position:absolute;left:0;top:0;width:100%;height:22px;background:${pal.accent}}
.tag{display:inline-block;align-self:flex-start;background:${pal.accent};color:#fff;font-weight:800;font-size:38px;padding:14px 28px;border-radius:999px}
.grow{flex:1;display:flex;flex-direction:column;justify-content:center;min-height:0}
.center{align-items:center;text-align:center}
h1{font-size:104px;line-height:1.22;font-weight:900;letter-spacing:-2px}
.sub{margin-top:44px;font-size:50px;line-height:1.45;font-weight:500;opacity:.82}
.hint{font-size:36px;font-weight:700;color:${pal.accent}}
.num{font-size:120px;font-weight:900;color:${pal.accent};line-height:1}
.kicker{display:inline-block;align-self:flex-start;background:${pal.soft};font-size:46px;font-weight:800;padding:14px 26px;border-radius:18px;margin-bottom:44px}
.text{font-size:68px;line-height:1.42;font-weight:700;letter-spacing:-1px}
.cta1{font-size:54px;font-weight:700;opacity:.8}
.cta2{margin:36px 0;font-size:92px;font-weight:900;color:${pal.accent};letter-spacing:-1px}
.cta3{font-size:44px;font-weight:500;opacity:.8}
.foot{display:flex;justify-content:space-between;font-size:30px;font-weight:600;opacity:.55;margin-top:28px}
</style></head><body><div class="wrap">${body}
<div class="foot"><span>${esc(HANDLE ? "@" + HANDLE : "대구 소식")}</span><span>${i + 1} / ${total}</span></div>
</div></body></html>`;
}

async function render(cards, post, dir) {
  const { chromium } = await import("playwright-core");
  const pal = cards.serious ? SERIOUS : PALETTES[parseInt(post.id.slice(0, 6), 16) % PALETTES.length];
  const pages = [
    ["cover", { cover: cards.cover, sub: cards.sub, date: String(post.date || "").replace(/-/g, ".") }],
    ...cards.points.map((p) => ["point", p]),
    ["cta", {}],
  ];
  const browser = await chromium.launch({ channel: "chrome" });
  const files = [];
  try {
    const page = await browser.newPage({ viewport: { width: CW, height: CH }, deviceScaleFactor: 1 });
    for (let i = 0; i < pages.length; i++) {
      await page.setContent(cardHtml(pages[i][0], i, pages.length, pal, pages[i][1]), { waitUntil: "load" });
      await page.evaluate(async () => {
        await document.fonts.ready;
        // 글이 길어 칸을 넘치면 넘치지 않을 때까지 줄인다
        const box = document.querySelector(".fit");
        for (let z = 1; z > 0.5 && box.scrollHeight > box.clientHeight + 1; z -= 0.04) box.style.zoom = String(z);
      });
      const f = path.join(dir, `c${String(i + 1).padStart(2, "0")}.png`);
      await page.screenshot({ path: f });
      files.push(f);
    }
  } finally { await browser.close(); }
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

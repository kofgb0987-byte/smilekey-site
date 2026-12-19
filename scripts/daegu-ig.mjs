#!/usr/bin/env node
// scripts/daegu-ig.mjs — 대구 소식 글 한 편을 인스타그램 카드 묶음으로 만들어 올린다 (집 서버에서 실행)
//
//   node scripts/daegu-ig.mjs                 # 가장 최근 글
//   node scripts/daegu-ig.mjs --id <글 id>
//   node scripts/daegu-ig.mjs --dry           # 카드·글귀만 만들고 올리지 않음
//   node scripts/daegu-ig.mjs --force         # 이미 올린 글도 다시
//   node scripts/daegu-ig.mjs --replace       # 이미 올린 글을 지금 카드(cards.json 손질본 포함)로 다시 올리고, 새 글이 올라간 뒤 옛 게시물을 지움
//   node scripts/daegu-ig.mjs --ready         # 계정 연결 여부만 확인(종료 코드 0=연결됨)
//   node scripts/daegu-ig.mjs --now           # 표지 사진을 만들 때 시간 창(매시 25~52분)을 기다리지 않음(손으로 시험할 때)
//   node scripts/daegu-ig.mjs --no-gen        # 표지 사진을 새로 만들지 않음
//
// 흐름: 로컬 저장소에서 글 읽기 → claude -p 로 카드 글귀 압축(글에 있는 사실만)
//       → 크롬으로 1080x1350 카드 그리기 → 페이지에 미공개 사진으로 올려 주소 확보 → 인스타 묶음 게시
// 계정: infra/daegu-social.env 의 DAEGU_PAGE_ID / DAEGU_PAGE_TOKEN / DAEGU_IG_USER_ID
//       (없으면 카드만 만들고 끝낸다)
// 결과: infra/daegu-ig/<날짜>-<id 앞 8자>/ c01..cNN.png, cards.json, caption.txt, posted.json
// 표지 사진: 공공기관이 낸 사진(대구시·한국관광공사)을 먼저 쓴다. 언론사 사진은 쓰지 않는다.
//   공공기관 사진이 있으면 웬만하면 그대로 쓴다(기관 건물 사진도 쓴다). 사진이 아예 없거나 도저히 못 쓸 것(문서 갈무리·로고·알아볼 수 없는 사진)일 때만 집 PC 그래픽카드로 새로 만든다
//   (local-art/scripts/gen_art.py, 후보 4장 중 클로드가 고름, 표지에 "AI 생성 이미지" 표시).
//   사건·사고 글은 사진 없이 글자 표지로 간다(없던 장면을 지어낸 사진이 되므로).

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
const DRY = flag("dry"), FORCE = flag("force"), NOW = flag("now"), NO_GEN = flag("no-gen"), REPLACE = flag("replace");
// --trend(2026-12-12): 유행·얘깃거리 회차 글 — 말투는 가볍게, 표지는 사진을 화면 가득, 안쪽 장은 색 바탕. 사건·사고 글에는 적용하지 않는다.
const TREND = flag("trend");
const ART_ROOT = path.resolve(ROOT, "..", "local-art");
const ART_PY = path.join(ART_ROOT, ".venv", "Scripts", "python.exe");
const ART_GEN = path.join(ART_ROOT, "scripts", "gen_art.py");
const STT_BOX = "callops-stt"; // 받아요 통화 받아쓰기 서버. 그래픽카드 메모리를 늘 잡고 있어 그림 만드는 동안만 내린다(미트라 prep_art.py 와 같은 방식)
const STT_FLAG = path.resolve(ROOT, "..", "ai-receptionist", "agent", "logs", "stt_pause.flag");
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
// see: 그림 파일을 보게 할 때만 읽기 도구를 열고, 그 폴더에서 돌린다
// 클로드 실행 파일이 자동 업데이트로 잠깐 사라지는 순간(2026-12-02·12-04 새벽 "claude.exe 를 찾을 수 없음") 같은
// 일시 오류는 45초 뒤 한 번 더 한다. 시간 초과는 다시 하지 않는다.
async function runClaude(...a) {
  try { return await runClaudeOnce(...a); } catch (e) {
    if (/타임아웃|시간 초과/.test(String(e && e.message))) throw e;
    console.log(`클로드 실패, 45초 뒤 재시도: ${String(e.message).slice(0, 160)}`);
    await new Promise((r) => setTimeout(r, 45000));
    return runClaudeOnce(...a);
  }
}
function runClaudeOnce(prompt, { see = "" } = {}) {
  const cmd = process.platform === "win32" ? "claude.cmd" : "claude";
  const tools = see ? ["--tools", "Read", "--allowedTools", "Read"] : ["--tools", '""'];
  const args = ["-p", "--model", MODEL, "--output-format", "text", ...tools, "--no-session-persistence"];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: see || ROOT, shell: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("claude 타임아웃")); }, 240000);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); code !== 0 && !out.trim() ? reject(new Error(`claude ${code}: ${err.slice(0, 300)}`)) : resolve(out); });
    child.stdin.end(prompt, "utf8");
  });
}


const TREND_TONE = `
이 글은 **유행·얘깃거리 회차** 글이다. 20~30대가 넘기다 멈추고 친구에게 보낼 만하게, 아래 말투 규칙이 위 규칙보다 먼저다(사실 규칙은 그대로 지킨다).
- 말투: 친구가 알려 주는 느낌의 가벼운 존댓말("~래요", "~했대요", "~라던데요"). 신문 제목체·보도자료 말투("~실시", "~개최", "~확보") 금지.
- lead: 넘기던 손을 멈추게 하는 한마디. 16자 이내. 예: "이거 아직 몰라요?", "요즘 대구에서 줄 서는 것", "주말에 여기 어때요". 이모지 1개까지 써도 된다. 없는 일을 부풀리는 말("역대급", "미쳤다", "충격")은 금지.
- cover: 궁금해서 넘겨 보게 되는 말로. 핵심 낱말(가게·메뉴·캐릭터·사람 이름)은 꼭 넣는다. 예: "대구도 새벽 줄\\n치이카와 해피밀".
- points 의 kicker 는 말하듯: "그래서 뭔데", "어디서", "얼마", "언제까지", "꿀팁", "이건 알고 가기". 첫 장은 "이게 왜 화제인지"를 한 장으로.
- 마지막 point 는 가 보거나 사려는 사람이 바로 쓸 정보(위치·시간·값·주의할 점) 한 장.
- caption: 첫 줄은 궁금하게 만드는 한 문장, 마지막 줄은 댓글·공유를 부르는 질문 한 줄(예: "같이 갈 사람 태그해 주세요", "벌써 가 본 분 있어요?"). 이모지 2개까지.
- hashtags: 대구 + 주제 낱말에 더해 사람들이 실제로 찾는 말(대구핫플, 대구맛집, 대구카페, 동성로, 대구가볼만한곳 중 글에 맞는 것만).
`;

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
- points: 3~6개. 각 {"kicker": 10자 이내 꼬리표(예: "언제", "어디서", "얼마", "달라지는 점"), "text": 본문}.
  - 한 장에는 읽는 사람이 얻어 가는 정보 하나만 담는다(언제·어디서·무슨 일·얼마·어떻게 하면 되는지·무엇이 달라지는지). 서로 다른 이야기 두 개를 한 장에 넣지 않는다.
  - "아직 알려지지 않았다", "확인되지 않았다"처럼 모른다는 말만으로 한 장을 만들지 않는다. 보도마다 엇갈리는 숫자는 한 장의 주제로 삼지 않는다. 쓸 만한 정보가 3개뿐이면 3장만 만든다.
  - 글에 낯선 말(행정 용어, 영어 이름, 기술 용어)이 나오면 그 말을 쉬운 말로 풀어 주는 장을 한두 장 넣는다(kicker 예: "'올인원'이 뭐예요", "쉽게 말하면"). 풀이도 글에 적힌 내용 안에서만 한다.
  - 대구 사람이 바로 쓸 수 있는 정보(어디·언제·얼마·어떻게)가 글에 있으면 빠뜨리지 않는다. "공식 안내를 확인하세요"만 있는 장은 만들지 않는다.
  - text 는 2~4줄. 줄바꿈은 \\n 으로 직접 넣는다. 한 줄은 띄어쓰기 포함 12자 이내, 뜻이 이어지는 말 덩어리 단위로 끊는다(낱말 중간, 꾸미는 말과 꾸밈 받는 말 사이, 숫자와 단위 사이에서 끊지 않는다). 문장이 둘이면 문장이 끝나는 곳에서 줄을 바꾼다. 전체 50자 이내.
  - 강조: text 에서 그 장의 핵심 정보(날짜·시간·장소·숫자·금액·이름) 한 곳만 [[ ]] 로 감싼다. "아직", "꼭", "바로" 같은 부사나 서술어는 강조하지 않는다. 강조할 핵심 정보가 없으면 감싸지 않는다. [[ ]] 안에서는 줄을 바꾸지 않는다.
- caption: 인스타 본문. 2~4줄, 줄마다 한 문장. 첫 줄은 표지와 같은 핵심. 해시태그·주소(URL) 넣지 않는다.
- hashtags: 6~8개, "#" 없이 낱말만. 대구 관련 + 글 주제. 띄어쓰기 없는 낱말.

${TREND ? TREND_TONE : ""}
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
    .filter((p) => p.text).slice(0, 6);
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

function buildCaption(cards, post, photo) {
  return [
    cards.caption,
    "",
    `자세한 내용과 출처는 ${SITE} 에서 볼 수 있습니다. (프로필 링크)`,
    "여러 보도와 공식 발표를 바탕으로 AI가 정리한 글입니다.",
    ...(photo?.kind === "ai" ? ["표지 사진은 이해를 돕기 위해 AI로 만든 이미지입니다."] : []),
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
      return { buf, type, credit: `사진 ${hit[1]}` };
    } catch {}
  }
  return null;
}

// ---------- 표지 사진 고르기·만들기 ----------
function run(cmd, args, { cwd, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => { child.kill(); resolve({ code: -1, out: out + "\n시간 초과" }); }, timeoutMs);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: String(e.message) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}
const docker = (...a) => run("wsl", ["-d", "Ubuntu-24.04", "--", "docker", ...a], { timeoutMs: 90000 });
const askJson = async (prompt, o) => { const m = (await runClaude(prompt, o)).match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; };

// 공공기관 사진이 글 내용을 보여 주는지 클로드가 직접 보고 가린다. 판단을 못 하면 쓰는 쪽으로 둔다.
async function photoFits(dir, name, post) {
  try {
    const r = await askJson(`Read the image file ${name} in the current folder. 대구 지역 소식 인스타그램 카드의 표지 사진 후보다.
글 제목: ${post.title}
소개: ${post.hook || ""}

공공기관이 이 소식과 함께 낸 사진이므로 웬만하면 그대로 쓴다. 글에 나오는 현장·행사·사물·인물은 물론, 글에 나오는 기관의 건물·현판 사진도 ok 는 true.
false 는 표지로 도저히 못 쓸 때만: 글자가 대부분인 문서·표·화면 갈무리(행사 포스터는 true), 로고나 그림 파일뿐인 것, 너무 흐리거나 작아 알아볼 수 없는 사진, 글과 전혀 다른 주제의 사진.
JSON만 출력: {"ok":true,"why":"한 줄 이유"}`, { see: dir });
    log(`공공기관 사진 판단: ${r?.ok === false ? "부적절" : "적절"} (${r?.why || ""})`);
    return r?.ok !== false;
  } catch (e) { log(`사진 판단 실패(쓰는 쪽으로): ${e.message}`); return true; }
}

async function sttPause() {
  try {
    if ((await docker("inspect", "-f", "{{.State.Running}}", STT_BOX)).out.trim() !== "true") return false; // 원래 꺼져 있으면 건드리지 않는다
    try { fs.writeFileSync(STT_FLAG, `${new Date().toISOString()} daegu-ig`); } catch {}
    await docker("stop", STT_BOX);
    log(`${STT_BOX} 잠시 내림(그림 생성용 그래픽카드 메모리 확보)`);
    await sleep(5000);
  } catch (e) { log(`${STT_BOX} 내리기 실패 ${e.message}`); }
  return true; // 내려갔을 수도 있으니 끝나고 다시 올린다
}
async function sttResume() {
  for (let i = 0; i < 3; i++) {
    if ((await docker("start", STT_BOX)).code === 0) {
      for (let k = 0; k < 30; k++) { // 모델을 다 읽을 때까지 표시 파일을 남겨 둔다(통화 감시가 그 사이를 '응답 없음'으로 알리지 않게)
        try { if ((await fetch("http://127.0.0.1:8095/health", { signal: AbortSignal.timeout(2000) })).ok) break; } catch {}
        await sleep(2000);
      }
      try { fs.unlinkSync(STT_FLAG); } catch {}
      log(`${STT_BOX} 다시 올림`);
      return;
    }
    await sleep(10000);
  }
  try { fs.unlinkSync(STT_FLAG); } catch {}
  log(`⚠ ${STT_BOX} 다시 올리기 실패 — 직접: wsl -d Ubuntu-24.04 -- docker start ${STT_BOX}`);
}

const GEN_NEGATIVE = "text, letters, signboard text, banner, watermark, logo, brand, cartoon, illustration, anime, painting, 3d render, close-up face, portrait, deformed hands, extra fingers, bad anatomy, blurry, child, nudity";

// 적절한 사진이 없을 때 표지 사진을 새로 만든다. 후보 4장을 만들고 클로드가 보고 고른다. 못 만들면 null.
async function generatePhoto(cards, post, dir) {
  if (!fs.existsSync(ART_PY) || !fs.existsSync(ART_GEN)) { log("그림 생성기 없음"); return null; }
  const want = await askJson(`아래 대구 소식 글의 인스타그램 표지에 쓸 사진을 그림 생성기로 만들려고 한다. 생성기에 넣을 영어 지시문을 써라.
- 글의 핵심을 보여 주는 장면 하나를 실제 사진처럼. 장소·사물 위주로, 한국 도시(대구)의 분위기.
- 사람은 꼭 필요할 때만, 멀리서 작게 또는 뒷모습으로. 실존 인물, 기관 로고, 간판·현수막의 글자는 요구하지 않는다.
- 글에 없는 사건이나 장면을 꾸며 내지 않는다. 주제를 떠올리게 하는 평범한 풍경·사물로.
- 생성기는 글자와 복잡한 기계를 잘 못 그린다. 화면·안내판·간판·기계 장치가 주인공인 장면은 피하고, 넓게 잡은 단순한 풍경(거리, 주차된 차들, 공원, 시장 골목, 건물 안 공간, 음식, 자연)으로 주제를 보여 준다.
${TREND ? "- 이 글은 유행·먹을거리·놀거리 글이다. 음식이면 먹음직스럽게 가까이서, 장소면 가 보고 싶게, 밝고 선명한 색감으로(인스타 맛집·핫플 사진 느낌). 캐릭터·상표가 주제면 그것을 그리지 말고 그것을 파는 가게 분위기나 줄 선 거리 같은 주변 장면으로.\n" : ""}- 영어 40단어 이내, 쉼표로 이어진 구절. 맨 앞에 가장 중요한 대상을 둔다.
JSON만 출력: {"prompt":"..."}

제목: ${post.title}
소개: ${post.hook || ""}
표지 글귀: ${cards.cover.replace(/\n/g, " ")} / ${cards.sub}`);
  const prompt = String(want?.prompt || "").trim();
  if (!prompt) { log("그림 지시문을 못 받음"); return null; }
  log(`그림 지시문: ${prompt}`);

  // 뉴스 자막 추출(매시 정각 시작)과 겹치지 않게 매시 25~52분에만 만든다. 그 밖이면 기다린다.
  if (!NOW) {
    const m = new Date().getMinutes();
    const wait = m < 25 ? 25 - m : m > 52 ? 85 - m : 0;
    if (wait) { log(`그림 생성 시간까지 ${wait}분 기다림`); await sleep(wait * 60000 + 5000); }
  }
  const seed = parseInt(post.id.slice(0, 6), 16) % 100000;
  const jobs = [1, 2, 3, 4].map((n) => ({ name: `gen_${n}`, prompt, seed: seed + n, negative: GEN_NEGATIVE }));
  for (const j of jobs) fs.rmSync(path.join(dir, `${j.name}.png`), { force: true });
  const jobsFile = path.join(dir, "gen_jobs.json");
  fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 1));
  const paused = await sttPause();
  let r;
  try {
    for (let i = 0; i < 8; i++) { // 종료 코드 4 = 그래픽카드 사용 중. 순간 사용률에 걸린 경우가 많아 30초 간격으로 다시 본다
      r = await run(ART_PY, [ART_GEN, "--style", "photo", "--jobs", jobsFile, "--out", dir, ...(NOW ? ["--ignore-window"] : [])], { cwd: ART_ROOT, timeoutMs: 600000 });
      log(`그림 생성 종료 코드 ${r.code} ${r.out.split(/\r?\n/).filter((x) => /^(시간 창|GPU|과열|gen_)/.test(x)).join(" | ").slice(0, 200)}`);
      if (r.code !== 4) break;
      await sleep(30000);
    }
  } finally { if (paused) await sttResume(); }
  const made = jobs.filter((j) => fs.existsSync(path.join(dir, `${j.name}.png`)));
  if (!made.length) return null;

  let pick = 1;
  try {
    const c = await askJson(`Read the image files ${made.map((j) => j.name + ".png").join(", ")} in the current folder. They are AI generated candidates for the cover photo of a local news card.
Topic: ${post.title}
Intended scene: ${prompt}
Pick the best one by its number (${made.map((j) => j.name.slice(4)).join(", ")}). The picture is cropped to a wide strip around its vertical centre, so judge mainly the middle of the image.
Reject an image if it has prominent readable or garbled lettering, a logo, deformed people or hands, melted or physically impossible objects (for example a machine standing in the middle of a traffic lane), or a scene that does not fit the topic. Small blurred signs far in the background are acceptable.
Use 0 if no candidate is usable. Output ONLY JSON like {"pick":1,"why":"..."}`, { see: dir });
    pick = Number(c?.pick);
    log(`그림 고르기: ${pick} (${c?.why || ""})`);
  } catch (e) { log(`그림 고르기 실패 → 첫 후보: ${e.message}`); pick = Number(made[0].name.slice(4)); }
  const chosen = made.find((j) => j.name === `gen_${pick}`);
  if (!chosen) return null;
  fs.copyFileSync(path.join(dir, `${chosen.name}.png`), path.join(dir, "cover_ai.png"));
  return { file: "cover_ai.png", credit: "AI 생성 이미지", kind: "ai" };
}

// 표지 사진을 정한다: 공공기관 사진(적절할 때) → 새로 만든 사진 → (못 만들면) 공공기관 사진 그대로 → 없음(글자 표지)
async function coverPhoto(cards, post, dir) {
  if (cards.serious) return null;
  const cache = path.join(dir, "cover.json");
  const load = (c) => {
    const f = path.join(dir, c.file);
    const type = /\.png$/i.test(f) ? "image/png" : "image/jpeg";
    return { ...c, data: `data:${type};base64,${fs.readFileSync(f).toString("base64")}` };
  };
  if (!FORCE && fs.existsSync(cache)) {
    try { const c = JSON.parse(fs.readFileSync(cache, "utf8")); if (fs.existsSync(path.join(dir, c.file))) return load(c); } catch {}
  }
  const keep = (c) => { fs.writeFileSync(cache, JSON.stringify(c, null, 1)); return load(c); };
  const off = await officialPhoto(post);
  let offCover = null;
  if (off) {
    const name = `photo_official.${off.type.includes("png") ? "png" : "jpg"}`;
    fs.writeFileSync(path.join(dir, name), off.buf);
    offCover = { file: name, credit: off.credit, kind: "official" };
    if (await photoFits(dir, name, post)) return keep(offCover);
  }
  if (!NO_GEN) {
    try { const gen = await generatePhoto(cards, post, dir); if (gen) return keep(gen); }
    catch (e) { log(`그림 생성 실패: ${e.message}`); }
  }
  if (offCover) { log("새 사진을 못 만들어 공공기관 사진을 그대로 씀"); return load(offCover); }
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
      ${photo ? `<div class="blur" style="background-image:url('${photo.data}')"></div><div class="shot"><img src="${photo.data}"></div><div class="credit">${esc(photo.credit)}</div>` : `<div class="glow"></div>`}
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
      <div class="fit grow center">${look.trend
        ? `<p class="cta1">같이 갈 친구한테</p><p class="cta2">공유하기</p><p class="cta3">자세한 내용·출처는 프로필 링크</p><p class="cta4">요즘 대구에서 뜨는 것만 골라 올려요<br>저장해 두면 주말에 꺼내 보기 좋아요</p>`
        : `<p class="cta1">자세한 내용과 출처는</p><p class="cta2">프로필 링크</p>
      <p class="cta3">${SITE}</p><p class="cta4">대구 소식을 매일 정리해 올립니다<br>저장해 두면 다시 보기 편해요</p>`}</div>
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
${look.trend ? `
/* 유행 회차: 사진을 화면 가득, 기울인 이름표, 안쪽 장은 색 바탕에 흰 말풍선 */
.cover.has-photo .blur{display:none}
.cover.has-photo .shot{top:0;height:100%}
.cover.has-photo .shade{height:880px;background:linear-gradient(180deg,transparent 0%,rgba(8,9,11,.74) 30%,rgba(8,9,11,.96) 100%)}
.cover.has-photo .credit{top:auto;bottom:16px;left:56px;right:auto;font-size:20px}
.cover.has-photo .head{height:620px}
.cover.no-photo .glow{background:linear-gradient(150deg,${accent} 0%,#FF3D81 48%,#7B4DFF 100%)}
.cover.no-photo .shade{background:linear-gradient(180deg,transparent 0%,rgba(8,9,11,.5) 100%)}
.badge{background:#fff;color:#111;padding:10px 22px 10px 18px;border-radius:999px;text-shadow:none;font-size:34px}
.badge i{box-shadow:none}
.lead{background:${YELLOW};color:#111;font-weight:900;font-size:44px;border-radius:999px;padding:12px 28px;transform:rotate(-2.5deg);transform-origin:left bottom;box-shadow:0 8px 22px rgba(0,0,0,.35)}
h1{font-size:${photo ? 108 : 122}px;letter-spacing:-4px;line-height:1.13}
h1 em{background:${accent};color:#fff;padding:0 14px;border-radius:14px;box-decoration-break:clone;-webkit-box-decoration-break:clone}
.swipe{background:#fff;color:#111;padding:10px 24px;border-radius:999px;bottom:40px}
.inner{border-top:0;background:${accent};padding:60px 56px 52px}
.inner .top{color:rgba(255,255,255,.85);border-bottom:0;padding-bottom:18px}
.inner .pg{color:#fff}
.inner .grow{background:#fff;border-radius:44px;padding:64px 56px;box-shadow:0 14px 0 rgba(0,0,0,.16)}
.kicker{background:${YELLOW};color:#111;border-radius:999px;transform:rotate(-2deg)}
.text b{background:linear-gradient(transparent 55%,${YELLOW} 55%)}
.inner .foot{color:#fff;margin-top:34px}
.inner .foot i{background:#fff}
.inner .foot span:last-child{color:rgba(255,255,255,.8)}
.cta2{background:linear-gradient(transparent 55%,${YELLOW} 55%)}
` : ""}
</style></head><body>${body}</body></html>`;
}

async function render(cards, post, dir, photo) {
  const { chromium } = await import("playwright-core");
  const look = {
    accent: ACCENTS[parseInt(post.id.slice(0, 6), 16) % ACCENTS.length],
    photo, serious: cards.serious, title: cards.cover.replace(/\n/g, " "),
    trend: TREND && !cards.serious,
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
  log(`표지 사진: ${photo ? photo.credit : "없음(글자 표지)"}`);
  return files;
}

// ---------- 게시 ----------
async function gapi(method, p, params = {}, form = null, retry = true) {
  const u = new URL(`${G}/${p}`);
  for (let attempt = 0; ; attempt++) {
    let body;
    if (form) { body = new FormData(); for (const [k, v] of form) body.append(k, v); body.append("access_token", TOKEN); }
    else body = new URLSearchParams({ ...params, access_token: TOKEN });
    const r = method === "GET" || method === "DELETE" ? await fetch(`${u}?${body}`, { method }) : await fetch(u, { method, body });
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
    return { id: pub.id, link: m.permalink || pub.id };
  } catch (e) {
    await sleep(15000);
    const recent = await gapi("GET", `${IG}/media`, { fields: "timestamp,media_type,permalink", limit: "3" });
    const hit = (recent.data || []).find((x) => x.media_type === "CAROUSEL_ALBUM" && Date.parse(x.timestamp) >= t0);
    if (!hit) throw e;
    return { id: hit.id, link: hit.permalink || hit.id };
  }
}

// ---------- 본체 ----------
async function main() {
  const post = await loadPost(opt("id", ""));
  const dir = path.join(OUT_ROOT, `${post.date || "nodate"}-${post.id.slice(0, 8)}`);
  const postedFile = path.join(dir, "posted.json");
  // 고쳐서 다시 올릴 때 지울 옛 게시물(삭제 권한 instagram_manage_contents, 2026-11-28 받음)
  let old = null;
  if (REPLACE && fs.existsSync(postedFile)) { try { old = JSON.parse(fs.readFileSync(postedFile, "utf8")); } catch {} }
  if (!FORCE && !REPLACE && fs.existsSync(postedFile)) { log(`이미 올린 글: ${post.title}`); return { ok: true, skipped: "이미 올림" }; }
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
  const photo = await coverPhoto(cards, post, dir);
  const caption = buildCaption(cards, post, photo);
  fs.writeFileSync(path.join(dir, "caption.txt"), caption);

  const files = await render(cards, post, dir, photo);
  log(`카드 ${files.length}장 → ${dir}`);

  if (DRY) return { ok: true, dry: true, dir };
  if (!CONNECTED) { log(`계정 미연결(${SOCIAL_ENV} 없음) — 카드만 만듦`); return { ok: true, skipped: "계정 미연결", dir }; }

  const { id: media, link } = await publish(files, caption);
  fs.writeFileSync(postedFile, JSON.stringify({ at: new Date().toISOString(), id: post.id, title: post.title, ig: link, media }, null, 1));
  log(`게시 완료: ${link}`);
  // 릴스(2026-12-19): 카드 묶음은 팔로워에게만 보여 새 사람이 못 본다 → 같은 카드를 세로 영상으로 릴스 탭에도 올린다. 사건·사고 글은 제외. 실패해도 게시 결과는 그대로.
  let reel = "";
  if (!cards.serious && !REPLACE && process.env.DAEGU_REEL !== "0") {
    try { const { run: runReel } = await import("./daegu-reel.mjs"); const r = await runReel(dir); reel = r.link || r.skipped || ""; }
    catch (e) { reel = `릴스 실패: ${String(e.message).slice(0, 120)}`; log(reel); }
  }
  // 새 글이 올라간 것을 확인한 뒤에만 옛 글을 지운다. 대상은 이 글의 옛 게시물 하나뿐이다.
  if (old?.ig && old.ig !== link) {
    try {
      let oldId = old.media;
      if (!oldId) {
        const list = await gapi("GET", `${IG}/media`, { fields: "permalink", limit: "50" });
        oldId = (list.data || []).find((x) => x.permalink === old.ig)?.id;
      }
      if (oldId && oldId !== media) { await gapi("DELETE", oldId, {}, null, false); log(`옛 게시물 삭제: ${old.ig}`); }
      else log(`옛 게시물을 찾지 못해 그대로 둠: ${old.ig}`);
    } catch (e) { log(`옛 게시물 삭제 실패(직접 지워야 함): ${old.ig} — ${e.message}`); }
  }
  return { ok: true, ig: link, ...(reel ? { reel } : {}), dir };
}

main()
  .then((r) => { console.log("IG_RESULT " + JSON.stringify(r)); process.exit(0); })
  .catch((e) => { console.error("IG_FATAL " + (e?.stack || e)); process.exit(1); });

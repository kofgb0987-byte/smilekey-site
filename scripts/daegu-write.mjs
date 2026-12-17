#!/usr/bin/env node
// scripts/daegu-write.mjs — 대구 소식 작성기 (집 서버, Claude Code 구독 인증)
//
//   node scripts/daegu-write.mjs [--model opus] [--dry] [--no-think] [--no-research]
//
// 흐름:  Vercel daegu-candidates(후보) → claude -p(작성)
//        → 작성 모델이 빈칸(gaps)이 있다고 하면 claude -p(인터넷 조사) → claude -p(조사 반영해 다시 쓰기)
//        → claude -p(팩트체크) → Vercel daegu-save(검증·저장)   … 차단되면 같은 수집분으로 최대 3회 재시도
//
// 검증(중복·근거·종료행사)과 저장은 전부 서버가 한다. 이 스크립트는 모델 호출만 담당.
// 인증: 로컬 `claude` CLI 로그인(구독). ANTHROPIC_API_KEY 불필요.
// 시크릿: infra/wsl/smilekey/cron.env 의 CRON_SECRET (또는 환경변수 CRON_SECRET)

import { spawn } from "node:child_process";
import { readFileSync, existsSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWritePrompt,
  buildReviewPrompt,
  buildResearchPrompt,
  buildRewritePrompt,
  normalizeFindings,
  extractJson,
  normalizeDraft,
} from "../lib/daegu-prompts.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const BASE_URL = process.env.SMILEKEY_BASE_URL || "https://smilekey.me";
let MAX_ATTEMPTS = 3;
const CLI_TIMEOUT_MS = 240000;

// ---------- 인자 ----------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const model = String(opt("model", "opus"));
const dry = flag("dry");
const noThink = flag("no-think");
const noResearch = flag("no-research");
// 회차 종류(2026-12-12): --mode general|trend. 안 주면 시각으로 정한다 — 오전 회차는 대구 전반 소식, 오후 회차는 유행·얘깃거리.
// 유행 회차 글만 인스타에 올린다. 유행 주제가 없는 날은 같은 회차 안에서 전반 소식으로 바꿔 쓴다(인스타는 안 올림).
const kstHour = (new Date().getUTCHours() + 9) % 24;
let mode = ["general", "trend"].includes(opt("mode", "")) ? opt("mode", "") : kstHour >= 14 ? "trend" : "general";
// 인스타는 하루도 쉬면 안 된다(2026-12-13 사용자 지시).
//  - 유행 회차는 시도를 5번까지 하고, 유행 주제가 세 번 막힌 뒤에야 전반 소식으로 바꾼다.
//  - 유행 회차에서 전반 소식으로 바뀌어 나간 글은 마지막 인스타 게시가 20시간 넘게 전일 때만 올린다(12/17 수정).
//  - 그래도 유행 회차가 빈 날은 다음 전반 회차 글을 인스타에 올린다(마지막 인스타 게시가 20시간 넘게 전이면).
// 운영자가 정해 준 주제(2026-12-13): infra/daegu-ig/next_topic.json {date, topic, q} — 그 날짜의 유행 회차가 이 주제로 쓰고, 발행되면 파일을 지운다.
// 손으로는 --topic "주제" --q "검색어|검색어".
const TOPIC_FILE = path.resolve(ROOT, "..", "infra", "daegu-ig", "next_topic.json");
const kstDate = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
let pinned = opt("topic", "") ? { topic: String(opt("topic", "")), q: String(opt("q", opt("topic", ""))), cli: true } : null;
if (!pinned && mode === "trend") {
  try { const t = JSON.parse(readFileSync(TOPIC_FILE, "utf8").replace(/^﻿/, "")); if (t.date === kstDate && t.topic) pinned = { topic: String(t.topic), q: String(t.q || t.topic) }; } catch {}
}
if (pinned) mode = "trend";
const slotTrend = mode === "trend";
if (slotTrend) MAX_ATTEMPTS = 5;
const IG_MARK = path.resolve(ROOT, "..", "infra", "daegu-ig", "last_post.json");
const igHoursAgo = () => { try { return (Date.now() - JSON.parse(readFileSync(IG_MARK, "utf8")).at) / 3600000; } catch { return Infinity; } };
const RESEARCH_TIMEOUT_MS = 420000;
const AI_MODEL_TAG = `claude-${model}(sub)`;

// ---------- 시크릿 ----------
function loadCronSecret() {
  if (process.env.CRON_SECRET) return process.env.CRON_SECRET.trim();
  const envFile = path.resolve(ROOT, "..", "infra", "wsl", "smilekey", "cron.env");
  if (!existsSync(envFile)) throw new Error(`CRON_SECRET 없음 (env 또는 ${envFile})`);
  const text = readFileSync(envFile, "utf8").replace(/^﻿/, "");
  const m = text.match(/^\s*CRON_SECRET\s*=\s*(.+?)\s*$/m);
  if (!m) throw new Error("cron.env에 CRON_SECRET 없음");
  return m[1].replace(/^["']|["']$/g, "");
}
const SECRET = loadCronSecret();

// ---------- HTTP ----------
async function api(pathname, { method = "POST", body, timeoutMs = 130000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // 연결조차 못 한 실패(주소 찾기·접속 실패)는 요청이 서버에 가지 않았으니 저장 호출이라도 다시 해도 두 번 발행되지 않는다.
    // 2026-12-12 10시 회차가 "fetch failed" 한 번으로 통째로 빠졌다. 20초 간격으로 세 번까지.
    let r;
    for (let i = 1; ; i++) {
      try {
        r = await fetch(`${BASE_URL}${pathname}`, {
          method,
          headers: {
            Authorization: `Bearer ${SECRET}`,
            "Content-Type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: ctrl.signal,
        });
        break;
      } catch (e) {
        const code = String((e && e.cause && (e.cause.code || e.cause.name)) || "");
        const neverSent = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(code);
        if (!neverSent || i >= 3) { e.message = `${pathname} ${e.message}${code ? ` (${code})` : ""}`; throw e; }
        log(`${pathname} 연결 실패(${i}/3, ${code}) 20초 뒤 재시도`);
        await new Promise((res) => setTimeout(res, 20000));
      }
    }
    const text = await r.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`${pathname} ${r.status} 비JSON 응답: ${text.slice(0, 200)}`);
    }
    if (!r.ok) throw new Error(`${pathname} ${r.status}: ${json.error || text.slice(0, 200)}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// 읽기만 하는 호출용 재시도. 집 저장소 터널이 잠깐 끊기면 서버가 500을 주는데(2026-12-01 10시 회차가
// 이걸로 통째로 빠짐), 30초 뒤에는 대개 풀려 있다. 저장(daegu-save)에는 쓰지 않는다 — 두 번 발행될 수 있다.
async function apiRetry(pathname, opts = {}, { tries = 4, waitMs = 30000 } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await api(pathname, opts);
    } catch (e) {
      if (i >= tries) throw e;
      log(`${pathname} 실패(${i}/${tries}) ${waitMs / 1000}초 뒤 재시도: ${String(e.message).slice(0, 160)}`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

// ---------- claude -p ----------
// Mitra 번역기(kr-migrant-portal/scripts/translate.mjs)에서 검증된 호출 형태 그대로.
// --tools "" 로 도구를 끄고, 세션을 남기지 않는다. 표준입력으로 프롬프트를 넘긴다.
// web: 인터넷 조사 단계에서만 검색·열람 도구를 연다(파일·명령 도구는 열지 않는다).
// 클로드 실행 파일이 자동 업데이트로 잠깐 사라지는 순간(2026-12-02·12-04 새벽 "claude.exe 를 찾을 수 없음") 같은
// 일시 오류는 45초 뒤 한 번 더 한다. 시간 초과는 다시 하지 않는다.
async function runClaude(...a) {
  try { return await runClaudeOnce(...a); } catch (e) {
    if (/타임아웃|시간 초과/.test(String(e && e.message))) throw e;
    log(`클로드 실패, 45초 뒤 재시도: ${String(e.message).slice(0, 160)}`);
    await new Promise((r) => setTimeout(r, 45000));
    return runClaudeOnce(...a);
  }
}
function runClaudeOnce(prompt, { web = false, timeoutMs = CLI_TIMEOUT_MS } = {}) {
  const cmd = process.platform === "win32" ? "claude.cmd" : "claude";
  const tools = web ? ["--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch"] : ["--tools", '""'];
  const args = ["-p", "--model", model, "--output-format", "text", ...tools, "--no-session-persistence"];
  const env = { ...process.env };
  if (noThink) env.MAX_THINKING_TOKENS = "0";
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, env, shell: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`claude 타임아웃(${timeoutMs / 1000}s)`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !out.trim()) return reject(new Error(`claude exited ${code}: ${err.slice(0, 500)}`));
      resolve(out);
    });
    child.stdin.end(prompt, "utf8");
  });
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- 인터넷 조사 ----------
// 작성 모델이 "후보만으로는 독자가 궁금해할 것을 못 채웠다"(gaps)고 한 글만 조사한다.
// 조사에서 확인한 사실로 글을 다시 쓰고, 확인한 페이지는 출처로 붙인다. 어느 단계든 실패하면 원래 초안을 그대로 쓴다.
async function researchAndRewrite(draft, cand) {
  // 유행 회차에서 근거가 글 하나뿐이면 조사로 다른 출처가 같은 일을 확인해 줘야 한다(2026-12-13).
  // 확인이 안 되면 extra_sources 를 비운 채 넘겨 서버가 "근거 부족"으로 막고 그 소재를 소진하게 한다.
  const needConfirm = mode === "trend" && draft.used_links.length < 2;
  if (noResearch || !draft.gaps.length) return { draft, findings: [] };
  log(`조사할 것 ${draft.gaps.length}개: ${draft.gaps.join(" / ")}`);
  let findings = [];
  try {
    const raw = await runClaude(buildResearchPrompt({ post: draft, candidates: cand.candidates, today: cand.today, needConfirm }), { web: true, timeoutMs: RESEARCH_TIMEOUT_MS });
    const obj = extractJson(raw);
    findings = normalizeFindings(obj);
    if (needConfirm && obj?.confirmed !== true) {
      log(`다른 출처로 확인 안 됨 → 이 주제는 발행하지 않음: "${draft.title}"`);
      return { draft: { ...draft, extra_sources: [] }, findings: [], unconfirmed: true };
    }
    log(`조사 결과 ${findings.length}건, 못 찾음 ${Array.isArray(obj?.unresolved) ? obj.unresolved.length : "?"}건`);
  } catch (e) {
    log(`조사 실패(초안 그대로): ${e.message}`);
    return { draft, findings: [] };
  }
  if (!findings.length) return { draft, findings: [] };
  try {
    const re = normalizeDraft(extractJson(await runClaude(buildRewritePrompt({ post: draft, findings, candidates: cand.candidates, today: cand.today }))));
    if (re.error || re.skip) throw new Error(re.error || "다시 쓰기 거부");
    // 근거 링크·주제는 처음 초안 것을 그대로 둔다(서버가 이 링크로 근거를 검증한다)
    const seen = new Set();
    const extra_sources = findings
      .filter((f) => !seen.has(f.url) && seen.add(f.url) && !draft.used_links.includes(f.url))
      .map((f) => ({ title: `${f.publisher || "웹"} — ${f.question || f.answer}`.slice(0, 80), link: f.url }));
    log(`조사 반영해 다시 씀: "${re.title}" 섹션 ${re.sections.length}, 추가 출처 ${extra_sources.length}`);
    return { draft: { ...re, used_links: draft.used_links, gaps: [], extra_sources }, findings };
  } catch (e) {
    log(`다시 쓰기 실패(초안 그대로): ${e.message}`);
    return { draft, findings: [] };
  }
}

// ---------- 인스타그램 ----------
// 새 글이 발행되면 카드 묶음으로 올린다(scripts/daegu-ig.mjs). 계정이 연결돼 있을 때만 돌고,
// 여기서 실패해도 사이트 발행 결과는 바꾸지 않는다.
function postInstagram(id, trend = false) {
  const script = path.join(HERE, "daegu-ig.mjs");
  const social = path.resolve(ROOT, "..", "infra", "daegu-social.env");
  if (!existsSync(script) || !existsSync(social)) return Promise.resolve("계정 미연결");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, "--id", id, "--model", model, ...(trend ? ["--trend"] : [])], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    // 표지 사진을 새로 만들어야 하면 그래픽카드 쓸 수 있는 시간(매시 25분~)까지 기다리므로 넉넉히 둔다
    const timer = setTimeout(() => { child.kill(); resolve("시간 초과"); }, 50 * 60000);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", (e) => { clearTimeout(timer); resolve(`실행 실패: ${e.message}`); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const m = out.match(/^IG_RESULT (.+)$/m);
      const res = code === 0 && m ? m[1] : `실패: ${out.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}`;
      log(`인스타: ${res}`);
      resolve(res);
    });
  });
}

// 모델 쪽 일시 장애면 바로 다시 해도 같은 답이 온다(2026-12-05 10시: 33초 만에 3번 다 "JSON 없음"으로 회차를 건너뜀).
// 다음 시도 전에 2분, 5분을 쉰다.
async function pauseBeforeRetry(attempt) {
  if (attempt >= MAX_ATTEMPTS) return;
  const ms = attempt === 1 ? 120000 : 300000;
  log(`${ms / 1000}초 쉬고 다시 시도`);
  await new Promise((r) => setTimeout(r, ms));
}

// ---------- 본체 ----------
async function main() {
  const t0 = Date.now();
  log(`daegu-write 시작 mode=${mode} model=${model} dry=${dry} base=${BASE_URL}`);

  const attempts = [];
  // 유행 회차에서 고른 주제가 두 번 막히면(확인 안 됨·근거 부족·중복) 남은 시도는 전반 소식으로 쓴다 — 회차가 통째로 비지 않게.
  let trendBlocks = 0;
  const trendBlocked = () => {
    if (mode === "trend" && ++trendBlocks >= 3) { log("유행 주제가 세 번 막힘 → 남은 시도는 전반 소식으로"); mode = "general"; }
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // 1) 후보 — 매 회차 새로 수집(4초). 직전 시도에서 소진된 링크는 서버가 빼서 준다.
    if (pinned && (attempt > 3 || mode !== "trend")) { log(`정해 준 주제가 막힘 → 평소 방식으로: ${pinned.topic}`); attempts.push(`정해 준 주제 막힘: ${pinned.topic}`); pinned = null; }
    const cand = await apiRetry(`/api/cron/daegu-candidates?mode=${mode}${pinned ? `&q=${encodeURIComponent(pinned.q)}` : ""}`);
    if (cand.empty && pinned) { log(`정해 준 주제 후보 없음(${cand.reason}) → 평소 방식으로`); attempts.push(`정해 준 주제 후보 없음`); pinned = null; continue; }
    if (cand.empty && mode === "trend") {
      log(`유행 후보 없음(${cand.reason}) → 전반 소식으로 바꿈`);
      attempts.push(`유행 후보 없음: ${cand.reason}`);
      mode = "general";
      continue;
    }
    if (cand.empty) {
      log(`종료: ${cand.reason}`);
      return { ok: true, skipped: cand.reason, attempts };
    }
    const batch = cand.batch;
    log(
      `후보 attempt=${attempt} fresh=${cand.fresh}/${cand.totalCandidates} ` +
        `mix=${JSON.stringify(cand.sourceMix)} freshMix=${JSON.stringify(cand.freshMix)} ` +
        `timings=${JSON.stringify(cand.timings)}`
    );

    // 2) 작성
    const writePrompt = buildWritePrompt({
      candidates: cand.candidates,
      today: cand.today,
      recentTitles: cand.recentTitles,
      mode,
      topic: pinned ? pinned.topic : "",
    });
    let raw;
    try {
      raw = await runClaude(writePrompt);
    } catch (e) {
      attempts.push(`AI 작성 실패: ${e.message}`);
      log(`작성 실패: ${e.message}`);
      await pauseBeforeRetry(attempt);
      continue;
    }
    let draft = normalizeDraft(extractJson(raw));
    if (draft.error) {
      attempts.push(`AI 작성 실패: ${draft.error}`);
      log(`작성 파싱 실패: ${draft.error} — 앞부분: ${raw.slice(0, 200).replace(/\s+/g, " ")}`);
      await pauseBeforeRetry(attempt);
      continue;
    }
    if (draft.skip && pinned) { log(`정해 준 주제로 못 씀(${draft.reason}) → 평소 방식으로`); attempts.push(`정해 준 주제 못 씀: ${draft.reason}`); pinned = null; continue; }
    if (draft.skip && mode === "trend") {
      log(`유행 주제 없음(${draft.reason}) → 전반 소식으로 바꿈`);
      attempts.push(`유행 주제 없음: ${draft.reason}`);
      mode = "general";
      continue;
    }
    if (draft.skip) {
      log(`작성 스킵: ${draft.reason}`);
      return { ok: true, skipped: `작성 스킵: ${draft.reason}`, attempts };
    }
    log(`초안: "${draft.title}" 근거 ${draft.used_links.length}건 섹션 ${draft.sections.length}`);

    // 2-1) 인터넷 조사 — 작성 모델이 필요하다고 한 경우에만
    const researched = await researchAndRewrite(draft, cand);
    draft = researched.draft;
    if (researched.unconfirmed) {
      // 서버에 그대로 넘겨 "근거 부족"으로 막히게 한다 → 그 소재가 소진돼 다음 시도는 다른 주제를 고른다
      attempts.push(`확인 안 됨: ${draft.title}`);
      trendBlocked();
      if (!dry) {
        try { await api("/api/cron/daegu-save", { body: { batch, draft, reviewRaw: null, aiModel: AI_MODEL_TAG } }); }
        catch (e) { log(`소재 소진 요청 실패: ${e.message}`); }
      }
      continue;
    }

    // 3) 팩트체크 — 판정 자체는 서버(judgeReview)가 한다. 여기선 모델 원본만 확보.
    let reviewRaw = null;
    try {
      const reviewPrompt = buildReviewPrompt({
        post: draft,
        candidates: cand.candidates,
        today: cand.today,
        findings: researched.findings,
      });
      reviewRaw = extractJson(await runClaude(reviewPrompt));
      log(`검수 원본: ${JSON.stringify(reviewRaw).slice(0, 200)}`);
    } catch (e) {
      // 검수 불가 시 통과(기존 동작과 동일) — 작성 자체는 이미 성공한 상태
      log(`검수 호출 실패(통과 처리): ${e.message}`);
    }

    if (dry) {
      console.log("\n===== DRY RUN (저장 안 함) =====");
      console.log(JSON.stringify({ draft, findings: researched.findings, reviewRaw }, null, 2));
      return { ok: true, dry: true, mode, title: draft.title, attempts };
    }

    // 4) 검증·저장 — 차단되면 서버가 소재를 소진했으므로 같은 수집분으로 재시도
    const saved = await api("/api/cron/daegu-save", {
      body: { batch, draft, reviewRaw, aiModel: AI_MODEL_TAG },
    });
    if (saved.published) {
      log(`발행 완료: ${saved.title} id=${saved.id} isNew=${saved.isNew} ${Date.now() - t0}ms`);
      if (pinned && !pinned.cli) { try { unlinkSync(TOPIC_FILE); } catch {} }
      // 인스타에는 유행 회차 글만 올린다(2026-12-12 사용자 지시). 전반 소식은 사이트에만.
      const stale = igHoursAgo();
      const ig = !saved.isNew ? "새 글 아님"
        : mode === "trend" ? await postInstagram(saved.id, true)
        // 전반 소식은 인스타가 20시간 넘게 비었을 때만 올린다(하루도 쉬지 않게 하는 최소한).
        // 2026-12-17: 유행 회차가 전반 소식으로 바뀐 글을 무조건 올리다 보니 같은 날 오전에 전반 소식 두 편(곶감 축제·군위 도로 확장)이 연달아 올라갔음.
        : stale >= 20 ? await postInstagram(saved.id, false)
        : slotTrend ? "유행 주제를 못 찾아 전반 소식으로 나간 글 — 오늘 이미 인스타에 올려서 생략"
        : "전반 소식이라 인스타 생략";
      if (/"ok":true/.test(String(ig)) && !/"dry":true/.test(String(ig))) {
        try { writeFileSync(IG_MARK, JSON.stringify({ at: Date.now(), id: saved.id, mode })); } catch (e) { log(`인스타 게시 시각 기록 실패: ${e.message}`); }
      }
      return { ok: true, mode, id: saved.id, title: saved.title, isNew: saved.isNew, ig, attempts };
    }
    if (saved.skipped) {
      log(`서버 스킵: ${saved.reason}`);
      return { ok: true, skipped: saved.reason, attempts };
    }
    attempts.push(saved.reason || "차단(이유 없음)");
    trendBlocked();
    log(`차단: ${saved.reason}`);
  }

  log(`${MAX_ATTEMPTS}회 시도 모두 차단 ${Date.now() - t0}ms`);
  return { ok: true, skipped: `${MAX_ATTEMPTS}회 시도 모두 차단`, attempts };
}

main()
  .then((r) => {
    console.log("RESULT " + JSON.stringify(r));
    process.exit(0);
  })
  .catch((e) => {
    console.error("FATAL " + (e && e.stack ? e.stack : e));
    process.exit(1);
  });

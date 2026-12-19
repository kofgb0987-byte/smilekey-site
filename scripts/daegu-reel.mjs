/**
 * 대구소식 인스타 릴스 (2026-12-19). 카드 묶음 글은 팔로워에게만 보여서(게시물당 도달 2~4) 새 사람이 못 본다
 * → 같은 카드를 넘겨 보는 세로 영상으로 만들어 릴스 탭에도 올린다(피드 격자에는 안 넣음: share_to_feed=false).
 *
 *   node scripts/daegu-reel.mjs <게시 폴더>          # infra/daegu-ig/2026-12-18-d088c922 같은 폴더
 *   node scripts/daegu-reel.mjs <게시 폴더> --dry    # 영상만 만들고 올리지 않음
 *
 * 영상: 카드(1080x1350)를 1080x1920 한가운데 두고, 뒤는 같은 카드를 흐리게 채움. 카드당 3.2초(표지 2.4초).
 * 결과: <폴더>/reel.mp4, <폴더>/reel.json {at, media, link}. reel.json 이 있으면 다시 올리지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = Object.fromEntries(fs.readFileSync(path.resolve(ROOT, "..", "infra", "daegu-social.env"), "utf8").split(/\r?\n/)
  .map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim().replace(/^"|"$/g, "")]));
const G = "https://graph.facebook.com/v21.0", TOKEN = env.DAEGU_PAGE_TOKEN, IG = env.DAEGU_IG_USER_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), "[reel]", ...a);

function ffmpegExe() {
  const r = spawnSync("py", ["-c", "import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())"], { encoding: "utf8" });
  const p = (r.stdout || "").trim();
  if (!p || !fs.existsSync(p)) throw new Error("ffmpeg 를 못 찾음(imageio_ffmpeg)");
  return p;
}

export function buildVideo(dir) {
  const cards = fs.readdirSync(dir).filter((f) => /^c\d\d\.png$/.test(f)).sort();
  if (cards.length < 2) throw new Error("카드가 2장 미만");
  const out = path.join(dir, "reel.mp4");
  const args = ["-y"];
  cards.forEach((c, i) => args.push("-loop", "1", "-t", i === 0 ? "2.4" : "3.2", "-i", path.join(dir, c)));
  args.push("-f", "lavfi", "-t", "60", "-i", "anullsrc=r=44100:cl=stereo");
  const parts = cards.map((_, i) =>
    `[${i}:v]split=2[a${i}][b${i}];[a${i}]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=30:3,eq=brightness=-0.25[bg${i}];` +
    `[b${i}]scale=1080:-2[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2,fps=30,format=yuv420p,setsar=1[v${i}]`);
  const filter = parts.join(";") + ";" + cards.map((_, i) => `[v${i}]`).join("") + `concat=n=${cards.length}:v=1:a=0[v]`;
  args.push("-filter_complex", filter, "-map", "[v]", "-map", `${cards.length}:a`, "-shortest", "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", out);
  const r = spawnSync(ffmpegExe(), args, { encoding: "utf8" });
  if (r.status !== 0 || !fs.existsSync(out)) throw new Error("ffmpeg 실패: " + String(r.stderr || "").slice(-300));
  return out;
}

async function call(method, p, params = {}) {
  const body = new URLSearchParams({ ...params, access_token: TOKEN });
  const r = method === "GET" ? await fetch(`${G}/${p}?${body}`) : await fetch(`${G}/${p}`, { method, body });
  const d = await r.json();
  if (d.error) throw new Error(`${d.error.code} ${d.error.error_subcode ?? ""} ${d.error.message}`);
  return d;
}

async function upload(file, caption) {
  const buf = fs.readFileSync(file);
  const c = await call("POST", `${IG}/media`, { media_type: "REELS", upload_type: "resumable", caption, share_to_feed: "false" });
  const up = await fetch(c.uri, { method: "POST", headers: { Authorization: `OAuth ${TOKEN}`, offset: "0", file_size: String(buf.length), "Content-Type": "application/octet-stream" }, body: buf });
  const ut = await up.text();
  if (!up.ok || !/"success"\s*:\s*true/.test(ut)) throw new Error(`올리기 실패 ${up.status}: ${ut.slice(0, 200)}`);
  for (let i = 0; i < 40; i++) {
    const s = await call("GET", c.id, { fields: "status_code,status" });
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error(`처리 ${s.status_code}: ${s.status}`);
    await sleep(5000);
  }
  // 게시 호출은 다시 시도하지 않는다(오류를 돌려주고도 올라간 적이 있어 두 번 올라감)
  const pub = await call("POST", `${IG}/media_publish`, { creation_id: c.id });
  const link = (await call("GET", pub.id, { fields: "permalink" }).catch(() => ({}))).permalink || "";
  return { media: pub.id, link };
}

export async function run(dir, { dry = false } = {}) {
  const mark = path.join(dir, "reel.json");
  if (fs.existsSync(mark)) { log("이미 올린 릴스:", dir); return { ok: true, skipped: "이미 올림" }; }
  const file = buildVideo(dir);
  log(`영상 ${file} ${(fs.statSync(file).size / 1e6).toFixed(1)}MB`);
  if (dry) return { ok: true, dry: true, file };
  const caption = fs.readFileSync(path.join(dir, "caption.txt"), "utf8").trim();
  const res = await upload(file, caption);
  fs.writeFileSync(mark, JSON.stringify({ at: new Date().toISOString(), ...res }, null, 1));
  log("릴스 게시", res.link || res.media);
  return { ok: true, ...res };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir)) { console.error("게시 폴더를 주세요"); process.exit(1); }
  run(path.resolve(dir), { dry: process.argv.includes("--dry") }).then((r) => console.log("RESULT " + JSON.stringify(r))).catch((e) => { console.error("FATAL", e.message); process.exit(1); });
}

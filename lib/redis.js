// lib/redis.js
import { Redis } from "@upstash/redis";

export const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

// 읽기 재시도(2026-12-14). 저장소가 집 PC 에 있어 터널이 몇 초 끊길 때가 있다(12/1·12/12 기록).
// 그 순간 검색 로봇이 아직 만들어지지 않은 글을 열면 화면 만들기가 실패해 서버 오류(5xx)가 나가고,
// 서치 콘솔에 "서버 오류(5xx)"로 잡혔다(12/14 메일). 읽기만 0.6초·1.5초·3초 쉬고 다시 해 본다(쓰기는 두 번 될 수 있어 안 한다).
export async function readRetry(fn, waits = [600, 1500, 3000]) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= waits.length) throw e;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

export async function deleteSummary(id) {
  if (!id) return false;

  // 1) 상세 해시 삭제
  await redis.del(summaryKey(id)); // == smilekey:summary:${id}

  // 2) 중복방지 set에서 제거
  await redis.srem(SUMMARY_IDS_SET_KEY, id);

  // 3) 목록 list에서 제거 (리스트에 있던 id 모두 제거)
  // Upstash Redis는 LREM 지원함
  await redis.lrem(SUMMARY_LIST_KEY, 0, id);

  return true;
}

// ====== (추가) 요약 아카이브 ======
const SUMMARY_LIST_KEY = "smilekey:summaries:v1";       // 최신 목록(id들)
const SUMMARY_IDS_SET_KEY = "smilekey:summary_ids:v1";  // 중복 방지
const summaryKey = (id) => `smilekey:summary:${id}`;    // 상세

export async function saveSummary(item) {
  const exists = await redis.sismember(SUMMARY_IDS_SET_KEY, item.id);

  const toSave = { ...item };

  if (Array.isArray(toSave.images)) {
    toSave.images = JSON.stringify(toSave.images);
  }

  await redis.hset(summaryKey(item.id), toSave);

  if (exists) return false;

  await redis.sadd(SUMMARY_IDS_SET_KEY, item.id);
  await redis.lpush(SUMMARY_LIST_KEY, item.id);
  // 상한 2000 — 199였을 때 옛 글 id가 잘려 사이트맵에서 123개 누락됐던 사고(2026-08-21)
  await redis.ltrim(SUMMARY_LIST_KEY, 0, 1999);
  return true;
}




export async function listSummaryIds(limit = 50) {
  return (await redis.lrange("smilekey:summaries:v1", 0, limit - 1)) || [];
}

// 전체 요약 id — 목록 list는 ltrim으로 잘리지만 중복방지 set은 전량 보존됨 (사이트맵용)
export async function listAllSummaryIds() {
  return (await redis.smembers(SUMMARY_IDS_SET_KEY)) || [];
}

// ====== (추가) 대구 소식 ======
// 작업 아카이브(smilekey:summaries:v1)와 별도 리스트 — 서로 트림에 밀리지 않도록 분리
const DAEGU_LIST_KEY = "smilekey:daegu:list:v1";
const DAEGU_IDS_SET_KEY = "smilekey:daegu:ids:v1";
const DAEGU_SEEN_KEY = "smilekey:daegu:seen:v1"; // 소재로 이미 사용한 원문 링크
const daeguKey = (id) => `smilekey:daegu:${id}`;

export async function saveDaeguPost(post) {
  const exists = await redis.sismember(DAEGU_IDS_SET_KEY, post.id);

  const toSave = { ...post };
  for (const k of ["sections", "tags", "sources", "images"]) {
    if (Array.isArray(toSave[k])) toSave[k] = JSON.stringify(toSave[k]);
  }

  await redis.hset(daeguKey(post.id), toSave);

  if (exists) return false;

  await redis.sadd(DAEGU_IDS_SET_KEY, post.id);
  await redis.lpush(DAEGU_LIST_KEY, post.id);
  await redis.ltrim(DAEGU_LIST_KEY, 0, 1999);
  return true;
}

export async function listDaeguIds(limit = 50) {
  return (await redis.lrange(DAEGU_LIST_KEY, 0, limit - 1)) || [];
}

// 전체 대구 소식 id — 사이트맵용 (요약 쪽과 동일한 이유로 set 기준)
export async function listAllDaeguIds() {
  return (await redis.smembers(DAEGU_IDS_SET_KEY)) || [];
}

export async function getDaeguPost(id) {
  const data = await redis.hgetall(daeguKey(id));
  if (!data) return null;

  for (const k of ["sections", "tags", "sources", "images"]) {
    if (data[k] && typeof data[k] === "string") {
      try {
        const arr = JSON.parse(data[k]);
        if (Array.isArray(arr)) data[k] = arr;
      } catch {}
    }
  }
  return data;
}

export async function deleteDaeguPost(id) {
  if (!id) return false;
  await redis.del(daeguKey(id));
  await redis.srem(DAEGU_IDS_SET_KEY, id);
  await redis.lrem(DAEGU_LIST_KEY, 0, id);
  await redis.zrem(DAEGU_VIEWS_KEY, id);
  await redis.zrem(DAEGU_LIKES_KEY, id);
  await redis.zrem(DAEGU_SHARES_KEY, id);
  await redis.del(daeguCommentsKey(id));
  return true;
}

// ====== 대구 소식 조회수 (ZSET 랭킹) ======
const DAEGU_VIEWS_KEY = "smilekey:daegu:views:v1";

// 일별 버킷(KST) — 주간 인기글 집계용, 8일 후 자동 소멸
const daeguViewsDayKey = (offsetDays = 0) => {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000 - offsetDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
    .replace(/-/g, "");
  return `smilekey:daegu:views:d:${d}`;
};

export async function incrDaeguView(id) {
  const dayKey = daeguViewsDayKey();
  const [score] = await Promise.all([
    redis.zincrby(DAEGU_VIEWS_KEY, 1, id),
    redis.zincrby(dayKey, 1, id).then(() => redis.expire(dayKey, 8 * 24 * 60 * 60)),
  ]);
  return Number(score) || 0;
}

export async function getDaeguView(id) {
  const score = await redis.zscore(DAEGU_VIEWS_KEY, id);
  return Number(score) || 0;
}

export async function getDaeguViewMap(ids = []) {
  const scores = await Promise.all(ids.map((id) => redis.zscore(DAEGU_VIEWS_KEY, id)));
  const map = {};
  ids.forEach((id, i) => {
    map[id] = Number(scores[i]) || 0;
  });
  return map;
}

// 조회수 상위 n개 id (조회 0은 제외) — 누적 기준
export async function topDaeguViewIds(n = 3) {
  const flat = await redis.zrange(DAEGU_VIEWS_KEY, 0, n - 1, { rev: true, withScores: true });
  const out = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const views = Number(flat[i + 1]) || 0;
    if (views > 0) out.push({ id: String(flat[i]), views });
  }
  return out;
}

// 최근 N일 조회수 글별 합계 { id: views } — 일별 버킷 합산 (핫지수·주간 인기글 공용)
export async function getDaeguWeeklyViewMap(days = 7) {
  const totals = {};
  const buckets = await Promise.all(
    Array.from({ length: days }, (_, i) => redis.zrange(daeguViewsDayKey(i), 0, -1, { withScores: true }))
  );
  for (const flat of buckets) {
    for (let j = 0; j + 1 < flat.length; j += 2) {
      const id = String(flat[j]);
      totals[id] = (totals[id] || 0) + (Number(flat[j + 1]) || 0);
    }
  }
  return totals;
}

// 최근 7일 조회수 상위 n개 — 일별 버킷 합산 (주간 인기글)
export async function topDaeguViewIdsWeekly(n = 3, days = 7, weeklyMap = null) {
  const totals = weeklyMap || (await getDaeguWeeklyViewMap(days));
  return Object.entries(totals)
    .map(([id, views]) => ({ id, views }))
    .filter((x) => x.views > 0)
    .sort((a, b) => b.views - a.views)
    .slice(0, n);
}

// ====== 대구 소식 좋아요/공유 ======
const DAEGU_LIKES_KEY = "smilekey:daegu:likes:v1";
const DAEGU_SHARES_KEY = "smilekey:daegu:shares:v1";

export async function incrDaeguLike(id, delta = 1) {
  const score = await redis.zincrby(DAEGU_LIKES_KEY, delta, id);
  const n = Number(score) || 0;
  if (n < 0) {
    await redis.zadd(DAEGU_LIKES_KEY, { score: 0, member: id });
    return 0;
  }
  return n;
}

export async function getDaeguLike(id) {
  return Number(await redis.zscore(DAEGU_LIKES_KEY, id)) || 0;
}

export async function getDaeguLikeMap(ids = []) {
  const scores = await Promise.all(ids.map((id) => redis.zscore(DAEGU_LIKES_KEY, id)));
  const map = {};
  ids.forEach((id, i) => {
    map[id] = Number(scores[i]) || 0;
  });
  return map;
}

export async function incrDaeguShare(id) {
  return Number(await redis.zincrby(DAEGU_SHARES_KEY, 1, id)) || 0;
}

// ====== 대구 소식 댓글 ======
const daeguCommentsKey = (id) => `smilekey:daegu:comments:${id}`;

export async function addDaeguComment(id, { name, text }) {
  const comment = {
    cid: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    name: String(name || "익명").slice(0, 20),
    text: String(text || "").slice(0, 500),
    ts: new Date().toISOString(),
  };
  await redis.lpush(daeguCommentsKey(id), comment);
  await redis.ltrim(daeguCommentsKey(id), 0, 499);
  return comment;
}

export async function getDaeguCommentCountMap(ids = []) {
  const counts = await Promise.all(ids.map((id) => redis.llen(daeguCommentsKey(id))));
  const map = {};
  ids.forEach((id, i) => {
    map[id] = Number(counts[i]) || 0;
  });
  return map;
}

export async function listDaeguComments(id, limit = 50) {
  const [items, total] = await Promise.all([
    redis.lrange(daeguCommentsKey(id), 0, limit - 1),
    redis.llen(daeguCommentsKey(id)),
  ]);
  return { items: items || [], total: Number(total) || 0 };
}

export async function deleteDaeguComment(id, cid) {
  const items = (await redis.lrange(daeguCommentsKey(id), 0, -1)) || [];
  const target = items.find((c) => c && c.cid === cid);
  if (!target) return false;
  await redis.lrem(daeguCommentsKey(id), 1, target);
  return true;
}

// 단순 IP 레이트리밋: windowSec 내 limit회 초과 시 false
export async function rateLimitOk(bucket, ip, { limit = 5, windowSec = 600 } = {}) {
  const key = `smilekey:rl:${bucket}:${ip}`;
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, windowSec);
  return n <= limit;
}

// 링크 400여 개를 한 건씩 SISMEMBER 왕복하면(Vercel→터널→집 Redis, ~250ms/회) 100초가 걸려
// 후보 공급이 함수 한도(120s)에 닿는다(2026-09-08 실측 108s). SMISMEMBER로 청크당 1회 왕복.
// Redis 7.4(집 WSL)에서 지원 확인. 혹시 명령이 거부되면 옛 순차 경로로 내려간다.
const SEEN_CHUNK = 100;

export async function filterUnseenLinks(links = []) {
  if (!links.length) return [];
  try {
    const out = [];
    for (let i = 0; i < links.length; i += SEEN_CHUNK) {
      const chunk = links.slice(i, i + SEEN_CHUNK);
      const flags = await redis.smismember(DAEGU_SEEN_KEY, chunk);
      if (!Array.isArray(flags) || flags.length !== chunk.length) throw new Error("smismember 응답 형식 이상");
      chunk.forEach((link, j) => {
        if (!flags[j]) out.push(link);
      });
    }
    return out;
  } catch (e) {
    console.error("filterUnseenLinks smismember 실패, 순차 폴백:", e.message);
    const out = [];
    for (const link of links) {
      const seen = await redis.sismember(DAEGU_SEEN_KEY, link);
      if (!seen) out.push(link);
    }
    return out;
  }
}

export async function markDaeguSeen(links = []) {
  if (!links.length) return;
  await redis.sadd(DAEGU_SEEN_KEY, ...links);
}

export async function getSummary(id) {
  const data = await redis.hgetall(`smilekey:summary:${id}`);

  if (data?.images && typeof data.images === "string") {
    try {
      const arr = JSON.parse(data.images);
      if (Array.isArray(arr)) data.images = arr;
    } catch {}
  }

  return data;
}
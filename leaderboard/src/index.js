// fish-off board: daily leaderboard and weekend contest board for the fishing game.
// Cloudflare Worker + D1. Stores no IP addresses and no free text.

const KEEP_DAYS = 60;      // rows older than this are deleted by the daily cron
const MAX_TRIES = 60;      // submits per device per day
const GRACE_MS = 15 * 60 * 1000; // yesterday's date is still accepted this long after 00:00 UTC
const TOP = 50;
const MAX_CUP_KG = 400;    // far above the heaviest contest fish

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BOARD_RE = /^c?\d{4}-\d{2}-\d{2}$/; // a day, or c and the Saturday of a weekend contest
const ID_RE = /^[0-9a-f]{32}$/;
const CC_RE = /^[A-Z]{2}$/;
const LOCAL_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

// Best first: higher score, then higher kg, then whoever got there earlier.
const ORDER = "score DESC, kg DESC, updated ASC, id ASC";
// Rows that rank ahead of (score ?1, kg ?2, updated ?3, id ?4).
const AHEAD =
  "(score > ?1 OR (score = ?1 AND (kg > ?2 OR (kg = ?2 AND (updated < ?3 OR (updated = ?3 AND id < ?4))))))";

// The tables. The service makes them itself the first time it finds none, so setting it up needs no database step.
// scores has one row per device per board: day is the board, id a random device id, a b n the name numbers, cc the country.
const TABLES = [
  `CREATE TABLE IF NOT EXISTS scores (
    day TEXT NOT NULL, id TEXT NOT NULL, a INTEGER NOT NULL, b INTEGER NOT NULL, n INTEGER NOT NULL, cc TEXT NOT NULL,
    score INTEGER NOT NULL, kg REAL NOT NULL, tries INTEGER NOT NULL DEFAULT 1,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (day, id))`,
  "CREATE INDEX IF NOT EXISTS scores_rank ON scores (day, score DESC, kg DESC, updated, id)",
  "CREATE INDEX IF NOT EXISTS scores_cc ON scores (day, cc, score DESC, kg DESC, updated, id)",
  "CREATE TABLE IF NOT EXISTS banned (id TEXT PRIMARY KEY, at INTEGER NOT NULL)", // devices whose scores are quietly ignored
];

/** Runs work, making the tables first if they are not there yet. */
async function withTables(db, work) {
  try {
    return await work();
  } catch (err) {
    if (!/no such table/i.test(String(err?.message))) throw err;
    await db.batch(TABLES.map((sql) => db.prepare(sql)));
    return work();
  }
}

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The days a score may be submitted for right now. */
export function openDays(now = Date.now()) {
  const days = [utcDay(now)];
  if (now % 86400000 < GRACE_MS) days.push(utcDay(now - 86400000));
  return days;
}

/** The Saturday of the contest a catch may be submitted for right now, or null on a weekday. */
export function openWeek(now = Date.now()) {
  const late = new Date(now - GRACE_MS).getUTCDay(), day = new Date(now).getUTCDay();
  if (day === 6) return utcDay(now);
  if (day === 0) return utcDay(now - 86400000);
  return late === 0 ? utcDay(now - 2 * 86400000) : null; // just after Sunday midnight
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return { ok: true, headers: {} }; // not a browser cross-site call (curl etc.)
  const allowed = (env.ALLOWED_ORIGINS || "https://mikejwelec.github.io")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin) && !LOCAL_RE.test(origin)) return { ok: false, headers: {} };
  return {
    ok: true,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    },
  };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
const fail = (error, status = 400) => json({ ok: false, error }, status);

async function readBody(request) {
  try {
    const text = await request.text();
    if (text.length > 4096) return null;
    const body = JSON.parse(text);
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

const validName = (name) =>
  Array.isArray(name) && name.length === 3 && isInt(name[0], 0, 63) && isInt(name[1], 0, 63) && isInt(name[2], 0, 999);

/** Per-IP rate limit. The counter lives inside Cloudflare; nothing is stored by us. */
async function tooFast(request, env) {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!env.SCORE_LIMITER || !ip) return false;
  try {
    return !(await env.SCORE_LIMITER.limit({ key: ip })).success;
  } catch {
    return false; // limiter trouble must never block the game
  }
}

async function postScore(request, env) {
  if (await tooFast(request, env)) return fail("slow down", 429);

  const b = await readBody(request);
  if (!b) return fail("json");
  if (typeof b.day !== "string" || !openDays().includes(b.day)) return fail("day");
  if (typeof b.id !== "string" || !ID_RE.test(b.id)) return fail("id");
  if (!validName(b.name)) return fail("name");

  const maxFish = Number(env.MAX_FISH) || 120000;
  const minSecs = Number(env.MIN_SECS ?? 20) || 0;
  if (!Array.isArray(b.casts) || b.casts.length < 1 || b.casts.length > 5) return fail("casts");
  let sum = 0;
  for (const cast of b.casts) {
    if (!Array.isArray(cast) || cast.length > 8) return fail("casts");
    for (const fish of cast) {
      if (!isInt(fish, 1, maxFish)) return fail("casts");
      sum += fish;
    }
  }
  if (!Number.isInteger(b.score) || b.score !== sum) return fail("sum");
  if (typeof b.kg !== "number" || !(b.kg >= 0 && b.kg <= 400)) return fail("kg");
  if (!isInt(b.secs, minSecs, 86400)) return fail("secs");

  return keep(request, env, { board: b.day, id: b.id, name: b.name, score: b.score, kg: Math.round(b.kg * 1000) / 1000 });
}

/** A weekend contest catch: the heaviest one counts. */
async function postCup(request, env, now = Date.now()) {
  if (await tooFast(request, env)) return fail("slow down", 429);
  const b = await readBody(request);
  if (!b) return fail("json");
  if (typeof b.week !== "string" || b.week !== openWeek(now)) return fail("week");
  if (typeof b.id !== "string" || !ID_RE.test(b.id)) return fail("id");
  if (!validName(b.name)) return fail("name");
  if (typeof b.kg !== "number" || !(b.kg > 0 && b.kg <= MAX_CUP_KG)) return fail("kg");
  const grams = Math.round(b.kg * 1000);
  return keep(request, env, { board: "c" + b.week, id: b.id, name: b.name, score: grams, kg: grams / 1000 });
}

/** Stores a result on a board if it is the device's best there, and answers with its rank. */
async function keep(request, env, b) {
  const kg = b.kg;
  const country = request.cf?.country;
  const cc = typeof country === "string" && CC_RE.test(country) ? country : "XX";
  const now = Date.now();
  const db = env.DB;

  // Shadow ban: answer as if it worked, store nothing.
  if (await db.prepare("SELECT 1 FROM banned WHERE id = ?").bind(b.id).first()) {
    const r = await db
      .prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(${AHEAD}), 0) AS ahead FROM scores WHERE day = ?5 AND id != ?4`)
      .bind(b.score, kg, now, b.id, b.board).first();
    return json({ ok: true, rank: r.ahead + 1, total: r.total + 1, best: { score: b.score, kg } });
  }

  // Insert, or keep whichever result is better. Tries stop counting at MAX_TRIES + 1.
  const better = `scores.tries < ${MAX_TRIES} AND (excluded.score > scores.score OR (excluded.score = scores.score AND excluded.kg > scores.kg))`;
  const row = await db
    .prepare(
      `INSERT INTO scores (day, id, a, b, n, cc, score, kg, tries, created, updated)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9)
       ON CONFLICT (day, id) DO UPDATE SET
         updated = CASE WHEN ${better} THEN excluded.updated ELSE scores.updated END,
         kg      = CASE WHEN ${better} THEN excluded.kg ELSE scores.kg END,
         score   = CASE WHEN ${better} THEN excluded.score ELSE scores.score END,
         a  = CASE WHEN scores.tries < ${MAX_TRIES} THEN excluded.a ELSE scores.a END,
         b  = CASE WHEN scores.tries < ${MAX_TRIES} THEN excluded.b ELSE scores.b END,
         n  = CASE WHEN scores.tries < ${MAX_TRIES} THEN excluded.n ELSE scores.n END,
         cc = CASE WHEN scores.tries < ${MAX_TRIES} THEN excluded.cc ELSE scores.cc END,
         tries = MIN(scores.tries + 1, ${MAX_TRIES + 1})
       RETURNING score, kg, updated, tries`
    )
    .bind(b.board, b.id, b.name[0], b.name[1], b.name[2], cc, b.score, kg, now)
    .first();
  if (row.tries > MAX_TRIES) return fail("tries", 429);

  const r = await db
    .prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(${AHEAD}), 0) AS ahead FROM scores WHERE day = ?5`)
    .bind(row.score, row.kg, row.updated, b.id, b.board).first();
  return json({ ok: true, rank: r.ahead + 1, total: r.total, best: { score: row.score, kg: row.kg } });
}

async function getBoard(url, env) {
  const day = url.searchParams.get("day") || "";
  const id = url.searchParams.get("id") || "";
  const cc = (url.searchParams.get("cc") || "").toUpperCase();
  if (!BOARD_RE.test(day)) return fail("day");
  if (id && !ID_RE.test(id)) return fail("id");
  if (cc && !CC_RE.test(cc)) return fail("cc");
  const db = env.DB;

  const list = cc
    ? db.prepare(`SELECT id, a, b, n, cc, score, kg FROM scores WHERE day = ?1 AND cc = ?2 ORDER BY ${ORDER} LIMIT ${TOP}`).bind(day, cc)
    : db.prepare(`SELECT id, a, b, n, cc, score, kg FROM scores WHERE day = ?1 ORDER BY ${ORDER} LIMIT ${TOP}`).bind(day);
  const [rows, count, mine] = await db.batch([
    list,
    db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(cc = ?2), 0) AS ccTotal FROM scores WHERE day = ?1").bind(day, cc),
    db.prepare("SELECT a, b, n, cc, score, kg, updated FROM scores WHERE day = ?1 AND id = ?2").bind(day, id),
  ]);
  const total = count.results[0].total;

  const out = {
    day,
    total,
    top: rows.results.map((r, i) => ({
      rank: i + 1, name: [r.a, r.b, r.n], cc: r.cc, score: r.score, kg: r.kg, me: !!id && r.id === id,
    })),
    me: null,
  };
  if (cc) out.ccTotal = count.results[0].ccTotal;

  const m = mine.results[0];
  if (m) {
    const r = await db
      .prepare(`SELECT COALESCE(SUM(${AHEAD}), 0) AS ahead, COALESCE(SUM(${AHEAD} AND cc = ?6), 0) AS ccAhead FROM scores WHERE day = ?5`)
      .bind(m.score, m.kg, m.updated, id, day, cc).first();
    out.me = { rank: r.ahead + 1, total, score: m.score, kg: m.kg, cc: m.cc, name: [m.a, m.b, m.n] };
    if (cc) out.me.countryRank = m.cc === cc ? r.ccAhead + 1 : null;
  }
  return json(out, 200, { "Cache-Control": "public, max-age=15" });
}

function sameText(x, y) { // comparison that does not stop early
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i % (y.length || 1));
  return diff === 0;
}

async function adminRemove(request, env) {
  if (!env.ADMIN_KEY) return fail("not found", 404);
  const auth = request.headers.get("Authorization") || "";
  if (!sameText(auth, `Bearer ${env.ADMIN_KEY}`)) return fail("unauthorized", 401);
  const b = await readBody(request);
  if (!b || typeof b.day !== "string" || !BOARD_RE.test(b.day)) return fail("day");
  if (!validName(b.name)) return fail("name");

  const db = env.DB;
  const match = "day = ?1 AND a = ?2 AND b = ?3 AND n = ?4";
  const args = [b.day, ...b.name];
  let removed, banned = 0;
  if (b.ban === true) {
    const res = await db.batch([
      db.prepare(`INSERT OR IGNORE INTO banned (id, at) SELECT id, ?5 FROM scores WHERE ${match}`).bind(...args, Date.now()),
      db.prepare(`DELETE FROM scores WHERE id IN (SELECT id FROM scores WHERE ${match})`).bind(...args),
    ]);
    banned = res[0].meta.changes;
    removed = res[1].meta.changes;
  } else {
    removed = (await db.prepare(`DELETE FROM scores WHERE ${match}`).bind(...args).run()).meta.changes;
  }
  return json({ ok: true, removed, banned });
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const m = request.method;
  if (m === "GET" && path === "/") return json({ ok: true, service: "fish-off board" });
  if (m === "POST" && path === "/score") return postScore(request, env);
  if (m === "POST" && path === "/cup") return postCup(request, env);
  if (m === "GET" && path === "/board") return getBoard(url, env);
  if (m === "POST" && path === "/admin/remove") return adminRemove(request, env);
  return fail("not found", 404);
}

export { postCup };

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    let res;
    if (!cors.ok) res = fail("origin", 403);
    else if (request.method === "OPTIONS") res = new Response(null, { status: 204 });
    else {
      try {
        res = await withTables(env.DB, () => route(request.clone(), env));
      } catch (err) {
        console.error(err);
        res = fail("server", 500);
      }
    }
    for (const [k, v] of Object.entries(cors.headers)) res.headers.set(k, v);
    res.headers.append("Vary", "Origin");
    return res;
  },

  // Daily cron: forget everything older than KEEP_DAYS.
  async scheduled(_controller, env) {
    const cutoff = utcDay(Date.now() - KEEP_DAYS * 86400000);
    await withTables(env.DB, () =>
      env.DB.prepare("DELETE FROM scores WHERE day < ?1 OR (day >= 'c' AND day < 'c' || ?1)").bind(cutoff).run());
  },
};

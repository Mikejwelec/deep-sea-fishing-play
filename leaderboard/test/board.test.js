import { env, reset, applyD1Migrations, createScheduledController } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { openDays, openWeek, postCup } from "../src/index.js";

const BASE = "https://board.test";
const GAME = "https://mikejwelec.github.io";
const today = () => new Date().toISOString().slice(0, 10);
const dayOffset = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const hex = (n) => n.toString(16).padStart(32, "0");

function call(path, { method = "GET", body, headers = {}, country = "AU", testEnv = env } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    init.headers["Content-Type"] = "application/json";
  }
  if (country) init.cf = { country };
  return worker.fetch(new Request(BASE + path, init), testEnv);
}

const entry = (over = {}) => ({
  day: today(), id: hex(1), name: [3, 7, 482], score: 300, kg: 12.5, casts: [[100, 50], [150]], secs: 90, ...over,
});
// Submit a score of `score` (as one fish) for device number `n`.
async function submit(n, score, kg = 1, extra = {}) {
  const { body, ...opts } = extra;
  const res = await call("/score", { ...opts, method: "POST", body: entry({ id: hex(n), score, kg, casts: [[score]], ...body }) });
  return { status: res.status, ...(await res.json()) };
}
const board = async (query, opts) => (await call("/board?" + query, opts)).json();

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("basics", () => {
  it("GET / says hello", async () => {
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "fish-off board" });
  });
  it("unknown path is 404", async () => {
    expect((await call("/nope")).status).toBe(404);
  });
});

describe("POST /score", () => {
  it("accepts a valid score and stores only the expected columns", async () => {
    const res = await call("/score", { method: "POST", body: entry(), headers: { "CF-Connecting-IP": "203.0.113.9" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rank: 1, total: 1, best: { score: 300, kg: 12.5 } });
    const { results } = await env.DB.prepare("SELECT * FROM scores").all();
    expect(results).toHaveLength(1);
    expect(Object.keys(results[0]).sort()).toEqual(
      ["a", "b", "cc", "created", "day", "id", "kg", "n", "score", "tries", "updated"]);
    expect(results[0]).toMatchObject({ day: today(), id: hex(1), a: 3, b: 7, n: 482, cc: "AU", score: 300, kg: 12.5, tries: 1 });
    expect(JSON.stringify(results)).not.toContain("203.0.113.9");
  });

  it("uses XX when the country is missing", async () => {
    await submit(1, 100, 1, { country: null });
    expect((await env.DB.prepare("SELECT cc FROM scores").first()).cc).toBe("XX");
  });

  it("keeps the better result: higher score, then higher kg", async () => {
    expect((await submit(1, 300, 5)).best).toEqual({ score: 300, kg: 5 });
    expect((await submit(1, 200, 50)).best).toEqual({ score: 300, kg: 5 }); // lower score ignored
    expect((await submit(1, 300, 4)).best).toEqual({ score: 300, kg: 5 }); // same score, lower kg ignored
    expect((await submit(1, 300, 6)).best).toEqual({ score: 300, kg: 6 }); // same score, higher kg kept
    expect((await submit(1, 400, 1)).best).toEqual({ score: 400, kg: 1 }); // higher score kept
    const row = await env.DB.prepare("SELECT score, kg, tries FROM scores").first();
    expect(row).toEqual({ score: 400, kg: 1, tries: 5 });
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM scores").first()).c).toBe(1);
  });

  it("ranks by score, then kg, then who got there first", async () => {
    expect((await submit(1, 500, 5)).rank).toBe(1);
    expect(await submit(2, 900, 1)).toMatchObject({ rank: 1, total: 2 });
    expect(await submit(3, 500, 9)).toMatchObject({ rank: 2, total: 3 }); // ties 1 on score, wins on kg
    await new Promise((r) => setTimeout(r, 5));
    expect(await submit(4, 500, 5)).toMatchObject({ rank: 4, total: 4 }); // full tie with 1, but later
    expect(await submit(1, 100, 1)).toMatchObject({ rank: 3, total: 4 }); // worse retry keeps earlier place

    const b = await board(`day=${today()}`);
    expect(b.top.map((r) => [r.rank, r.score, r.kg])).toEqual([[1, 900, 1], [2, 500, 9], [3, 500, 5], [4, 500, 5]]);
  });

  it("breaks exact ties (same score, kg and time) in a stable way", async () => {
    await env.DB.prepare(
      "INSERT INTO scores (day,id,a,b,n,cc,score,kg,tries,created,updated) VALUES (?1,?2,1,1,1,'AU',500,5,1,1000,1000),(?1,?3,2,2,2,'AU',500,5,1,1000,1000)"
    ).bind(today(), hex(2), hex(1)).run();
    const a = await board(`day=${today()}&id=${hex(1)}`);
    const b = await board(`day=${today()}&id=${hex(2)}`);
    expect([a.me.rank, b.me.rank]).toEqual([1, 2]);
    expect(a.top.map((r) => r.name[0])).toEqual([2, 1]);
  });

  it("rejects a wrong day", async () => {
    for (const day of [dayOffset(-2), dayOffset(1), "2026-1-1", "", 20261225, undefined]) {
      const res = await call("/score", { method: "POST", body: entry({ day }) });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "day" });
    }
  });

  it("accepts yesterday only in the first 15 minutes after midnight UTC", () => {
    const midnight = Date.UTC(2026, 11, 25);
    expect(openDays(midnight + 14 * 60000)).toEqual(["2026-12-25", "2026-12-24"]);
    expect(openDays(midnight + 15 * 60000)).toEqual(["2026-12-25"]);
    expect(openDays(midnight - 1)).toEqual(["2026-12-24"]);
  });

  it("rejects a score that is not the sum of the casts", async () => {
    const res = await call("/score", { method: "POST", body: entry({ score: 301 }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "sum" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM scores").first()).c).toBe(0);
  });

  it("enforces bounds", async () => {
    const eight = [1, 1, 1, 1, 1, 1, 1, 1];
    const bad = [
      ["id", { id: "ABC" }], ["id", { id: hex(1).toUpperCase().replace("1", "A") }], ["id", { id: hex(1) + "0" }],
      ["name", { name: [64, 0, 0] }], ["name", { name: [0, -1, 0] }], ["name", { name: [0, 0, 1000] }],
      ["name", { name: [0, 0] }], ["name", { name: "Bob" }], ["name", { name: [1.5, 0, 0] }],
      ["casts", { casts: [], score: 0 }], ["casts", { casts: [[1], [1], [1], [1], [1], [1]], score: 6 }],
      ["casts", { casts: [[...eight, 1]], score: 9 }], ["casts", { casts: [[0]], score: 0 }],
      ["casts", { casts: [[120001]], score: 120001 }], ["casts", { casts: [[1.5]], score: 1.5 }],
      ["casts", { casts: [["5"]], score: 5 }], ["casts", { casts: "x" }],
      ["kg", { kg: -0.1 }], ["kg", { kg: 200.1 }], ["kg", { kg: "5" }],
      ["secs", { secs: 19 }], ["secs", { secs: 86401 }], ["secs", { secs: 30.5 }],
    ];
    for (const [error, over] of bad) {
      const res = await call("/score", { method: "POST", body: entry(over) });
      expect([res.status, await res.json(), over]).toEqual([400, { ok: false, error }, over]);
    }
    expect((await call("/score", { method: "POST", body: "not json" })).status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM scores").first()).c).toBe(0);

    // Edge values that must pass: 5 casts of 8 fish, an empty cast, biggest fish, kg 0 and 200, secs 20.
    const ok = [
      { casts: [eight, eight, eight, eight, eight], score: 40, kg: 0, secs: 20 },
      { casts: [[], [120000]], score: 120000, kg: 200, secs: 86400 },
    ];
    for (const over of ok) expect((await call("/score", { method: "POST", body: entry(over) })).status).toBe(200);
  });

  it("honours MAX_FISH and MIN_SECS settings", async () => {
    const testEnv = { ...env, MAX_FISH: "10", MIN_SECS: "5" };
    expect((await call("/score", { method: "POST", testEnv, body: entry({ casts: [[11]], score: 11 }) })).status).toBe(400);
    expect((await call("/score", { method: "POST", testEnv, body: entry({ casts: [[10]], score: 10, secs: 5 }) })).status).toBe(200);
  });

  it("stops counting after 60 tries in a day", async () => {
    for (let i = 1; i <= 60; i++) expect((await submit(1, i)).status).toBe(200);
    const over = await submit(1, 5000);
    expect(over).toMatchObject({ status: 429, ok: false });
    expect(await env.DB.prepare("SELECT score, tries FROM scores").first()).toEqual({ score: 60, tries: 61 });
    expect((await submit(2, 10)).status).toBe(200); // other devices are not affected
  });

  it("shadow ban: looks fine, stores nothing", async () => {
    await submit(2, 500);
    await env.DB.prepare("INSERT INTO banned (id, at) VALUES (?, 0)").bind(hex(1)).run();
    const res = await submit(1, 9000, 3);
    expect(res).toEqual({ status: 200, ok: true, rank: 1, total: 2, best: { score: 9000, kg: 3 } });
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM scores").first()).c).toBe(1);
    expect((await board(`day=${today()}&id=${hex(1)}`)).me).toBeNull();
  });

  it("per-IP rate limit: 429 when the limiter says no, fine without a limiter", async () => {
    const keys = [];
    const limiter = (success) => ({ limit: async ({ key }) => (keys.push(key), { success }) });
    const headers = { "CF-Connecting-IP": "203.0.113.9" };
    const blocked = await call("/score", { method: "POST", body: entry(), headers, testEnv: { ...env, SCORE_LIMITER: limiter(false) } });
    expect(blocked.status).toBe(429);
    expect((await call("/score", { method: "POST", body: entry(), headers, testEnv: { ...env, SCORE_LIMITER: limiter(true) } })).status).toBe(200);
    expect(keys).toEqual(["203.0.113.9", "203.0.113.9"]);
    const { SCORE_LIMITER, ...noLimiter } = env;
    expect((await call("/score", { method: "POST", body: entry(), headers, testEnv: noLimiter })).status).toBe(200);
    const broken = { limit: async () => { throw new Error("down"); } };
    expect((await call("/score", { method: "POST", body: entry(), headers, testEnv: { ...env, SCORE_LIMITER: broken } })).status).toBe(200);
  });

  it("the real rate limit binding blocks the 31st request in a minute from one IP", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.77" };
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push((await call("/score", { method: "POST", body: entry(), headers })).status);
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
    expect(codes[30]).toBe(429);
  });
});

describe("GET /board", () => {
  beforeEach(async () => {
    await submit(1, 900, 9, { country: "AU", body: { name: [1, 1, 1] } });
    await submit(2, 800, 8, { country: "US", body: { name: [2, 2, 2] } });
    await submit(3, 700, 7, { country: "AU", body: { name: [3, 3, 3] } });
    await submit(4, 600, 6, { country: "US", body: { name: [4, 4, 4] } });
  });

  it("world board without id", async () => {
    const res = await call(`/board?day=${today()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=15");
    const b = await res.json();
    expect(b).toEqual({
      day: today(), total: 4, me: null,
      top: [
        { rank: 1, name: [1, 1, 1], cc: "AU", score: 900, kg: 9, me: false },
        { rank: 2, name: [2, 2, 2], cc: "US", score: 800, kg: 8, me: false },
        { rank: 3, name: [3, 3, 3], cc: "AU", score: 700, kg: 7, me: false },
        { rank: 4, name: [4, 4, 4], cc: "US", score: 600, kg: 6, me: false },
      ],
    });
    expect(JSON.stringify(b)).not.toContain(hex(1));
  });

  it("world board with id marks me and gives my rank", async () => {
    const b = await board(`day=${today()}&id=${hex(3)}`);
    expect(b.top.map((r) => r.me)).toEqual([false, false, true, false]);
    expect(b.me).toEqual({ rank: 3, total: 4, score: 700, kg: 7, cc: "AU", name: [3, 3, 3] });
    expect(JSON.stringify(b)).not.toContain(hex(3));
  });

  it("country board ranks within the country", async () => {
    const b = await board(`day=${today()}&cc=us&id=${hex(4)}`);
    expect(b.total).toBe(4);
    expect(b.ccTotal).toBe(2);
    expect(b.top).toEqual([
      { rank: 1, name: [2, 2, 2], cc: "US", score: 800, kg: 8, me: false },
      { rank: 2, name: [4, 4, 4], cc: "US", score: 600, kg: 6, me: true },
    ]);
    expect(b.me).toEqual({ rank: 4, total: 4, score: 600, kg: 6, cc: "US", name: [4, 4, 4], countryRank: 2 });
  });

  it("country board for a country I am not in", async () => {
    const b = await board(`day=${today()}&cc=AU&id=${hex(4)}`);
    expect(b.top.map((r) => r.me)).toEqual([false, false]);
    expect(b.me).toMatchObject({ rank: 4, countryRank: null });
  });

  it("unknown id, empty day and bad input", async () => {
    expect((await board(`day=${today()}&id=${hex(99)}`)).me).toBeNull();
    expect(await board(`day=${dayOffset(-3)}`)).toEqual({ day: dayOffset(-3), total: 0, top: [], me: null });
    expect((await call("/board")).status).toBe(400);
    expect((await call(`/board?day=${today()}&id=xyz`)).status).toBe(400);
    expect((await call(`/board?day=${today()}&cc=AUS`)).status).toBe(400);
  });

  it("returns at most 50 rows but still ranks player 60", async () => {
    await reset();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    for (let i = 1; i <= 60; i++) await submit(i, 1000 - i);
    const b = await board(`day=${today()}&id=${hex(60)}`);
    expect(b.top).toHaveLength(50);
    expect(b.total).toBe(60);
    expect(b.me.rank).toBe(60);
  });
});

describe("CORS", () => {
  it("allows the game site, with preflight", async () => {
    const pre = await call("/score", { method: "OPTIONS", headers: { Origin: GAME, "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("Access-Control-Allow-Origin")).toBe(GAME);
    expect(pre.headers.get("Access-Control-Allow-Methods")).toContain("POST");
    expect(pre.headers.get("Access-Control-Allow-Headers")).toContain("Content-Type");

    const res = await call("/score", { method: "POST", body: entry(), headers: { Origin: GAME } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(GAME);
    expect(res.headers.get("Vary")).toContain("Origin");
    const err = await call("/score", { method: "POST", body: entry({ score: 1 }), headers: { Origin: GAME } });
    expect([err.status, err.headers.get("Access-Control-Allow-Origin")]).toEqual([400, GAME]); // errors readable too
  });

  it("allows localhost and 127.0.0.1 on any port", async () => {
    for (const origin of ["http://localhost:8000", "http://localhost", "http://127.0.0.1:5173"]) {
      const res = await call(`/board?day=${today()}`, { headers: { Origin: origin } });
      expect([res.status, res.headers.get("Access-Control-Allow-Origin")]).toEqual([200, origin]);
    }
  });

  it("denies other sites", async () => {
    const origins = ["https://evil.example", "https://mikejwelec.github.io.evil.example", "http://localhost.evil.example",
      "https://localhost:8000", "http://mikejwelec.github.io", "null"];
    for (const origin of origins) {
      for (const method of ["OPTIONS", "POST", "GET"]) {
        const res = await call(method === "GET" ? `/board?day=${today()}` : "/score",
          { method, headers: { Origin: origin }, body: method === "POST" ? entry() : undefined });
        expect([origin, method, res.status, res.headers.get("Access-Control-Allow-Origin")]).toEqual([origin, method, 403, null]);
      }
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM scores").first()).c).toBe(0);
  });

  it("ALLOWED_ORIGINS can list more sites", async () => {
    const testEnv = { ...env, ALLOWED_ORIGINS: "https://a.example, https://b.example" };
    const yes = await call("/", { testEnv, headers: { Origin: "https://b.example" } });
    expect(yes.headers.get("Access-Control-Allow-Origin")).toBe("https://b.example");
    expect((await call("/", { testEnv, headers: { Origin: GAME } })).status).toBe(403);
  });
});

describe("admin", () => {
  const admin = { ...env, ADMIN_KEY: "test-key" };
  const remove = (body, key, testEnv = admin) =>
    call("/admin/remove", { method: "POST", body, testEnv, headers: key ? { Authorization: `Bearer ${key}` } : {} });

  beforeEach(async () => {
    await submit(1, 900, 9, { body: { name: [5, 5, 5] } });
    await submit(2, 800, 8, { body: { name: [6, 6, 6] } });
    // device 1 also has a row on an older day
    await env.DB.prepare("INSERT INTO scores (day,id,a,b,n,cc,score,kg,tries,created,updated) VALUES (?,?,5,5,5,'AU',10,1,1,0,0)")
      .bind(dayOffset(-1), hex(1)).run();
  });
  const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS c FROM scores").first()).c;

  it("is hidden (404) when ADMIN_KEY is not set", async () => {
    expect((await remove({ day: today(), name: [5, 5, 5] }, "test-key", env)).status).toBe(404);
    expect(await count()).toBe(3);
  });

  it("refuses a missing or wrong key", async () => {
    for (const key of [null, "wrong", "test-ke", "test-key2"]) {
      expect((await remove({ day: today(), name: [5, 5, 5] }, key)).status).toBe(401);
    }
    expect(await count()).toBe(3);
  });

  it("removes one entry for that day only", async () => {
    const res = await remove({ day: today(), name: [5, 5, 5], ban: false }, "test-key");
    expect(await res.json()).toEqual({ ok: true, removed: 1, banned: 0 });
    expect(await count()).toBe(2);
    expect((await board(`day=${today()}`)).top.map((r) => r.name)).toEqual([[6, 6, 6]]);
    expect((await submit(1, 50)).rank).toBe(2); // not banned: can play again
  });

  it("remove with ban deletes all their rows and shadow bans the device", async () => {
    const res = await remove({ day: today(), name: [5, 5, 5], ban: true }, "test-key");
    expect(await res.json()).toEqual({ ok: true, removed: 2, banned: 1 });
    expect(await count()).toBe(1);
    expect((await env.DB.prepare("SELECT id FROM banned").first()).id).toBe(hex(1));
    expect(await submit(1, 9999)).toMatchObject({ status: 200, ok: true, rank: 1 });
    expect(await count()).toBe(1);
  });

  it("rejects bad input", async () => {
    expect((await remove({ day: "today", name: [5, 5, 5] }, "test-key")).status).toBe(400);
    expect((await remove({ day: today(), name: [5, 5] }, "test-key")).status).toBe(400);
  });
});

describe("daily clean-up", () => {
  it("deletes rows older than 60 days", async () => {
    const ins = "INSERT INTO scores (day,id,a,b,n,cc,score,kg,tries,created,updated) VALUES (?,?,1,1,1,'AU',10,1,1,0,0)";
    for (const d of [-61, -60, -59, 0]) await env.DB.prepare(ins).bind(dayOffset(d), hex(1)).run();
    await worker.scheduled(createScheduledController(), env);
    const { results } = await env.DB.prepare("SELECT day FROM scores ORDER BY day").all();
    expect(results.map((r) => r.day)).toEqual([dayOffset(-60), dayOffset(-59), dayOffset(0)]);
  });
});

describe("weekend contest", () => {
  const sat = Date.UTC(2027, 0, 2, 10), week = "2027-01-02";
  const cup = async (n, kg, over = {}, now = sat) => {
    const req = new Request(BASE + "/cup", { method: "POST", body: JSON.stringify({ week, id: hex(n), name: [3, 7, 482], kg, ...over }), cf: { country: "AU" } });
    return (await postCup(req, env, now)).json();
  };

  it("is open on Saturday and Sunday, and a little after", () => {
    expect(openWeek(Date.UTC(2027, 0, 1, 23, 59))).toBe(null);
    expect(openWeek(Date.UTC(2027, 0, 2))).toBe(week);
    expect(openWeek(Date.UTC(2027, 0, 3, 23, 59))).toBe(week);
    expect(openWeek(Date.UTC(2027, 0, 4, 0, 10))).toBe(week);
    expect(openWeek(Date.UTC(2027, 0, 4, 0, 20))).toBe(null);
  });
  it("ranks by the heaviest fish and keeps each device's best", async () => {
    expect(await cup(1, 14.2)).toMatchObject({ ok: true, rank: 1, total: 1 });
    expect(await cup(2, 16.5)).toMatchObject({ ok: true, rank: 1, total: 2 });
    expect(await cup(1, 9)).toMatchObject({ ok: true, rank: 2, best: { kg: 14.2 } });
    const b = await board("day=c" + week + "&id=" + hex(1));
    expect(b.top.map((e) => e.kg)).toEqual([16.5, 14.2]);
    expect(b.me).toMatchObject({ rank: 2, kg: 14.2 });
  });
  it("stays off the daily board", async () => {
    await cup(1, 14.2);
    expect((await board("day=" + week)).total).toBe(0);
  });
  it("refuses the wrong weekend, a weekday and an impossible weight", async () => {
    expect((await cup(1, 5, { week: "2026-12-26" })).error).toBe("week");
    expect((await cup(1, 5, {}, Date.UTC(2027, 0, 6))).error).toBe("week");
    for (const kg of [0, -1, 401, "9", null]) expect((await cup(1, kg)).error).toBe("kg");
  });
  it("is reachable at /cup", async () => {
    const res = await call("/cup", { method: "POST", body: { week: "x" } });
    expect(await res.json()).toEqual({ ok: false, error: "week" });
  });
  it("is cleaned up after 60 days, and not before", async () => {
    const put = (day, n) => env.DB.prepare("INSERT INTO scores (day,id,a,b,n,cc,score,kg,tries,created,updated) VALUES (?,?,1,1,1,'AU',1,1,1,1,1)").bind(day, hex(n)).run();
    await put("c" + dayOffset(-70), 1); await put("c" + dayOffset(-10), 2); await put(dayOffset(-70), 3); await put(today(), 4);
    await worker.scheduled(createScheduledController(), env);
    const { results } = await env.DB.prepare("SELECT day FROM scores ORDER BY day").all();
    expect(results.map((r) => r.day)).toEqual([today(), "c" + dayOffset(-10)]);
  });
});

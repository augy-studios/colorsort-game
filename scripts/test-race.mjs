#!/usr/bin/env node
// Ranked online matches, with no browser and no database:
//
//   node scripts/test-race.mjs
//
// 1. api/_lib/race.js: who may join a match, and who keeps a seat.
// 2. api/run/start.js against an in-memory stand in for the Supabase REST
//    calls: solo runs are untouched (no race_id), a host opens a match, guests
//    get runs of their own on the same seed WITHOUT being told it, four
//    players at most, ten minutes to join, a seat lost in a tie is given back.
// 3. migrations/005: match plays sit outside the solo chain and boards.
// 4. That a player's log from a party race (host-clock times) is accepted by
//    the same checkGame that verifies a solo level.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_KEY = "test-key";

const { planJoin, holdsSeat, RACE_FRESH_MS, RACE_MAX_PLAYERS } = await import("../main-site/api/_lib/race.js");
const rules = await import("../main-site/js/rules.js");
const { parseSeed } = await import("../main-site/js/seed.js");
const { solve } = await import("../main-site/js/puzzle.js");
const startRun = (await import("../main-site/api/run/start.js")).default;

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
};

const KEY = (c) => `${c}`.repeat(24);
const SEED = "WE1-BXK4-M9TR";

/* ---- an in-memory uwusort_runs ---- */

let runs = [];
let beforeInsert = null; // a hook to race a second guest in
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = init.method ?? "GET";
  const reply = (data, status = 200) => ({ ok: status < 300, status, text: async () => (data === null ? "" : JSON.stringify(data)) });
  if (!u.pathname.endsWith("/uwusort_runs") && !u.pathname.includes("/rpc/")) return reply([], 404);
  if (u.pathname.includes("/rpc/")) return reply(null);
  const eq = (name) => u.searchParams.get(name)?.replace(/^eq\./, "");
  if (method === "POST") {
    const body = JSON.parse(init.body);
    if ("race_id" in body && !racesSupported) return reply({ message: "column race_id does not exist" }, 400);
    beforeInsert?.();
    const row = { id: randomUUID(), created_at: new Date().toISOString(), used: false, race_id: null, ...body };
    runs.push(row);
    return reply([row], 201);
  }
  if (method === "DELETE") {
    runs = runs.filter((r) => r.id !== eq("id"));
    return reply(null, 204);
  }
  let rows = runs;
  if (u.searchParams.has("race_id")) rows = rows.filter((r) => r.race_id === eq("race_id"));
  rows = [...rows].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return reply(rows.slice(0, Number(u.searchParams.get("limit") ?? 100)));
};
let racesSupported = true;

async function post(body) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; this.headersSent = true; } };
  await startRun({ method: "POST", body }, res);
  return { code: res.code, ...res.body };
}

/* ---- join rules ---- */

const row = (id, key, age = 0) => ({
  id, client_key: key, seed: SEED, mode: "water", difficulty: "easy", level: 1, created_at: new Date(Date.now() - age).toISOString(),
});

await test("planJoin: a new guest gets the host's seed, mode, difficulty and level", () => {
  assert.deepEqual(planJoin([row("a", KEY("a"))], KEY("b"), Date.now()), { seed: SEED, mode: "water", difficulty: "easy", level: 1 });
});

await test("planJoin: a client with a run in the match gets it back", () => {
  const rows = [row("a", KEY("a")), row("b", KEY("b"))];
  assert.equal(planJoin(rows, KEY("b"), Date.now()).existing.id, "b");
  assert.equal(planJoin(rows, KEY("a"), Date.now()).existing.id, "a");
});

await test("planJoin: no match, too old, full", () => {
  assert.throws(() => planJoin([], KEY("a"), Date.now()), { status: 404, code: "no_race" });
  assert.throws(() => planJoin([row("a", KEY("a"), RACE_FRESH_MS + 1000)], KEY("b"), Date.now()), { status: 410, code: "race_over" });
  assert.equal(planJoin([row("a", KEY("a"), RACE_FRESH_MS - 5000)], KEY("b"), Date.now()).seed, SEED);
  const full = ["a", "b", "c", "d"].map((c) => row(c, KEY(c)));
  assert.throws(() => planJoin(full, KEY("e"), Date.now()), { status: 409, code: "race_full" });
  assert.equal(planJoin(full, KEY("d"), Date.now()).existing.id, "d");
  assert.equal(RACE_MAX_PLAYERS, 4);
});

await test("holdsSeat: only the first four rows keep a seat", () => {
  const rows = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
  assert.ok(holdsSeat(rows, "d"));
  assert.ok(!holdsSeat(rows, "e"));
});

/* ---- the API ---- */

await test("a solo run sends no race_id, so it works before the migration", async () => {
  racesSupported = false;
  const r = await post({ client_key: KEY("s"), mode: "water", difficulty: "easy", level: 1 });
  racesSupported = true;
  assert.equal(r.code, 200);
  assert.ok(r.run_id && r.seed && !("race_id" in r));
  assert.ok(!("race_id" in runs.at(-1)) || runs.at(-1).race_id === null);
});

let raceId;
let hostSeed;
await test("a host opens a match: an ordinary run plus a race id", async () => {
  const r = await post({ client_key: KEY("a"), mode: "bolts", difficulty: "hard", level: 7, race: true });
  // A match is ranked by difficulty only: a level sent is ignored.
  assert.equal(r.code, 200);
  assert.match(r.race_id, /^[0-9a-f-]{36}$/);
  hostSeed = parseSeed(r.seed);
  assert.deepEqual([hostSeed.mode, hostSeed.difficulty, hostSeed.level], ["bolts", "hard", rules.MATCH_LEVEL]);
  assert.equal(runs.at(-1).level, rules.MATCH_LEVEL);
  assert.equal(runs.at(-1).race_id, r.race_id);
  raceId = r.race_id;
});

await test("without the migration a host's match fails (the client then plays unranked)", async () => {
  racesSupported = false;
  const quiet = console.error;
  console.error = () => {};
  const r = await post({ client_key: KEY("z"), race: true });
  console.error = quiet;
  racesSupported = true;
  assert.ok(r.code >= 500);
});

await test("guests get their own runs on the host's seed, and are not told it", async () => {
  const b = await post({ client_key: KEY("b"), race_id: raceId });
  assert.equal(b.code, 200);
  assert.ok(!("seed" in b), "the seed is not returned to a guest");
  const mine = runs.find((r) => r.id === b.run_id);
  assert.equal(mine.client_key, KEY("b"));
  assert.equal(mine.seed, hostSeed.text);
  assert.deepEqual([mine.mode, mine.difficulty, mine.level], ["bolts", "hard", rules.MATCH_LEVEL]);
  const again = await post({ client_key: KEY("b"), race_id: raceId });
  assert.equal(again.run_id, b.run_id, "a reload gets the same run, not a second");
  assert.equal(runs.filter((r) => r.race_id === raceId).length, 2);
});

await test("four players at most", async () => {
  assert.equal((await post({ client_key: KEY("c"), race_id: raceId })).code, 200);
  assert.equal((await post({ client_key: KEY("d"), race_id: raceId })).code, 200);
  const e = await post({ client_key: KEY("e"), race_id: raceId });
  assert.deepEqual([e.code, e.error], [409, "race_full"]);
  assert.equal(runs.filter((r) => r.race_id === raceId).length, 4);
});

await test("ten minutes to join, then it is an old level", async () => {
  runs.filter((r) => r.race_id === raceId).forEach((r) => (r.created_at = new Date(Date.now() - RACE_FRESH_MS - 1000).toISOString()));
  const late = await post({ client_key: KEY("f"), race_id: raceId });
  assert.deepEqual([late.code, late.error], [410, "race_over"]);
});

await test("bad input: no such match, bad id, race and race_id together", async () => {
  assert.equal((await post({ client_key: KEY("a"), race_id: randomUUID() })).error, "no_race");
  assert.equal((await post({ client_key: KEY("a"), race_id: "nope" })).error, "bad_race_id");
  assert.equal((await post({ client_key: KEY("a"), race_id: randomUUID(), race: true })).error, "bad_race");
  assert.equal((await post({ client_key: KEY("a"), race: "yes" })).error, "bad_race");
  assert.equal((await post({ client_key: "short", race: true })).error, "bad_client_key");
});

await test("a guest that loses the last seat in a tie gives its row back", async () => {
  const host = await post({ client_key: KEY("h"), mode: "water", difficulty: "easy", level: 1, race: true });
  for (const c of ["i", "j"]) await post({ client_key: KEY(c), race_id: host.race_id });
  // As "k" inserts, "l" and "m" slip in ahead of it: the match is over four.
  beforeInsert = () => {
    beforeInsert = null;
    const base = Date.now() - 1000;
    for (const c of ["l", "m"]) runs.push({ id: randomUUID(), client_key: KEY(c), seed: SEED, mode: "water", difficulty: "easy", level: 1, race_id: host.race_id, created_at: new Date(base).toISOString() });
  };
  const k = await post({ client_key: KEY("k"), race_id: host.race_id });
  assert.deepEqual([k.code, k.error], [409, "race_full"]);
  assert.ok(!runs.some((r) => r.client_key === KEY("k") && r.race_id === host.race_id), "its row is gone");
});

/* ---- the migration: match plays sit outside the solo chain ---- */

await test("migration 005 keeps match plays out of the solo chain and boards", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(new URL("../migrations/005_uwusort_match_plays.sql", import.meta.url), "utf8");
  const code = sql.replace(/--.*$/gm, "");
  // Idempotent: nothing is created or dropped unconditionally.
  for (const m of code.matchAll(/create (unique )?index (if not exists )?(\w+)/g)) assert.ok(m[2], `index ${m[3]} is if not exists`);
  for (const m of code.matchAll(/create (or replace )?(view|function) (\w+)/g)) assert.ok(m[1], `${m[2]} ${m[3]} is or replace`);
  assert.match(code, /add column if not exists race_id uuid/);
  assert.match(code, /drop index if exists uwusort_plays_level;/);
  assert.doesNotMatch(code, /drop (table|view|function)/);
  // Solo uniqueness is partial, match uniqueness is per match.
  assert.match(code, /uwusort_plays_level_solo[\s\S]*?where race_id is null/);
  assert.match(code, /uwusort_plays \(client_key, race_id\)\s+where race_id is not null/);
  // Every solo board ignores match plays; the match board takes only them.
  for (const view of ["best", "total", "level"]) {
    const body = code.match(new RegExp(`view uwusort_leaderboard_${view}\\b[\\s\\S]*?;`))[0];
    assert.match(body, /race_id is null/, `${view} board is solo only`);
  }
  assert.match(code.match(/view uwusort_leaderboard_match\b[\s\S]*?;/)[0], /race_id is not null/);
  // A match play is never in order and never reads the solo level.
  assert.match(code, /v_in_order := false;/);
  assert.match(code, /'race_done'/);
  // RLS on, functions service role only.
  assert.match(code, /alter table uwusort_plays enable row level security/);
  for (const fn of ["uwusort_record", "uwusort_name", "uwusort_match_skill"]) {
    assert.match(code, new RegExp(`revoke all on function ${fn}\\([^)]*\\) from public, anon, authenticated;`));
    assert.match(code, new RegExp(`grant execute on function ${fn}\\([^)]*\\) to service_role;`));
  }
});

/* ---- a party race log, verified as a solo level ---- */

await test("a party player's log (host clock) passes the solo checker", () => {
  const seed = parseSeed("WE1-BXK4-M9TR");
  // The host plays every board with the same rules, timed, one player each.
  const state = rules.createGame({ seed, timed: true, players: ["A"] });
  const log = [];
  let t = 2000;
  for (const [a, b] of solve(state.cols, state.cap, { maxNodes: 200000 })) {
    const entry = [t, rules.MOVE, a, b];
    assert.ok(rules.applyEntry(state, entry));
    log.push(entry);
    t += 1200;
  }
  assert.equal(state.phase, "over");
  const check = rules.checkGame({ seed, timed: true, players: ["Player"] }, log, state.endedAt, state.endedAt + 3000);
  assert.equal(check.reason, null);
  assert.equal(check.result.score, rules.finalScores(state)[0].score, "the server's score is the host's");
  // A log from another seed is refused, as is one that claims more time than passed.
  assert.notEqual(rules.checkGame({ seed: parseSeed("WE1-CCCC-DDDD"), timed: true, players: ["Player"] }, log, state.endedAt, null).reason, null);
  assert.equal(rules.checkGame({ seed, timed: true, players: ["Player"] }, log, state.endedAt, state.endedAt - 20000).reason, "too_long");
});

console.log(process.exitCode ? "test-race FAILED" : `test-race: ${passed} ok`);

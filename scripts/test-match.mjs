#!/usr/bin/env node
// api/match.js input checks, with the database stubbed out: size, code,
// ticket, name and settings are validated before anything is asked of it.
//
// Run: node scripts/test-match.mjs

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.SUPABASE_URL = "http://stub.test";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ url: String(url), body });
  const reply = String(url).endsWith("uwusort_match_skill") ? 0.75 : { status: "waiting", ticket: "t", size: body.p_size };
  return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
};

const API = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "api");
const handler = (await import(pathToFileURL(join(API, "match.js")).href)).default;

let failures = 0;
const check = (ok, what) => {
  if (!ok) {
    failures += 1;
    console.error(`FAIL ${what}`);
  }
};

async function post(body) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; this.headersSent = true; } };
  await handler({ method: "POST", body }, res);
  return { code: res.code, body: res.body };
}

const key = "abcdefghijklmnop1234";
const ok = { client_key: key, size: 2, code: "ABC234" };

check((await post({ ...ok, size: 1 })).body?.error === "bad_size", "size 1 refused");
check((await post({ ...ok, size: 5 })).body?.error === "bad_size", "size 5 refused");
check((await post({ ...ok, size: "x" })).body?.error === "bad_size", "size x refused");
check((await post({ ...ok, code: "a b" })).body?.error === "bad_code", "bad code refused");
check((await post({ ...ok, ticket: "nope" })).body?.error === "bad_ticket", "bad ticket refused");
check((await post({ ...ok, client_key: "short" })).body?.error === "bad_client_key", "bad client key refused");
check((await post({ ...ok, action: "dance" })).body?.error === "bad_action", "bad action refused");
check(calls.length === 0, "nothing reached the database for bad input");

const r = await post({ ...ok, size: 4, code: "abc234", name: "  <b>Ann</b>\u0007  ", settings: { mode: "Water", level: 3, "bad key": 1, x: {}, ok: true } });
check(r.body?.status === "waiting", "a good poll goes through");
const poll = calls.find((c) => c.url.endsWith("uwugames_match_poll"))?.body;
check(poll?.p_app === "colorsort" && poll.p_size === 4 && poll.p_code === "ABC234", "app, size and code passed");
check(poll?.p_skill === 0.75, "skill comes from the server");
check(poll?.p_name === "bAnn/b", `name cleaned (${poll?.p_name})`);
check(JSON.stringify(poll?.p_settings) === JSON.stringify({ mode: "Water", level: 3, ok: true }), "settings cleaned");

calls.length = 0;
await post({ ...ok, skill: 1 });
check(calls.find((c) => c.url.endsWith("uwugames_match_poll"))?.body.p_skill === 0.75, "a browser's own skill is ignored");

// Skill failing leaves the search unrated.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) =>
  String(url).endsWith("uwusort_match_skill")
    ? { ok: false, status: 404, text: async () => "missing" }
    : realFetch(url, init);
calls.length = 0;
await post(ok);
check(calls.find((c) => c.url.endsWith("uwugames_match_poll"))?.body.p_skill === null, "unrated when the skill function is missing");

if (failures) process.exit(1);
console.log("match ok");

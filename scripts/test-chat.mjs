#!/usr/bin/env node
// Live chat, without a browser: the shared filter and rate limit
// (js/chat-core.js) and the host's relay and kick list (js/chat.js).
//
// Run: node scripts/test-chat.mjs

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const JS = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "js");
const core = await import(pathToFileURL(join(JS, "chat-core.js")).href);
const chat = await import(pathToFileURL(join(JS, "chat.js")).href);

let failures = 0;
const check = (ok, what) => {
  if (!ok) {
    failures += 1;
    console.error(`FAIL ${what}`);
  }
};

/* the filter */
check(core.cleanChat("hello there") === "hello there", "plain text kept");
check(core.cleanChat("   ") === null, "blank dropped");
check(core.cleanChat(42) === null, "non-string dropped");
check([...core.cleanChat("x".repeat(500))].length === core.CHAT_MAX, "cut to the limit");
check(!/https?:|evil\.com/.test(core.cleanChat("see https://evil.com/x now")), "links masked");
check(core.cleanChat("  lots   of\nspace ") === "lots of space", "whitespace folded");

/* the rate limit: 3 in 5 seconds per sender */
const rl = core.makeRateLimit();
const ok = [0, 1, 2, 3].map((i) => rl.allow("a", 1000 + i));
check(ok.join() === "true,true,true,false", "fourth message in the window refused");
check(rl.allow("b", 1003) === true, "another sender unaffected");
check(rl.allow("a", 7000) === true, "allowed again after the window");

/* the host relay */
const sent = [];
const shown = [];
let slow = 0;
const relay = (limiter, id, from, name, raw) =>
  chat.relayChat({ limiter, id, from, name, raw, broadcast: (m) => sent.push(m), slow: () => slow++, show: (m) => shown.push(m) });
const lim = chat.makeRateLimit();
check(relay(lim, "p1", 1, "Bob", "hi") === "sent", "relayed");
check(sent[0].type === "chat" && sent[0].from === 1 && sent[0].name === "Bob" && sent[0].text === "hi", "name comes from the seat");
check(shown.length === 1, "shown on the host too");
check(relay(lim, "p1", 1, "Bob", { text: "x" }) === "dropped", "object dropped");
check(relay(lim, "p1", 1, "Bob", "   ") === "dropped", "blank dropped by the relay");
relay(lim, "p1", 1, "Bob", "two");
relay(lim, "p1", 1, "Bob", "three");
check(relay(lim, "p1", 1, "Bob", "four") === "slow" && slow === 1, "fourth refused with chatSlow");
check(sent.length === 3, "refused message never relayed");
check(relay(lim, "p2", 2, "Cy", "hello") === "sent", "other sender not limited");

/* what a guest accepts */
check(chat.cleanIncoming({ from: 1, name: "Bob", text: "hi" })?.text === "hi", "incoming accepted");
check(chat.cleanIncoming({ from: 1, name: "Bob", text: 5 }) === null, "incoming non-string dropped");
check(chat.cleanIncoming({ from: 99, name: "x".repeat(50), text: "hi" }).name.length === 20, "name cut");

/* kick: the same peer or client key is refused */
const bans = chat.makeBanList();
bans.ban("peer1", "cid1");
check(bans.has("peer1", "") && bans.has("other", "cid1") && !bans.has("peer2", "cid2"), "ban by peer and by client key");
check(bans.cids().join() === "cid1", "client keys listed for saving");
bans.ban(null, "");
check(!bans.has("", ""), "empty ids never match");

/* the hidden player id */
const pidMod = await import(pathToFileURL(join(JS, "player-id.js")).href);
const mem = (init = {}) => ({ data: { ...init }, getItem(k) { return k in this.data ? this.data[k] : null; }, setItem(k, v) { this.data[k] = String(v); }, removeItem(k) { delete this.data[k]; } });
const storeA = mem();
globalThis.localStorage = storeA;
const idA = pidMod.getPlayerId();
check(pidMod.validPlayerId(idA) === idA, "a fresh id is valid");
check(pidMod.getPlayerId() === idA && storeA.data["uwugames.playerId"] === idA, "id stable across calls and stored");
// A new module instance (a reload) with the same storage reads the same id.
const reloaded = await import(pathToFileURL(join(JS, "player-id.js")).href + "?reload=1");
check(reloaded.getPlayerId() === idA, "id stable across a reload");
globalThis.localStorage = mem({ "uwugames.playerId": "!!junk!!" });
const junkMod = await import(pathToFileURL(join(JS, "player-id.js")).href + "?junk=1");
const fixed = junkMod.getPlayerId();
check(junkMod.validPlayerId(fixed) === fixed && fixed !== "!!junk!!" && globalThis.localStorage.data["uwugames.playerId"] === fixed, "junk stored id replaced");
for (const bad of [null, undefined, 5, {}, [], "short", "x".repeat(65), "has space!!", "bad/char/here"]) {
  check(pidMod.validPlayerId(bad) === null, `invalid id rejected: ${JSON.stringify(bad)}`);
}
check(pidMod.validPlayerId("abcdefgh") === "abcdefgh" && pidMod.validPlayerId("a".repeat(64)) === "a".repeat(64), "boundary lengths accepted");

/* a banned pid is refused even with a new peer id and client key */
const pbans = chat.makeBanList();
pbans.ban("peerOld", "cidOld", idA);
check(pbans.has("peerNew", "cidNew", idA), "banned pid refused with new peer and cid");
check(!pbans.has("peerNew", "cidNew", fixed) && !pbans.has("peerNew", "cidNew", null), "other pid not refused");
check(pbans.pids().join() === idA, "pids listed for saving");

/* pending links: no seat before hello, dropped after the wait */
const timers = [];
const dropped = [];
const pend = chat.makePendingLinks({ waitMs: 10000, drop: (p) => dropped.push(p), setTimer: (fn, ms) => { const t = { fn, ms, off: false }; timers.push(t); return t; }, clearTimer: (t) => { t.off = true; } });
pend.add("p1", { cid: "c1" });
pend.add("p2", { cid: "c2" });
check(pend.has("p1") && timers[0].ms === 10000, "link held pending for 10 s");
check(pend.take("p1").metadata.cid === "c1" && timers[0].off && !pend.has("p1"), "hello takes the link and stops its timer");
timers[1].fn();
check(dropped.join() === "p2" && !pend.has("p2"), "silent link dropped");

/* bans survive a host reload with the same code */
const session = mem();
chat.writeBannedPids(session, "uwusort.bannedPids", pbans.pids());
const rehosted = chat.makeBanList();
for (const pid of chat.readBannedPids(session, "uwusort.bannedPids")) rehosted.ban(null, null, pid);
check(rehosted.has("peerX", "", idA), "ban restored after a simulated reload");
chat.clearBannedPids(session, "uwusort.bannedPids");
check(chat.readBannedPids(session, "uwusort.bannedPids").length === 0, "bans cleared for a new code");
session.setItem("uwusort.bannedPids", "not json");
check(chat.readBannedPids(session, "uwusort.bannedPids").length === 0, "junk stored bans ignored");
const many = Array.from({ length: 60 }, (_, i) => `pid-${String(i).padStart(4, "0")}-xxxx`);
chat.writeBannedPids(session, "uwusort.bannedPids", many);
check(JSON.parse(session.data["uwusort.bannedPids"]).length === 50, "stored bans capped at 50");

/* seats: a returning guest keeps its own seat, a third device never takes one */
const seats = [{ cid: "h" }, { cid: "c1", pid: "pid-aaaa-1111" }, { cid: "c2", pid: "pid-bbbb-2222" }, { cid: "c3" }];
check(chat.findSeat(seats, "c1", "pid-aaaa-1111") === 1, "same client and player id: own seat");
check(chat.findSeat(seats, "zz", "pid-bbbb-2222") === 2, "same player id on a new client key: own seat");
check(chat.findSeat(seats, "c1", "pid-other-9999") === -1, "known client key, other player id: not seated");
check(chat.findSeat(seats, "c1", undefined) === -1, "no player id while the seat has one: a different player");
check(chat.findSeat(seats, "c3", "pid-cccc-3333") === 3, "seat restored without a player id is claimed by its client key");
check(chat.findSeat(seats, "h", "pid-hhhh-0000") === -1, "the host's seat is never claimed");
check(chat.findSeat(seats, "", "") === -1, "nothing to match on");

/* a saved party reopens for 15 minutes only */
check(chat.partyFresh(1000, 1000 + 60000) === true, "a party saved a minute ago reopens");
check(chat.partyFresh(1000, 1000 + 15 * 60 * 1000) === false, "a party saved 15 minutes ago does not");
check(chat.partyFresh(undefined) === false && chat.partyFresh("x") === false, "no timestamp: not reopened");
check(chat.partyFresh(5000, 1000) === false, "a timestamp from the future is not trusted");

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("test-chat: ok");

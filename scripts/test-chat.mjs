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

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("test-chat: ok");

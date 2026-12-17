// Live chat for party games and online matches. Peer to peer only: a guest
// sends its text to the host over the game's own connection, the host cleans
// it, rate limits it and relays it to everyone. Nothing is sent to or kept on
// a server, and everything is gone when the party ends.
//
// This file has two halves. The first (relayChat, makeBanList, cleanIncoming)
// has no DOM and is what scripts/test-chat.mjs runs. The second is the panel,
// which only touches the page once initChat() is called. The word filter and
// the limits live in chat-core.js, shared by every uwugames app.
//
// Messages (the same {type} style as the rest of party.js):
//   guest to host   { type: "chat", text }
//   host to guests  { type: "chat", from, name, text }   from: seat index
//   host to sender  { type: "chatSlow" }
//   host to a guest { type: "kicked" }
// Names always come from the host's own player list, never from a message.

import { validPlayerId } from "./player-id.js";
import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, makeRateLimit, setChatEnabled } from "./chat-core.js";

export { makeRateLimit };

/* ---- host side, no DOM ---- */

// Who the host refuses for the rest of the session: peer ids, client keys and
// hidden player ids (js/player-id.js). A player id is never shown or relayed.
export function makeBanList() {
  const peers = new Set();
  const cids = new Set();
  const pids = new Set();
  return {
    ban(peer, cid, pid) {
      if (peer) peers.add(peer);
      if (cid) cids.add(cid);
      if (pid) pids.add(pid);
    },
    has(peer, cid, pid) {
      return Boolean((peer && peers.has(peer)) || (cid && cids.has(cid)) || (pid && pids.has(pid)));
    },
    cids: () => [...cids],
    pids: () => [...pids],
  };
}

// Banned player ids survive a host reload that re-hosts the same code: kept
// in sessionStorage as a JSON array of at most BANNED_PIDS_MAX, newest last.
export const BANNED_PIDS_MAX = 50;

export function readBannedPids(storage, key) {
  try {
    const list = JSON.parse(storage.getItem(key) ?? "[]");
    return Array.isArray(list) ? list.map(validPlayerId).filter(Boolean).slice(-BANNED_PIDS_MAX) : [];
  } catch {
    return [];
  }
}

export function writeBannedPids(storage, key, pids) {
  try {
    storage.setItem(key, JSON.stringify(pids.slice(-BANNED_PIDS_MAX)));
  } catch {
    // Not kept across a reload.
  }
}

export function clearBannedPids(storage, key) {
  try {
    storage.removeItem(key);
  } catch {
    // Nothing kept.
  }
}

// A saved party older than this is not reopened by a reload.
export const PARTY_TTL_MS = 15 * 60 * 1000;
export function partyFresh(at, now = Date.now()) {
  return Number.isFinite(at) && now - at >= 0 && now - at < PARTY_TTL_MS;
}

// The seat a returning guest owns (seat 0 is the host): the same player id,
// else the same client key unless the seat knows a different player id. -1
// when none, so a newcomer never takes over another player's seat.
export function findSeat(seats, cid, pid) {
  return seats.findIndex(
    (s, i) => i > 0 && ((pid && s.pid === pid) || (cid && s.cid === cid && (!s.pid || s.pid === pid)))
  );
}

// Links that have connected but not yet said hello. A guest takes no seat and
// shows in no list until its hello passes the ban check; one that never says
// hello is dropped after `waitMs`. Timers are injectable for the tests.
export function makePendingLinks({ waitMs = 10000, drop, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const map = new Map();
  return {
    add(peer, metadata) {
      this.remove(peer);
      map.set(peer, { metadata, timer: setTimer(() => {
        map.delete(peer);
        drop(peer);
      }, waitMs) });
    },
    // The entry for `peer`, removed and its timer stopped; null if none.
    take(peer) {
      const entry = map.get(peer);
      if (!entry) return null;
      clearTimer(entry.timer);
      map.delete(peer);
      return entry;
    },
    remove(peer) {
      this.take(peer);
    },
    has: (peer) => map.has(peer),
    clear() {
      for (const peer of [...map.keys()]) this.remove(peer);
    },
  };
}

// One message from `id` (a guest's peer id, or "host") at seat `from`.
// Returns "sent", "dropped" (not a clean string) or "slow" (rate limited).
export function relayChat({ limiter, id, from, name, raw, broadcast, slow, show }) {
  if (typeof raw !== "string") return "dropped";
  const text = cleanChat(raw);
  if (text === null) return "dropped";
  if (!limiter.allow(id)) {
    slow();
    return "slow";
  }
  const message = { type: "chat", from, name, text };
  broadcast(message);
  show(message);
  return "sent";
}

// A relayed message as a guest receives it: checked before it is shown.
export function cleanIncoming(m) {
  if (!m || typeof m !== "object") return null;
  const text = cleanChat(m.text);
  if (text === null) return null;
  const name = typeof m.name === "string" ? m.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 20) : "";
  const from = Number.isInteger(m.from) && m.from >= 0 && m.from < 16 ? m.from : -1;
  return { from, name: name || "Player", text };
}

/* ---- the panel ---- */

const $ = (id) => document.getElementById(id);

let hooks = { send() {} };
let lines = []; // { from, name, text } or { system: text }
let names = [];
let self = -1;
let active = false; // in a session, on the party view
let open = false;
let unread = 0;
const muted = new Set();

const enabled = () => chatEnabled();

function atBottom(log) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 24;
}

function visible(line) {
  return line.system !== undefined || line.from === self || !muted.has(line.name);
}

function renderLog() {
  const log = $("chatLog");
  if (!log) return;
  const stick = atBottom(log);
  log.replaceChildren(
    ...lines.filter(visible).map((line) => {
      const li = document.createElement("li");
      if (line.system !== undefined) {
        li.className = "chat-line sys";
        li.textContent = line.system;
      } else {
        li.className = `chat-line${line.from === self ? " own" : ""}`;
        const who = document.createElement("strong");
        who.textContent = `${line.name}: `;
        li.append(who, document.createTextNode(line.text));
      }
      return li;
    })
  );
  if (stick) log.scrollTop = log.scrollHeight;
}

function renderPlayers() {
  const box = $("chatPlayers");
  if (!box) return;
  const others = [...new Set(names.filter((n, i) => i !== self && n))];
  box.replaceChildren(
    ...others.map((n) => {
      const b = document.createElement("button");
      const off = muted.has(n);
      b.type = "button";
      b.className = "chat-mute";
      b.setAttribute("aria-pressed", String(off));
      b.textContent = `${off ? "Unmute" : "Mute"} ${n}`;
      b.addEventListener("click", () => {
        if (muted.has(n)) muted.delete(n);
        else muted.add(n);
        renderPlayers();
        renderLog();
      });
      return b;
    })
  );
  box.hidden = !others.length;
}

function renderBadge() {
  const badge = $("chatBadge");
  if (!badge) return;
  badge.hidden = unread === 0 || open;
  badge.textContent = unread > 9 ? "9+" : String(unread);
  $("chatBtn").setAttribute("aria-label", unread && !open ? `Chat, ${unread} unread` : "Chat");
}

function sync() {
  const root = $("chat");
  if (!root) return;
  const show = active && enabled();
  root.hidden = !show;
  if (!show && open) setOpen(false);
}

function setOpen(on) {
  open = on;
  $("chatPanel").hidden = !on;
  $("chatBtn").setAttribute("aria-expanded", String(on));
  if (on) {
    unread = 0;
    $("chatLog").scrollTop = $("chatLog").scrollHeight;
    $("chatInput").focus({ preventScroll: true });
  }
  renderBadge();
}

function push(line) {
  lines.push(line);
  if (lines.length > CHAT_KEEP) lines = lines.slice(-CHAT_KEEP);
  if (visible(line) && !open && line.from !== self && line.system === undefined && enabled()) unread += 1;
  renderLog();
  renderBadge();
}

/* ---- what the game calls ---- */

// Whether a session is on and chat belongs on screen.
export function setActive(on) {
  if (active === on) return;
  active = on;
  sync();
}

// Names by seat, and this device's own seat.
export function setPlayers(list, you) {
  const next = list.map((n) => String(n ?? ""));
  if (you === self && next.length === names.length && next.every((n, i) => n === names[i])) return;
  names = next;
  self = you;
  renderPlayers();
}

// A message to show: a relayed one on the host, or one from the host on a guest.
export function receive(message) {
  if (!enabled()) return;
  const clean = cleanIncoming(message);
  if (clean) push(clean);
}

export function system(text) {
  if (!enabled()) return;
  push({ system: text });
}

// Session over: nothing is kept.
export function reset() {
  lines = [];
  names = [];
  self = -1;
  unread = 0;
  muted.clear();
  active = false;
  renderLog();
  renderPlayers();
  renderBadge();
  sync();
}

export function initChat({ send }) {
  hooks = { send };
  const quick = $("chatQuick");
  for (const q of QUICK_CHAT) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chat-chip";
    b.textContent = q;
    b.addEventListener("click", () => hooks.send(q));
    quick.append(b);
  }
  const input = $("chatInput");
  input.maxLength = CHAT_MAX;
  const count = $("chatCount");
  const counter = () => {
    const n = [...input.value].length;
    count.hidden = n < CHAT_MAX - 30;
    count.textContent = `${CHAT_MAX - n}`;
  };
  input.addEventListener("input", counter);
  // Typing here never reaches the game's shortcuts.
  input.addEventListener("keydown", (e) => e.stopPropagation());
  input.addEventListener("keyup", (e) => e.stopPropagation());
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = cleanChat(input.value);
    input.value = "";
    counter();
    if (text) hooks.send(text);
  });
  $("chatBtn").addEventListener("click", () => setOpen(!open));
  $("chatCloseBtn").addEventListener("click", () => setOpen(false));
  $("chatOffBtn").addEventListener("click", () => {
    setChatEnabled(false);
    document.dispatchEvent(new CustomEvent("uwugames:chat"));
  });
  document.addEventListener("uwugames:chat", sync);
  counter();
  sync();
}

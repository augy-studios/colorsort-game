// Party games: two to four players, each on their own device. One device hosts and shows a code, a link and a QR code; the
// others join with any of them. The host picks how to play:
//
//   Race        everyone gets the same level on their own board; the first
//               to solve it wins, and the rest finish for their place
//   Take turns  one board, one move each; finishing a column keeps the turn
//
// Pairing is js/p2p.js, per docs/STUN-p2p-spec.md, the way uwuPromptr's
// remote pairs: PeerJS's public broker introduces the devices, then they talk
// directly. A guest that cannot reach the host that way retries once through
// a Cloudflare TURN relay (docs/CFTURN-p2p-spec.md). Same wifi, or a hotspot
// from the other device, is still the most reliable.
//
// The host is authoritative. Its device runs every board with js/rules.js
// and sends each guest a full snapshot on every change and 20 times a
// second. A hidden nut is sent as hidden until it is uncovered, and the seed
// only once the game is over, so a guest cannot read the level out of a
// snapshot. Guests send what they want to do; the host applies it if the
// rules allow.
//
// Party scores never go on the leaderboard, except in online matches in the
// race format (see "ranked online matches" below): there the server deals the
// level and every player's own log is verified as a solo level.

import {
  CODE_LENGTH,
  Guest,
  Host,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
  generateCode,
  getRelayIceServers,
  isRelayed,
  isValidCode,
  normaliseCode,
} from "./p2p.js";
import { qrToSvg } from "./qr.js";
import * as chat from "./chat.js";
import { clearBannedPids, findSeat, partyFresh, makeBanList, makePendingLinks, makeRateLimit, readBannedPids, relayChat, writeBannedPids } from "./chat.js";
import { validPlayerId } from "./player-id.js";
import { chatEnabled, cleanChat } from "./chat-core.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { api, clientKey as apiClientKey } from "./api.js";
import { enqueue } from "./queue.js";
import {
  DIFFICULTIES,
  EXTRA,
  HINT,
  JOIN,
  LEAVE,
  MATCH_LEVEL,
  MAX_LEVEL,
  MODES,
  MOVE,
  RESTART,
  UNDO,
  applyEntry,
  cleanDifficulty,
  cleanLevel,
  cleanMode,
  createGame,
  finalScores,
  isStuck,
  levelShape,
  liveScore,
} from "./rules.js";
import { HIDDEN_FLAG, isHiddenUnit, moveCount, runLength, solve } from "./puzzle.js";
import { COLOURS } from "./palette.js";
import { newSeed, parseSeed } from "./seed.js";
import { REPLAY_VERSION, cleanReplay, cleanText } from "./replay-format.js";
import { shareReplay } from "./replay.js";
import { getSettings } from "./settings.js";
import { celebrate } from "./confetti.js";
import { copyText, currentView, escapeHtml, formatTime, showView, store } from "./ui.js";

const MAX_PLAYERS = 4;
// Online matches: the host waits this long for the others, and a guest keeps
// trying a host that has not reached the broker yet for this long.
const MATCH_WAIT_MS = 30000;
const JOIN_RETRY_MS = 2000;
const JOIN_GIVE_UP_MS = 20000;
// A guest that loses the host keeps trying the same code for this long, after
// 1.5s, 3s, then every 5s. No state for HOST_STALE_MS counts as a lost host.
const REJOIN_WINDOW_MS = 120000;
const REJOIN_DELAYS = [1500, 3000, 5000];
const HOST_STALE_MS = 6000;
const HOST_CODE_KEY = "uwusort.hostCode";
const LAST_CODE_KEY = "uwusort.lastCode";
const CLIENT_ID_KEY = "uwusort.clientId";
// sessionStorage: the code that last needed the relay (see join).
const RELAY_KEY = "uwusort.relayCode";
// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;
// The host's party, in this tab only: a reload carries on with it.
const PARTY_KEY = "uwusort.party";
// sessionStorage: banned hidden player ids, kept with the party (cap 50).
const BANNED_PIDS_KEY = "uwusort.bannedPids";
// A guest that connects must say hello within this long or is dropped.
const HELLO_WAIT_MS = 10000;
// sessionStorage: the ranked match whose result this tab already sent.
const SENT_KEY = "uwusort.rankedSent";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// An online match, in this tab only: role, code, size, players, settings and
// when it was last seen. A reload reopens it as an ordinary party (the host
// under the same code, the guests joining it again) for this long after.
const ONLINE_KEY = "uwusort.onlineMatch";
const ONLINE_FRESH_MS = 15 * 60 * 1000;
const STALE_MS = 2000;
const SILENT_GUEST_MS = 6000;
const MASKED = HIDDEN_FLAG + 15;
const FORMATS = ["race", "turns"];
const ACTS = { move: MOVE, undo: UNDO, hint: HINT, extra: EXTRA, restart: RESTART };

const $ = (id) => document.getElementById(id);

// innerHTML only when it changed: the host redraws 20 times a second, and a
// button replaced between a press and its release would never be clicked.
const shown = new WeakMap();
function setHtml(el, html) {
  if (shown.get(el) === html) return;
  shown.set(el, html);
  el.innerHTML = html;
}

let board = null;
let replayer = null;
let role = null; // "host", "guest" or null

/* ---- shared ---- */

function clientId() {
  let id = store.get(CLIENT_ID_KEY);
  if (!/^[A-Za-z0-9]{12}$/.test(id ?? "")) {
    const abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => abc[b % abc.length]).join("");
    store.set(CLIENT_ID_KEY, id);
  }
  return id;
}

const joinLink = (code) => `${location.origin}/join?id=${code}`;

const STATUS_TEXT = {
  idle: "",
  connecting: "Connecting.",
  waiting: "Waiting for players. Joining works best on the same wifi, or on a hotspot from this device.",
  connected: "Connected.",
  dropped: "The connection dropped. Reconnecting.",
  unreachable:
    "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.",
};

function renderStatus(detail) {
  if (reopenNote && role === "host" && (detail.status === "waiting" || detail.status === "connected")) {
    $("partyStatus").textContent = reopenNote;
    $("partyStatus").classList.remove("error");
    return;
  }
  if (rejoin && detail.status !== "connected" && detail.status !== "idle") {
    $("partyStatus").textContent = "Host disconnected. Reconnecting.";
    $("partyStatus").classList.remove("error");
    return;
  }
  let text = detail.status === "error" ? detail.message : STATUS_TEXT[detail.status] ?? "";
  if (detail.relay && detail.status === "connecting") text = "Trying another route.";
  if (detail.relay && detail.status === "connected" && viaRelay) text = "Connected via relay.";
  $("partyStatus").textContent = text;
  $("partyStatus").classList.toggle("error", detail.status === "error" || detail.status === "unreachable");
  const failed = detail.status === "error" || detail.status === "unreachable";
  $("matchAgainBtn").hidden = !(match && failed);
  syncChat();
  if (detail.status === "connected" || detail.status === "waiting") wakeLock(true);
  if (detail.status === "idle") wakeLock(false);
}

// Keeps the screen on while in a party: a phone that sleeps drops out.
let lock = null;
async function wakeLock(on) {
  try {
    if (on && !lock && document.visibilityState === "visible") {
      lock = await navigator.wakeLock?.request("screen");
      lock?.addEventListener?.("release", () => (lock = null));
    } else if (!on && lock) {
      await lock.release();
      lock = null;
    }
  } catch {
    lock = null;
  }
}

function showPanel(name) {
  for (const p of ["partyChoose", "partyLobby", "partyGame", "partyOver"]) $(p).hidden = p !== name;
}

/* ---- drawing a snapshot, on both ends ---- */

let drawn = { game: -1, seq: -1, pulse: -1 };
let picked = null; // this device's picked-up column
let snapNow = null;
let lastReplay = null;

function boardView(snap, extra = {}) {
  const b = snap.board;
  return {
    mode: b.mode,
    cap: b.cap,
    palette: b.palette,
    cols: b.cols,
    selected: picked,
    liftCount: picked === null ? 0 : runLength(b.cols[picked] ?? []),
    hint: b.hint,
    target: null,
    interactive: b.interactive,
    symbols: getSettings().symbols,
    ...extra,
  };
}

// Draws only while the party is on screen: a snapshot arriving while
// somebody watches the replay must not pull them away from it.
function renderParty(snap) {
  snapNow = snap;
  if (snap.phase === "over") lastReplay = snap.replay ? cleanReplay(snap.replay) : null;
  cheer(snap);
  if (snap.phase === "over") maybeSubmit(snap);
  chat.setPlayers(snap.players.map((p) => p.name), snap.you);
  syncChat();
  if (currentView() !== "party") return;
  const host = role === "host";
  renderRank(snap);
  document.querySelectorAll("#party .host-only").forEach((el) => (el.hidden = !host));
  document.querySelectorAll("#party .guest-only").forEach((el) => (el.hidden = host));
  const race = snap.options.format === "race";

  const players = snap.players
    .map((p, i) => {
      const bits = [];
      if (i === snap.you) bits.push("you");
      if (i === 0) bits.push("host");
      if (!p.connected) bits.push("away");
      const turn = snap.phase === "game" && !race && i === snap.current;
      const stat =
        snap.phase === "lobby"
          ? ""
          : race
            ? p.finished !== null
              ? `solved in ${formatTime(p.finished)} · ${p.score}`
              : `${p.done}/${snap.colours} done · ${p.score}`
            : `${p.score} · ${p.moves} moves`;
      const kick = host && i > 0 ? `<button class="kick-btn" type="button" data-kick="${i}" aria-label="Remove ${escapeHtml(p.name)}">Remove</button>` : "";
      return `<li class="${turn ? "turn" : ""}${p.connected ? "" : " away"}"><span class="pl-name">${escapeHtml(p.name)}${
        bits.length ? ` <small>(${bits.join(", ")})</small>` : ""
      }</span><span class="pl-score">${stat}</span>${kick}</li>`;
    })
    .join("");

  if (snap.phase === "lobby") {
    showPanel("partyLobby");
    setHtml($("lobbyPlayers"), players);
    $("lobbyCount").textContent = `${snap.players.length} of ${match ? match.size : H?.size ?? MAX_PLAYERS} players`;
    renderFound($("lobbyMatch"), Boolean(match));
    if (!match && host && H?.online) {
      // Reopened after a reload: an ordinary party under the match's code.
      $("lobbyMatch").hidden = false;
      setHtml(
        $("lobbyMatch"),
        `<p class="field-label">Online match</p><p class="field-note">Reopened your online match: players can rejoin with code ${escapeHtml(H.code)}.</p>`
      );
    }
    $("newCodeBtn").hidden = Boolean(match) || Boolean(H?.online);
    const o = snap.options;
    const press = (id, attr, value) =>
      document.querySelectorAll(`#${id} [data-${attr}]`).forEach((el) => {
        const on = el.dataset[attr.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] === String(value);
        el.classList.toggle("active", on);
        el.setAttribute("aria-pressed", String(on));
        el.disabled = !host;
      });
    press("pFormat", "format", o.format);
    press("pMode", "p-mode", o.mode);
    press("pDifficulty", "difficulty", o.difficulty);
    // An online match is ranked by difficulty only: no level to pick or see.
    const online = snap.rank !== null;
    $("pLevelLabel").hidden = online;
    $("pLevelRow").hidden = online;
    $("pLevel").value = String(o.level);
    $("pLevel").disabled = !host;
    $("pLevelDown").disabled = !host || o.level <= 1;
    $("pLevelUp").disabled = !host;
    const shape = levelShape(o.mode, o.difficulty, o.level);
    const m = MODES[o.mode];
    $("lobbySummary").textContent =
      `${race ? "Race" : "Take turns"}: ${m.label}, ${DIFFICULTIES[o.difficulty].label}, ${online ? "" : `level ${o.level}, `}` +
      `${shape.colours} colours in ${shape.colours + shape.empties} ${m.columns}.`;
    $("partyStartBtn").disabled = snap.players.length < 2 || Boolean(H?.starting);
    $("partyStartNote").textContent = snap.players.length < 2 ? "Waiting for at least one more player." : "";
    return;
  }

  if (snap.phase === "game") {
    showPanel("partyGame");
    const remount = $("partyStage") !== board.host.parentElement;
    if (remount) $("partyStage").append(board.host);
    board.onPick = onBoardPick;
    board.onDrop = onBoardDrop;
    board.onDragStart = onBoardDragStart;
    if (!snap.board.interactive) picked = null;
    if (remount || drawn.game !== snap.game) {
      picked = null;
      board.setup(boardView(snap));
      drawn = { game: snap.game, seq: snap.board.last?.seq ?? -1, pulse: snap.board.pulse?.seq ?? -1 };
    } else {
      const last = snap.board.last;
      const change = last && last.seq !== drawn.seq ? { a: last.a, b: last.b, n: last.n } : null;
      if (last) drawn.seq = last.seq;
      board.render(boardView(snap), change);
    }
    if (snap.board.pulse && snap.board.pulse.seq !== drawn.pulse) {
      drawn.pulse = snap.board.pulse.seq;
      board.pulse([snap.board.pulse.col], snap.board.pulse.kind);
    }
    setHtml($("partyPlayers"), players);
    const mine = snap.board.interactive;
    $("partyTurn").textContent = race
      ? snap.players[snap.you]?.finished !== null
        ? "Solved. Waiting for the others."
        : "Race: solve it first."
      : mine
        ? "Your turn."
        : `${snap.players[snap.current]?.name ?? ""}'s turn.`;
    $("partyTurn").classList.toggle("mine", mine);
    $("partyCaption").textContent = snap.caption;
    $("pUndo").disabled = !mine;
    $("pHint").disabled = !mine;
    $("pExtra").disabled = !mine || snap.board.extra;
    $("pExtraLabel").textContent = `Extra ${MODES[snap.board.mode].column}`;
    return;
  }

  showPanel("partyOver");
  const results = snap.results ?? [];
  $("partyStandings").innerHTML = results
    .map(
      (r, i) =>
        `<li class="${i === 0 ? "lead" : ""}"><span>${i + 1}. ${escapeHtml(r.name)}${r.index === snap.you ? " <small>(you)</small>" : ""}</span><span>${
          race ? (r.finished !== null ? `solved in ${formatTime(r.finished)}, ` : `${r.done} done, `) : ""
        }${r.score} points</span></li>`
    )
    .join("");
  $("partyOverTitle").textContent = results.length ? `${results[0].name} wins` : "Game over";
  $("partySeed").textContent = snap.replay?.seed ?? "";
  $("partySeedNote").hidden = snap.rank !== null; // the seed spells out the level
}

// Confetti once per game, when this player solves it in a race or the shared
// board is solved in take turns. Only for a game seen being played on this
// device, so reloading or rejoining a finished party does not set it off, and
// not for a game the host ended before it was solved.
let cheerSeen = -1;
let cheered = -1;
function cheer(snap) {
  if (snap.phase === "game") cheerSeen = snap.game;
  if (cheerSeen !== snap.game || cheered === snap.game) return;
  const race = snap.options.format === "race";
  let solved = false;
  if (snap.phase === "game") solved = race && snap.players[snap.you]?.finished != null;
  else if (snap.phase === "over") {
    const results = snap.results ?? [];
    solved = race
      ? results.find((r) => r.index === snap.you)?.finished != null
      : snap.colours > 0 && results.reduce((n, r) => n + r.done, 0) >= snap.colours;
  }
  if (!solved) return;
  cheered = snap.game;
  if (currentView() === "party") celebrate();
}

/* ---- ranked online matches ---- */

// Each player's own result goes on the leaderboard. The match is played on
// the host's device, but every device records its own solo level: the host
// opened a run on the server and each guest has a run of its own on the same
// seed (POST /api/run/start). At the end the host's replay holds every log;
// a device sends its own, with its run, through the usual queue, and the
// server checks it as it checks any solo level.
let myRun = null; // a guest's run: { raceId, runId, state: "joining"|"ready"|"failed", message }
let rankNote = null; // { raceId, text }: what happened to this device's result
let pendingPlay = null;

function submittedRace() {
  try {
    return sessionStorage.getItem(SENT_KEY);
  } catch {
    return null;
  }
}

function markSubmitted(raceId) {
  try {
    sessionStorage.setItem(SENT_KEY, raceId);
  } catch {
    // A reload may try again; the server takes a level once.
  }
}

// A guest asks for its own run in the host's match, once per match, as the
// game starts, and again after a reload (the server gives the same one back).
async function ensureRun(raceId) {
  if (myRun?.raceId === raceId) return;
  const run = { raceId, runId: null, state: "joining", message: "" };
  myRun = run;
  for (let tries = 0; tries < 3 && myRun === run; tries++) {
    try {
      const r = await api.startRun({ race_id: raceId });
      if (myRun !== run) return;
      if (UUID.test(r?.run_id ?? "")) {
        run.runId = r.run_id;
        run.state = "ready";
        return;
      }
    } catch (err) {
      // The server saying no is final; a slow or absent one is tried again.
      if (err?.status >= 400 && err?.status < 500 && err.status !== 429) {
        run.state = "failed";
        run.message = err.message || "";
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (myRun === run && run.state !== "ready") run.state = "failed";
}

function rankLine(snap) {
  if (!snap.rank) return "";
  if (rankNote && rankNote.raceId === snap.raceId && snap.phase === "over") return rankNote.text;
  if (snap.rank === "unranked") {
    if (snap.options.format === "turns") return "Unranked: taking turns is not scored.";
    return snap.phase === "lobby" ? "" : "Unranked: the ranked match could not be opened.";
  }
  if (snap.phase === "lobby") return "Ranked: each player's own result goes on the leaderboard.";
  if (role === "guest" && myRun?.raceId === snap.raceId && myRun.state === "failed") {
    return "Unranked for you: your ranked run could not be opened.";
  }
  return "Ranked: your result goes on the leaderboard when you solve it.";
}

function renderRank(snap) {
  const text = rankLine(snap);
  document.querySelectorAll("#party .party-rank").forEach((el) => {
    el.hidden = !text;
    el.textContent = text;
  });
}

// At the end, sends this device's own finished level, once.
function maybeSubmit(snap) {
  if (snap.rank !== "ranked" || !snap.raceId || !lastReplay) return;
  if (submittedRace() === snap.raceId) return;
  if (role === "guest" && myRun?.raceId === snap.raceId && myRun.state === "joining") return; // not yet
  const runId = role === "host" ? H?.ranked?.runId : myRun?.raceId === snap.raceId ? myRun.runId : null;
  const mine = (snap.results ?? []).find((r) => r.index === snap.you);
  const log = lastReplay.logs[snap.you];
  markSubmitted(snap.raceId);
  if (!runId || mine?.finished == null || !log || lastReplay.kind !== "race") {
    rankNote = {
      raceId: snap.raceId,
      text: mine?.finished == null ? "Not recorded: you did not solve the level." : "Not recorded: this device's ranked run could not be opened.",
    };
    renderRank(snap);
    return;
  }
  const s = getSettings();
  const playId = crypto.randomUUID();
  rankNote = { raceId: snap.raceId, text: "Sending your result." };
  pendingPlay = { playId, raceId: snap.raceId };
  enqueue({
    play_id: playId,
    seed: lastReplay.seed,
    run_id: runId,
    log,
    duration_ms: mine.finished,
    at: lastReplay.at,
    name: s.auto_submit && s.name ? s.name : null,
  });
  renderRank(snap);
}

function onRecorded(detail) {
  if (!pendingPlay || detail.playId !== pendingPlay.playId) return;
  const r = detail.result ?? {};
  rankNote = {
    raceId: pendingPlay.raceId,
    text: r.name
      ? `Recorded on the leaderboard as ${r.name}: ${r.score} points.`
      : `Recorded: ${r.score} points. Save a name in Settings to be listed on the boards next time.`,
  };
  if (snapNow) renderRank(snapNow);
}

function onRefused(detail) {
  if (!pendingPlay || detail.playId !== pendingPlay.playId || detail.nameOnly) return;
  rankNote = { raceId: pendingPlay.raceId, text: `Not recorded: ${detail.message || detail.code}` };
  if (snapNow) renderRank(snapNow);
}

/* ---- picking and moving, on this device ---- */

function canLift(cols, cap, i) {
  if (!runLength(cols[i] ?? [])) return false;
  for (let b = 0; b < cols.length; b++) if (moveCount(cols, cap, i, b)) return true;
  return false;
}

function act(message) {
  if (role === "host") hostAct(0, message);
  else guest?.send({ type: "act", ...message });
}

function redraw() {
  if (snapNow?.phase === "game") board.render(boardView(snapNow));
}

function onBoardPick(i) {
  const b = snapNow?.board;
  if (!b?.interactive) return;
  if (i === null || picked === i) {
    picked = null;
    redraw();
    return;
  }
  if (picked === null) {
    if (canLift(b.cols, b.cap, i)) picked = i;
    else board.pulse([i], "bad");
    redraw();
    return;
  }
  if (moveCount(b.cols, b.cap, picked, i)) {
    act({ act: "move", a: picked, b: i });
    picked = null;
    return;
  }
  picked = canLift(b.cols, b.cap, i) ? i : null;
  if (picked === null) board.pulse([i], "bad");
  redraw();
}

function onBoardDragStart(a) {
  const b = snapNow?.board;
  if (b?.interactive && canLift(b.cols, b.cap, a)) {
    picked = a;
    redraw();
  }
}

function onBoardDrop(a, target) {
  const b = snapNow?.board;
  if (!b?.interactive) return;
  if (target !== null && moveCount(b.cols, b.cap, a, target)) act({ act: "move", a, b: target });
  else if (target !== null) board.pulse([target], "bad");
  picked = null;
  redraw();
}

/* ---- host ---- */

let hostConn = null;
let H = null; // the host's party
let retriedTaken = false;
let reopenUntil = 0; // after a reload: keep trying for the same code until then
let reopenNote = ""; // shown while a reopened party waits
let resumedParty = false; // this load is reopening a saved party
let hostTimers = [];

function freshParty() {
  const s = getSettings();
  return {
    code: null,
    seats: [{ cid: clientId(), name: s.name ?? "Host", peer: null, connected: true, heard: 0 }],
    options: { format: "race", mode: s.mode, difficulty: s.difficulty, level: 1 },
    phase: "lobby",
    game: null,
    count: 0,
    caption: "",
    replay: null,
    seq: 0,
    banned: makeBanList(),
  };
}

const isRace = () => H.options.format === "race";
const gameTime = () => Date.now() - H.game.startEpoch;

// The board state player p plays on.
const stateOf = (p) => (isRace() ? H.game.states[p] : H.game.states[0]);
const logOf = (p) => (isRace() ? H.game.logs[p] : H.game.logs[0]);

function newGame(dealt = null) {
  const o = H.options;
  const seed = dealt ?? newSeed(o.mode, o.difficulty, o.level);
  const names = H.seats.map((s) => s.name);
  const race = o.format === "race";
  const states = race
    ? names.map((n) => createGame({ seed, timed: true, players: [n] }))
    : [createGame({ seed, timed: false, players: names, turns: true })];
  return {
    seed,
    states,
    logs: states.map(() => []),
    startEpoch: Date.now(),
    at: new Date().toISOString(),
    last: states.map(() => null),
    hint: states.map(() => null),
    pulse: states.map(() => null),
    finished: names.map(() => null),
  };
}

function readOnlineMatch() {
  try {
    const raw = sessionStorage.getItem(ONLINE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    const fresh = d && Number.isFinite(d.at) && Date.now() - d.at < ONLINE_FRESH_MS;
    if (!fresh || !isValidCode(d.code) || (d.role !== "host" && d.role !== "guest")) {
      clearOnlineMatch();
      return null;
    }
    return d;
  } catch {
    return null;
  }
}

function writeOnlineMatch(d) {
  try {
    sessionStorage.setItem(ONLINE_KEY, JSON.stringify({ ...d, at: Date.now() }));
  } catch {
    // Not kept across a reload.
  }
}

function clearOnlineMatch() {
  try {
    sessionStorage.removeItem(ONLINE_KEY);
  } catch {
    // Nothing kept.
  }
}

function saveParty() {
  if (!H) return;
  const g = H.game;
  const data = {
    code: H.code,
    seats: H.seats.map((s) => ({ cid: s.cid, name: s.name })),
    options: H.options,
    phase: H.phase,
    count: H.count,
    game: g && { seed: g.seed.text, logs: g.logs, startEpoch: g.startEpoch, at: g.at },
    replay: H.replay,
    online: H.online === true,
    size: H.size ?? null,
    ranked: H.ranked ?? null,
    banned: H.banned.cids(),
    at: Date.now(),
  };
  // Seen now: an online match stays reopenable while it is in use.
  if (H.online && role === "host") {
    writeOnlineMatch({ role: "host", code: H.code, size: H.size ?? MAX_PLAYERS, players: H.seats.map((s) => s.name), settings: H.options });
  }
  try {
    sessionStorage.setItem(PARTY_KEY, JSON.stringify(data));
  } catch {
    // Not kept across a reload.
  }
}

function cleanOptions(o) {
  return {
    format: FORMATS.includes(o?.format) ? o.format : "race",
    mode: cleanMode(o?.mode),
    difficulty: cleanDifficulty(o?.difficulty),
    level: cleanLevel(o?.level),
  };
}

function loadParty() {
  try {
    const data = JSON.parse(sessionStorage.getItem(PARTY_KEY) ?? "null");
    if (!data || !isValidCode(data.code) || !Array.isArray(data.seats) || !data.seats.length) return null;
    const party = freshParty();
    party.code = data.code;
    party.online = data.online === true;
    party.ranked = UUID.test(data.ranked?.raceId ?? "") && UUID.test(data.ranked?.runId ?? "") ? { raceId: data.ranked.raceId, runId: data.ranked.runId } : null;
    party.size = Number.isInteger(data.size) ? Math.min(MAX_PLAYERS, Math.max(2, data.size)) : null;
    for (const pid of readBannedPids(sessionStorage, BANNED_PIDS_KEY)) party.banned.ban(null, null, pid);
    for (const cid of Array.isArray(data.banned) ? data.banned.slice(0, 16) : []) party.banned.ban(null, String(cid).slice(0, 32));
    party.seats = data.seats.slice(0, MAX_PLAYERS).map((s, i) => ({ cid: String(s.cid), name: cleanText(s.name, 20) || `Player ${i + 1}`, peer: null, connected: i === 0, heard: 0 }));
    party.options = cleanOptions(data.options);
    party.count = Number(data.count) || 0;
    party.replay = data.replay ? cleanReplay(data.replay) : null;
    const seed = data.game ? parseSeed(data.game.seed) : null;
    party.phase = seed && (data.phase === "game" || (data.phase === "over" && party.replay)) ? data.phase : "lobby";
    if (party.phase === "game") {
      H = party;
      const g = newGame();
      g.seed = seed;
      const names = party.seats.map((s) => s.name);
      g.states = isRace()
        ? names.map((n) => createGame({ seed, timed: true, players: [n] }))
        : [createGame({ seed, timed: false, players: names, turns: true })];
      g.logs = g.states.map(() => []);
      g.startEpoch = Number(data.game.startEpoch) || Date.now();
      g.at = data.game.at;
      party.game = g;
      (data.game.logs ?? []).forEach((log, k) => {
        for (const entry of Array.isArray(log) ? log : []) {
          if (applyEntry(g.states[k], entry)) g.logs[k].push(entry);
        }
        if (isRace() && g.states[k]?.phase === "over") g.finished[k] = g.states[k].endedAt;
      });
      // Guests are away until they reconnect.
      if (!isRace()) party.seats.forEach((_, i) => i > 0 && logEntry(0, [gameTime(), LEAVE, i]));
    }
    return party;
  } catch {
    return null;
  }
}

function logEntry(k, entry) {
  const events = applyEntry(H.game.states[k], entry);
  if (events) H.game.logs[k].push(entry);
  return events ?? [];
}

// Hidden units go out as hidden, whatever colour they are.
const masked = (cols) => cols.map((col) => col.map((u) => (isHiddenUnit(u) ? MASKED : u)));

function snapshot(you) {
  const g = H.game;
  const race = isRace();
  const k = race ? you : 0;
  const state = g?.states[k];
  const players = H.seats.map((s, i) => {
    const st = g ? (race ? g.states[i] : g.states[0]) : null;
    const p = st ? (race ? 0 : i) : 0;
    return {
      name: s.name,
      connected: s.connected,
      score: st ? liveScore(st, p) : 0,
      moves: st ? st.players[p]?.moves ?? 0 : 0,
      done: st ? st.players.reduce((n, x) => n + x.completed, 0) : 0,
      finished: g && race ? g.finished[i] : null,
    };
  });
  const playing = H.phase === "game" && state && state.phase === "play";
  return {
    type: "state",
    v: PROTOCOL_VERSION,
    phase: H.phase,
    game: H.count,
    you,
    players,
    options: H.options,
    colours: state?.colours ?? 0,
    current: state && !race ? state.current : -1,
    board: state
      ? {
          mode: state.setup.seed.mode,
          cap: state.cap,
          palette: state.palette,
          cols: masked(state.cols),
          extra: state.extra,
          last: g.last[k],
          hint: g.hint[k] && (race || g.hint[k].p === you) ? { a: g.hint[k].a, b: g.hint[k].b } : null,
          pulse: g.pulse[k],
          interactive: Boolean(playing && (race ? g.finished[you] === null : state.current === you) && H.seats[you]?.connected !== false),
        }
      : null,
    caption: H.caption,
    results: H.phase === "over" ? results() : null,
    replay: H.phase === "over" ? H.replay : null,
    // Online matches only: whether each player's own result is recorded.
    rank: !H.online ? null : H.phase === "lobby" ? (isRace() ? "ranked" : "unranked") : H.ranked ? "ranked" : "unranked",
    raceId: H.online && H.phase !== "lobby" && H.ranked ? H.ranked.raceId : null,
  };
}

function results() {
  const g = H.game;
  if (!g) return [];
  if (isRace()) {
    return H.seats
      .map((s, i) => {
        const [r] = finalScores(g.states[i]);
        return { index: i, name: s.name, score: r.score, moves: r.moves, done: r.completed, finished: g.finished[i] };
      })
      .sort((a, b) => (a.finished ?? Infinity) - (b.finished ?? Infinity) || b.done - a.done || b.score - a.score);
  }
  return finalScores(g.states[0])
    .map((r, i) => ({ index: i, name: r.name, score: r.score, moves: r.moves, done: r.completed, finished: null }))
    .sort((a, b) => b.score - a.score);
}

function broadcast() {
  if (!H) return;
  if (role === "host") renderParty(snapshot(0));
  H.seats.forEach((s, i) => {
    if (i > 0 && s.peer) hostConn?.send(snapshot(i), s.peer);
  });
}

function endGame() {
  const g = H.game;
  H.phase = "over";
  H.replay = {
    v: REPLAY_VERSION,
    kind: isRace() ? "race" : "turns",
    seed: g.seed.text,
    timed: isRace(),
    players: H.seats.map((s) => s.name),
    logs: g.logs,
    at: g.at,
  };
  H.caption = "";
  saveParty();
  broadcast();
}

function hostAct(p, message) {
  const g = H?.game;
  if (H?.phase !== "game") return;
  const code = ACTS[message.act];
  if (code === undefined) return;
  const race = isRace();
  const k = race ? p : 0;
  const state = g.states[k];
  if (!state || state.phase !== "play") return;
  if (!race && state.current !== p) return;
  const t = Math.max(state.lastT, gameTime());
  const entry = code === MOVE ? [t, MOVE, message.a, message.b] : [t, code];
  if (code === MOVE && !(Number.isInteger(message.a) && Number.isInteger(message.b))) return;
  const events = applyEntry(state, entry);
  if (!events) {
    g.pulse[k] = { seq: ++H.seq, col: Number.isInteger(message.b) ? message.b : 0, kind: "bad" };
    broadcast();
    return;
  }
  g.logs[k].push(entry);
  const name = H.seats[p]?.name ?? "";
  const m = MODES[g.seed.mode];
  const e = events[0];
  g.hint[k] = null;
  if (e.type === "move") {
    g.last[k] = { seq: ++H.seq, a: e.a, b: e.b, n: e.n };
    if (e.completed) g.pulse[k] = { seq: ++H.seq, col: e.b, kind: "done" };
    if (!race) H.caption = `${name}: ${m.column} ${e.a + 1} to ${e.b + 1}${e.completed ? `, ${m.column} finished` : ""}.`;
  } else if (e.type === "undo") {
    g.last[k] = { seq: ++H.seq, a: e.b, b: e.a, n: e.n };
    if (!race) H.caption = `${name} took a move back.`;
  } else if (e.type === "restart") {
    g.last[k] = null;
    if (!race) H.caption = `${name} started the level again.`;
  } else if (e.type === "hint") {
    const plan = solve(state.cols, state.cap, { maxNodes: 120000 });
    if (plan?.length) g.hint[k] = { p, a: plan[0][0], b: plan[0][1] };
    if (!race) H.caption = `${name} asked for a hint.`;
  } else if (e.type === "extra") {
    if (!race) H.caption = `${name} opened the extra ${m.column}.`;
  }
  if (race && state.phase === "over") {
    g.finished[p] = state.endedAt;
    const place = g.finished.filter((f) => f !== null).length;
    H.caption = `${name} solved it${place === 1 ? " first" : ""}, in ${formatTime(state.endedAt)}.`;
    const left = H.seats.some((s, i) => s.connected && g.finished[i] === null);
    if (!left) endGame();
  } else if (!race && state.phase === "over") {
    endGame();
  } else if (!race && isStuck(state)) {
    H.caption += " No moves left: undo something.";
  }
  saveParty();
  broadcast();
}

function hostTick() {
  if (!H) return;
  const now = Date.now();
  // Guests heard from nothing for a while have gone, whatever PeerJS says.
  H.seats.forEach((s, i) => {
    if (i > 0 && s.peer && s.heard && now - s.heard > SILENT_GUEST_MS) {
      const link = hostConn?.links.get(s.peer);
      if (link) hostConn.drop(link);
      guestGone(s.peer);
    }
  });
}

function seatOf(peer) {
  return H.seats.findIndex((s, i) => i > 0 && s.peer === peer);
}

// Refuses a guest: told, then dropped a moment later so the message arrives.
function refuseGuest(peer, type) {
  hostConn.send({ type }, peer);
  const link = hostConn.links.get(peer);
  setTimeout(() => link && hostConn.drop(link), 300);
}

// A link just opened. It is held, with no seat, until its hello (which carries
// the hidden player id) has passed the ban check. Only the peer id and client
// key from the connect metadata can be checked now.
function guestJoined(peer, metadata) {
  const cid = typeof metadata?.cid === "string" ? metadata.cid.slice(0, 32) : "";
  if (H.banned.has(peer, cid)) {
    refuseGuest(peer, "kicked");
    return;
  }
  pendingLinks.add(peer, metadata);
}

// The guest's hello arrived: now it may take (or retake) a seat.
function seatGuest(peer, metadata, pid) {
  const cid = typeof metadata?.cid === "string" ? metadata.cid.slice(0, 32) : "";
  const name = cleanText(metadata?.name, 20);
  if (H.banned.has(peer, cid, pid)) {
    refuseGuest(peer, "kicked");
    return;
  }
  const i = findSeat(H.seats, cid, pid);
  if (i > 0) {
    H.seats[i].peer = peer;
    H.seats[i].pid = pid;
    H.seats[i].connected = true;
    H.seats[i].heard = Date.now();
    if (H.phase === "game" && !isRace()) logEntry(0, [gameTime(), JOIN, i]);
  } else if (H.phase === "lobby" && H.seats.length < (H.online && H.size ? H.size : MAX_PLAYERS)) {
    H.seats.push({ cid, pid, name: name || `Player ${H.seats.length + 1}`, peer, connected: true, heard: Date.now() });
  } else {
    hostConn.send({ type: H.phase === "lobby" ? "full" : "started" }, peer);
    const link = hostConn.links.get(peer);
    setTimeout(() => link && hostConn.drop(link), 300);
    return;
  }
  saveParty();
  broadcast();
  if (autoStartTimer && H.phase === "lobby" && H.seats.length >= (match?.size ?? MAX_PLAYERS)) hostStartGame();
}

/* ---- chat and removing players, on the host ---- */

const limiter = makeRateLimit();

// Links waiting for their hello; one that stays silent is dropped.
const pendingLinks = makePendingLinks({
  waitMs: HELLO_WAIT_MS,
  drop: (peer) => {
    const link = hostConn?.links.get(peer);
    if (link) hostConn.drop(link);
  },
});

// A message from seat i (0 is the host's own), cleaned and relayed to all.
function hostChat(i, raw) {
  const seat = H?.seats[i];
  if (!seat) return;
  const peer = seat.peer;
  relayChat({
    limiter,
    id: i === 0 ? "host" : peer,
    from: i,
    name: seat.name,
    raw,
    broadcast: (m) => hostConn?.send(m),
    slow: () => (i === 0 ? chat.system("Slow down a little.") : hostConn?.send({ type: "chatSlow" }, peer)),
    show: (m) => chat.receive(m),
  });
}

// The host removes a guest: told, dropped, the seat freed, and the same peer
// and client key refused until the party ends.
function hostKick(i) {
  const seat = H?.seats[i];
  if (role !== "host" || !seat || i < 1) return;
  if (!confirm(`Remove ${seat.name}?`)) return;
  // The list may have changed while the question was open.
  if (H.seats.indexOf(seat) < 1) return;
  const peer = seat.peer;
  H.banned.ban(peer, seat.cid, seat.pid);
  if (seat.pid) writeBannedPids(sessionStorage, BANNED_PIDS_KEY, H.banned.pids());
  if (peer) {
    hostConn?.send({ type: "kicked" }, peer);
    const link = hostConn?.links.get(peer);
    setTimeout(() => link && hostConn.drop(link), 300);
    limiter.forget(peer);
    guestGone(peer);
  } else {
    // Away already: only its seat to free.
    H.seats.splice(H.seats.indexOf(seat), 1);
    saveParty();
    broadcast();
  }
  chat.system(`${seat.name} was removed`);
}

function guestGone(peer) {
  const i = seatOf(peer);
  if (i < 0) return;
  const seat = H.seats[i];
  seat.peer = null;
  seat.connected = false;
  if (H.phase === "lobby") H.seats.splice(i, 1);
  else if (H.phase === "game") {
    if (!isRace()) {
      const events = logEntry(0, [gameTime(), LEAVE, i]);
      if (events.some((e) => e.type === "over")) endGame();
    } else if (!H.seats.some((s, k) => s.connected && H.game.finished[k] === null)) endGame();
  }
  saveParty();
  broadcast();
}

function hostMessage({ message, from }) {
  const i = seatOf(from);
  if (i > 0) H.seats[i].heard = Date.now();
  switch (message.type) {
    case "hello": {
      const waiting = pendingLinks.take(from);
      if (message.v !== PROTOCOL_VERSION) {
        hostConn.send({ type: "reload" }, from);
        if (waiting) {
          const link = hostConn.links.get(from);
          setTimeout(() => link && hostConn.drop(link), 300);
        }
        break;
      }
      // Only a link that was waiting for its hello is seated; the pid is read
      // here and kept on the seat, never relayed, shown or logged.
      if (waiting) seatGuest(from, waiting.metadata, validPlayerId(message.pid));
      const k = seatOf(from);
      if (k > 0) hostConn.send(snapshot(k), from);
      break;
    }
    case "act":
      if (i > 0 && typeof message.act === "string") hostAct(i, { act: message.act, a: message.a, b: message.b });
      break;
    case "chat":
      if (i > 0) hostChat(i, message.text);
      break;
    case "bye":
      pendingLinks.remove(from);
      guestGone(from);
      break;
    default:
      // ping, and anything unknown, which is never thrown on.
      break;
  }
}

// `onlineCode`: an online match hosts under exactly the code the matchmaker
// gave out, and leaves the stored personal host code alone.
async function startHosting(onlineCode) {
  if (hostConn) return;
  role = "host";
  if (typeof onlineCode === "string") {
    H = freshParty();
    H.code = onlineCode;
    H.online = true;
    H.options.level = MATCH_LEVEL;
    H.size = match?.size ?? null;
    clearBannedPids(sessionStorage, BANNED_PIDS_KEY);
  }
  if (!H) {
    // Re-hosting the same code after a reload keeps its bans (loadParty
    // restores them); a brand-new party starts with none.
    H = loadParty();
    if (!H) {
      H = freshParty();
      clearBannedPids(sessionStorage, BANNED_PIDS_KEY);
    }
  }
  if (!H.online) {
    const stored = store.get(HOST_CODE_KEY);
    H.code ??= isValidCode(stored) ? stored : generateCode();
    store.set(HOST_CODE_KEY, H.code);
  }
  showCode(H.code);
  if (resumedParty && !H.online) reopenNote = `Reopened your game. Players can rejoin with code ${H.code}.`;
  resumedParty = false;
  saveParty();
  broadcast();

  hostConn = new Host({ maxGuests: MAX_PLAYERS - 1 });
  hostConn.addEventListener("status", ({ detail }) => {
    // Just after a reload the broker may still hold the old registration.
    if (detail.taken && Date.now() < reopenUntil) {
      stopHosting();
      setTimeout(() => role === "host" && H && !hostConn && startHosting(), JOIN_RETRY_MS);
      return;
    }
    if (detail.taken && H?.online) {
      matchFailed(detail.message);
      return;
    }
    if (detail.taken && !retriedTaken) {
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    renderStatus(detail);
  });
  hostConn.addEventListener("join", ({ detail }) => guestJoined(detail.id, detail.metadata));
  hostConn.addEventListener("leave", ({ detail }) => {
    pendingLinks.remove(detail.id);
    guestGone(detail.id);
  });
  hostConn.addEventListener("message", ({ detail }) => hostMessage(detail));
  hostTimers = [setInterval(hostTick, 500), setInterval(broadcast, 50)];
  if (H.online && H.phase === "lobby" && typeof onlineCode === "string") {
    autoStartTimer = setTimeout(autoStartExpired, MATCH_WAIT_MS);
  }

  try {
    await hostConn.start(H.code);
  } catch {
    if (H?.online) matchFailed("Could not load pairing. Check your connection.");
    else renderStatus({ status: "error", message: "Could not load pairing. Check your connection." });
  }
}

function stopHosting(linger = false) {
  pendingLinks.clear();
  clearTimeout(autoStartTimer);
  autoStartTimer = null;
  hostTimers.forEach(clearInterval);
  hostTimers = [];
  hostConn?.close({ linger });
  hostConn = null;
}

async function restartWithFreshCode() {
  reopenNote = "";
  stopHosting();
  store.remove(HOST_CODE_KEY);
  if (H) H.code = null;
  if (H) H.banned = makeBanList();
  clearBannedPids(sessionStorage, BANNED_PIDS_KEY);
  await startHosting();
}

function showCode(code) {
  const link = joinLink(code);
  $("partyCode").textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
  $("partyLink").textContent = link.replace(/^https?:\/\//, "");
  $("partyLink").href = link;
  $("partyQr").innerHTML = qrToSvg(link);
}

async function hostStartGame() {
  if (!H || H.phase === "game" || H.seats.length < 2 || H.starting) return;
  clearTimeout(autoStartTimer);
  autoStartTimer = null;
  // An online match in the race format is ranked: the server deals the level
  // and opens a run for the host, and each guest gets its own run on it. If
  // that cannot be done (offline, migration 004 not applied) the match is
  // played unranked on a level dealt here.
  let dealt = null;
  let ranked = null;
  const mine = H;
  if (H.online && isRace()) {
    mine.starting = true;
    try {
      const o = H.options;
      const r = await api.startRun({ mode: o.mode, difficulty: o.difficulty, race: true });
      dealt = parseSeed(r.seed);
      if (dealt && UUID.test(r.race_id ?? "") && UUID.test(r.run_id ?? "")) ranked = { raceId: r.race_id, runId: r.run_id };
      else dealt = null;
    } catch {
      dealt = null;
    }
    mine.starting = false;
    if (H !== mine || H.phase === "game" || H.seats.length < 2) return; // left, or changed, meanwhile
  }
  H.ranked = ranked;
  H.game = newGame(dealt);
  H.count += 1;
  H.phase = "game";
  H.caption = isRace() ? "Go." : `${H.seats[0].name} goes first.`;
  H.replay = null;
  saveParty();
  broadcast();
}

// Back to the lobby with the same players, for another game.
function hostAgain() {
  if (!H) return;
  H.seats = H.seats.filter((s, i) => i === 0 || s.connected);
  H.phase = "lobby";
  H.game = null;
  H.ranked = null;
  if (isRace() && !H.online) H.options.level = Math.min(MAX_LEVEL, H.options.level + 1);
  saveParty();
  broadcast();
}

let endArmed = 0;
function hostEnd() {
  if (H?.phase !== "game") return;
  if (Date.now() - endArmed > 3000) {
    endArmed = Date.now();
    $("partyEndLabel").textContent = "Tap again to end";
    setTimeout(() => ($("partyEndLabel").textContent = "End game"), 3000);
    return;
  }
  $("partyEndLabel").textContent = "End game";
  endGame();
}

let leaveArmed = 0;
function hostLeave() {
  if (H?.phase === "game" && Date.now() - leaveArmed > 3000) {
    leaveArmed = Date.now();
    $("partyLeaveLabel").textContent = "Tap again to end the party";
    setTimeout(() => ($("partyLeaveLabel").textContent = "Leave"), 3000);
    return;
  }
  hostConn?.send({ type: "bye" });
  reopenNote = "";
  stopHosting(true);
  H = null;
  role = null;
  match = null;
  chat.reset();
  clearOnlineMatch();
  clearBannedPids(sessionStorage, BANNED_PIDS_KEY);
  try {
    sessionStorage.removeItem(PARTY_KEY);
  } catch {
    // Nothing kept.
  }
  wakeLock(false);
  showChoose();
}

/* ---- guest ---- */

let guest = null;
let guestCode = "";
let lastHeard = 0;
let staleTimer = null;
let rejoin = null; // { since, n, timer } while the host is being retried
let lastSeen = 0;

const int = (v, lo, hi, fallback = lo) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);

// A snapshot is input from another device: checked before it is drawn.
function cleanSnapshot(m) {
  if (m.phase !== "lobby" && m.phase !== "game" && m.phase !== "over") return null;
  if (!Array.isArray(m.players) || !m.players.length || m.players.length > MAX_PLAYERS) return null;
  const players = m.players.map((p, i) => ({
    name: cleanText(p?.name, 20) || `Player ${i + 1}`,
    connected: p?.connected === true,
    score: Math.max(0, Math.floor(Number(p?.score) || 0)),
    moves: Math.max(0, Math.floor(Number(p?.moves) || 0)),
    done: Math.max(0, Math.floor(Number(p?.done) || 0)),
    finished: Number.isInteger(p?.finished) && p.finished >= 0 ? p.finished : null,
  }));
  const options = cleanOptions(m.options);
  const snap = {
    phase: m.phase,
    game: int(m.game, 0, 1e6),
    you: int(m.you, 0, players.length - 1),
    players,
    options,
    colours: int(m.colours, 0, 16),
    current: int(m.current, -1, players.length - 1, -1),
    caption: cleanText(m.caption, 160),
    rank: m.rank === "ranked" || m.rank === "unranked" ? m.rank : null,
    raceId: typeof m.raceId === "string" && UUID.test(m.raceId) ? m.raceId : null,
    board: null,
    results: null,
    replay: null,
  };
  if (m.phase === "game") {
    const b = m.board;
    const shape = levelShape(options.mode, options.difficulty, options.level);
    if (!b || !Array.isArray(b.cols) || b.cols.length > shape.colours + shape.empties + 1) return null;
    const cols = b.cols.map((col) =>
      (Array.isArray(col) ? col.slice(0, shape.cap) : []).map((u) => (Number.isInteger(u) && ((u >= 0 && u < shape.colours) || u === MASKED) ? u : MASKED))
    );
    const palette = Array.isArray(b.palette) ? b.palette.slice(0, 16).map((c) => int(c, 0, COLOURS.length - 1)) : [];
    if (palette.length !== shape.colours) return null;
    const pair = (x) => (x && Number.isInteger(x.a) && Number.isInteger(x.b) && x.a >= 0 && x.b >= 0 && x.a < cols.length && x.b < cols.length ? x : null);
    const last = pair(b.last);
    snap.board = {
      mode: options.mode,
      cap: shape.cap,
      palette,
      cols,
      extra: b.extra === true,
      last: last && Number.isInteger(b.last.seq) ? { seq: b.last.seq, a: last.a, b: last.b, n: int(b.last.n, 1, shape.cap, 1) } : null,
      hint: pair(b.hint) ? { a: b.hint.a, b: b.hint.b } : null,
      pulse:
        b.pulse && Number.isInteger(b.pulse.seq) && (b.pulse.kind === "bad" || b.pulse.kind === "done")
          ? { seq: b.pulse.seq, col: int(b.pulse.col, 0, cols.length - 1), kind: b.pulse.kind }
          : null,
      interactive: b.interactive === true,
    };
  }
  if (m.phase === "over") {
    snap.replay = cleanReplay(m.replay);
    snap.results = Array.isArray(m.results)
      ? m.results.slice(0, MAX_PLAYERS).map((r) => {
          const index = int(r?.index, 0, players.length - 1);
          return {
            index,
            name: players[index]?.name ?? "Player",
            score: Math.max(0, Math.floor(Number(r?.score) || 0)),
            moves: Math.max(0, Math.floor(Number(r?.moves) || 0)),
            done: Math.max(0, Math.floor(Number(r?.done) || 0)),
            finished: Number.isInteger(r?.finished) && r.finished >= 0 ? r.finished : null,
          };
        })
      : [];
  }
  return snap;
}

// Joining follows docs/CFTURN-p2p-spec.md: a direct, STUN only attempt first,
// and if that reports unreachable, one more attempt through the Cloudflare
// relay. The guest stays "connecting" across the switch. A relay that cannot
// be had (switched off, rate limited, offline) ends in the same unreachable
// message as the STUN only build.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let viaRelay = false;
let prefetch = null;
let prefetchTimer = null;

// sessionStorage: the code that last needed the relay, so a reconnect in this
// tab goes straight to it instead of failing the direct path for 15 seconds.
const session = {
  set(value) {
    try {
      sessionStorage.setItem(RELAY_KEY, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  get() {
    try {
      return sessionStorage.getItem(RELAY_KEY);
    } catch {
      return null;
    }
  },
  remove() {
    try {
      sessionStorage.removeItem(RELAY_KEY);
    } catch {
      // Nothing to forget.
    }
  },
};

// `forceRelay` skips the direct attempt, for testing from the console.
async function join(input, { forceRelay = false } = {}) {
  const code = normaliseCode(input);
  if (!isValidCode(code)) {
    renderStatus({ status: "error", message: `A code is ${CODE_LENGTH} characters.` });
    return;
  }
  guestCode = code;
  role = "guest";

  if (!$("partyChoose").hidden) $("partyStatus").textContent = "Connecting.";
  // Skip the direct attempt if this code needed the relay last time.
  await attempt(forceRelay || session.get() === code ? "relay" : "direct");
}

async function attempt(next) {
  const id = ++attemptId;
  const code = guestCode;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    if (!$("partyChoose").hidden) renderStatus({ status: "connecting", relay: true });
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      if (rejoin) nextRejoin();
      else renderStatus({ status: "unreachable", relay: true });
      return;
    }
  }

  guest = new Guest();
  const mine = guest;
  guest.addEventListener("status", ({ detail }) => {
    if (guest !== mine) return;
    onGuestStatus(mine, { ...detail, relay: mode === "relay" });
  });
  guest.addEventListener("message", ({ detail: { message } }) => {
    if (guest !== mine) return;
    lastHeard = Date.now();
    if (message.type === "state") {
      const snap = cleanSnapshot(message);
      if (snap) {
        if (snap.rank === "ranked" && snap.raceId && snap.phase !== "lobby") ensureRun(snap.raceId);
        renderParty(snap);
        // Seen now: the match stays reopenable while it is in use.
        if (match && Date.now() - lastSeen > 10000) {
          lastSeen = Date.now();
          writeOnlineMatch({ role: "guest", code: guestCode, size: match.size, players: match.players, settings: match.settings });
        }
      }
    } else if (message.type === "full") {
      haltGuest(mine);
      clearOnlineMatch();
      renderStatus({ status: "error", message: "This game is full." });
    } else if (message.type === "started") {
      haltGuest(mine);
      clearOnlineMatch();
      renderStatus({ status: "error", message: "That game has already started. Join when it is back in the lobby." });
    } else if (message.type === "host-reload") startRejoin(mine);
    else if (message.type === "bye") onHostLeft();
    else if (message.type === "chat") chat.receive(message);
    else if (message.type === "chatSlow") chat.system("Slow down a little.");
    else if (message.type === "kicked") onKicked();
    else if (message.type === "reload") {
      haltGuest(mine);
      renderStatus({ status: "error", message: "The host is on a newer version. Reload this page to join." });
    }
  });

  if (mode === "direct" && !$("partyChoose").hidden) $("partyStatus").textContent = "Connecting.";
  const name = match ? cleanText(getSettings().name, 20) : cleanText($("joinName").value, 20) || getSettings().name || "";
  try {
    await guest.connect(code, { cid: clientId(), name }, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, code);
  } catch {
    if (guest !== mine) return;
    if (rejoin) nextRejoin();
    else renderStatus({ status: "error", message: "Could not load pairing. Check your connection." });
  }
  clearInterval(staleTimer);
  staleTimer = setInterval(() => {
    if (guest?.status !== "connected") return;
    guest.send({ type: "ping" });
    const quiet = Date.now() - lastHeard;
    $("partyStale").hidden = quiet < STALE_MS;
    // No state for a while: the host is gone, whatever the link says.
    if (quiet > HOST_STALE_MS) startRejoin(guest);
  }, 1000);
}

function onGuestStatus(mine, detail) {
  if (mine.halted) return;
  if (detail.status === "connected") {
    rejoin = null;
    lastHeard = Date.now();
  }
  if (detail.status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === mine && mine.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (detail.status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  // Rejoining: a missing host has not re-registered yet, so keep trying.
  if (rejoin && (detail.status === "error" || detail.status === "unreachable")) {
    nextRejoin();
    return;
  }
  if (rejoin && detail.status === "dropped") {
    startRejoin(mine);
    return;
  }

  // An online match: the host may not have reached the broker yet.
  if (detail.status === "error" && detail.type === "peer-unavailable" && joinRetry) {
    if (Date.now() - joinRetry.since < JOIN_GIVE_UP_MS) {
      const token = joinRetry;
      $("partyStatus").textContent = "Waiting for the host.";
      $("partyStatus").classList.remove("error");
      setTimeout(() => {
        if (joinRetry === token && role === "guest" && guest === mine) join(guestCode);
      }, JOIN_RETRY_MS);
      return;
    }
    joinRetry = null;
  }

  renderStatus(detail);
  // A reload that could not rejoin: the normal error, and nothing to retry.
  if (resumedGuest && (detail.status === "error" || detail.status === "unreachable")) {
    resumedGuest = false;
    clearOnlineMatch();
  }
  if (detail.status === "connected") {
    resumedGuest = false;
    joinRetry = null;
    prefetch = null;
    if (detail.relay) session.set(guestCode);
    else session.remove();
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    if (detail.relay) {
      isRelayed(mine.link).then((yes) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = yes;
        renderStatus({ status: "connected", relay: yes });
      });
    }
  }
  // Back by itself after a drop; never after unreachable at the first join,
  // since the network has not changed.
  if (detail.status === "dropped") startRejoin(mine);
}

// Stops a guest for good: a refusal from the host is not to be retried.
function haltGuest(mine) {
  mine.halted = true;
  stopRejoin();
  if (guest === mine) mine.close();
}

function stopRejoin() {
  if (rejoin) clearTimeout(rejoin.timer);
  rejoin = null;
}

// The host is gone (reloading, dropped or silent): hang up and retry the
// same code with backoff for a couple of minutes.
function startRejoin(mine) {
  if (role !== "guest" || guest !== mine || mine.halted) return;
  if (!rejoin) rejoin = { since: Date.now(), n: 0, timer: null };
  guest = null;
  mine.close();
  renderStatus({ status: "dropped" });
  nextRejoin();
}

function nextRejoin() {
  const r = rejoin;
  if (!r || role !== "guest") return;
  clearTimeout(r.timer);
  if (Date.now() - r.since > REJOIN_WINDOW_MS) {
    rejoinGiveUp();
    return;
  }
  const delay = REJOIN_DELAYS[Math.min(r.n, REJOIN_DELAYS.length - 1)];
  r.n += 1;
  r.timer = setTimeout(() => rejoin === r && role === "guest" && join(guestCode), delay);
}

// The host never came back: the normal error and retry, never a frozen board.
function rejoinGiveUp() {
  const code = guestCode;
  const message = "Could not reach the host. Check the code and try again.";
  rejoin = null;
  if (match) {
    matchFailed(message);
    return;
  }
  guestLeave();
  $("joinCode").value = code;
  renderStatus({ status: "error", message });
}

// The host left on purpose.
function onHostLeft() {
  const message = "Host left the game.";
  if (match) {
    matchFailed(message);
    return;
  }
  guestLeave();
  renderStatus({ status: "error", message });
}

// The host removed this device: back to the start, and nothing to rejoin.
function onKicked() {
  guestLeave();
  renderStatus({ status: "error", message: "The host removed you from the game." });
}

// Whether chat belongs on screen: in a party that is up, on its view.
function syncChat() {
  const up = role === "host" ? Boolean(hostConn) : role === "guest" && guest?.status === "connected";
  chat.setActive(up && currentView() === "party");
}

// What this device types: the host relays its own message like any other.
function sendChat(text) {
  if (!chatEnabled() || !cleanChat(text)) return;
  if (role === "host") hostChat(0, text);
  else guest?.send({ type: "chat", text });
}

function guestLeave() {
  myRun = null;
  attemptId++;
  stopRejoin();
  clearTimeout(prefetchTimer);
  prefetch = null;
  guest?.leave();
  guest = null;
  role = null;
  match = null;
  joinRetry = null;
  resumedGuest = false;
  chat.reset();
  clearOnlineMatch();
  clearInterval(staleTimer);
  store.remove(LAST_CODE_KEY);
  session.remove();
  wakeLock(false);
  showChoose();
}

/* ---- online matches ---- */

let search = null;
let match = null; // { size, players, settings, role, code } once matched
let matchSize = 2;
let autoStartTimer = null;
let joinRetry = null; // { since } while a matched guest retries the host
let resumedGuest = false; // this guest is rejoining after a reload

function cancelSearch() {
  search?.cancel();
  search = null;
  $("matchIdle").hidden = false;
  $("matchBusy").hidden = true;
}

// The options this device would host with, as short display values.
function hostSettings() {
  const o = freshParty().options;
  return {
    format: o.format === "race" ? "Race" : "Take turns",
    mode: MODES[o.mode].label,
    difficulty: DIFFICULTIES[o.difficulty].label,
  };
}

function renderFound(el, show) {
  el.hidden = !show || !match;
  if (el.hidden) return;
  const s = match.settings ?? {};
  const opts = ["format", "mode", "difficulty"].map((k) => s[k]).filter((v) => typeof v === "string");
  el.innerHTML =
    `<p class="field-label">Online match</p>` +
    `<p class="field-note">Match found. ${opts.length ? escapeHtml(opts.join(", ")) + "." : ""}</p>` +
    `<ol class="players">${match.players
      .map((p, i) => `<li>${escapeHtml(p.name || `Player ${i + 1}`)}${p.host ? " <small>(host)</small>" : ""}</li>`)
      .join("")}</ol>`;
}

function startSearch() {
  if (search || role) return;
  const s = getSettings();
  match = null;
  joinRetry = null;
  search = new MatchSearch({
    clientKey: apiClientKey(),
    size: matchSize,
    code: generateCode(),
    name: cleanText(s.name, 20),
    settings: hostSettings(),
  });
  const mine = search;
  $("partyStatus").textContent = "";
  $("partyStatus").classList.remove("error");
  $("matchAgainBtn").hidden = true;
  $("matchIdle").hidden = true;
  $("matchBusy").hidden = false;
  $("matchWait").textContent = "Searching for players… 0:00";
  $("matchOthers").textContent = "";
  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    $("matchWait").textContent = `Searching for players… ${formatWait(detail.waitedMs)}`;
    $("matchOthers").textContent =
      detail.searching === 1 ? "1 other is searching." : `${detail.searching} others are searching.`;
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    $("matchIdle").hidden = false;
    $("matchBusy").hidden = true;
    renderStatus({ status: "error", message: detail.message });
    $("matchAgainBtn").hidden = false;
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    $("matchBusy").hidden = true;
    onMatched(detail);
  });
  mine.start();
}

function onMatched(detail) {
  const size = Math.min(MAX_PLAYERS, Math.max(2, detail.size));
  match = { size, players: detail.players, settings: detail.settings, role: detail.role, code: detail.code };
  if (!isValidCode(detail.code)) {
    matchFailed("The match could not be set up.");
    return;
  }
  if (detail.role === "host") {
    startHosting(detail.code);
    return;
  }
  writeOnlineMatch({ role: "guest", code: detail.code, size, players: detail.players, settings: detail.settings });
  renderFound($("matchFound"), true);
  joinRetry = { since: Date.now() };
  join(detail.code);
}

// A guest's reload: join the same code again, as the match did.
function resumeGuest(d) {
  showChoose();
  // Read back from storage: checked like anything else from outside.
  const players = Array.isArray(d.players) ? d.players.slice(0, MAX_PLAYERS).map((p) => ({ name: cleanText(p?.name, 24), host: p?.host === true })) : [];
  const settings = d.settings && typeof d.settings === "object" && !Array.isArray(d.settings) ? d.settings : {};
  const size = Math.min(MAX_PLAYERS, Math.max(2, Math.floor(Number(d.size)) || 2));
  match = { size, players, settings, role: "guest", code: d.code };
  resumedGuest = true;
  renderFound($("matchFound"), true);
  joinRetry = { since: Date.now() };
  join(d.code);
}

// Leaves whatever an online match had started and offers another search.
function matchReset() {
  myRun = null;
  reopenNote = "";
  stopHosting();
  H = null;
  const old = guest;
  guest = null;
  old?.close();
  attemptId++;
  stopRejoin();
  role = null;
  joinRetry = null;
  resumedGuest = false;
  chat.reset();
  clearOnlineMatch();
  clearBannedPids(sessionStorage, BANNED_PIDS_KEY);
  try {
    sessionStorage.removeItem(PARTY_KEY);
  } catch {
    // Nothing kept.
  }
  wakeLock(false);
  showChoose();
}

function matchFailed(message) {
  const keep = match;
  matchReset();
  match = keep;
  renderStatus({ status: "error", message });
}

// The host's 30 seconds are up.
function autoStartExpired() {
  autoStartTimer = null;
  if (!H?.online || H.phase !== "lobby") return;
  if (H.seats.length >= 2) hostStartGame();
  else matchFailed("Nobody joined the match.");
}

/* ---- the choose panel ---- */

function showChoose() {
  match = null;
  $("matchFound").hidden = true;
  $("matchAgainBtn").hidden = true;
  if (!search) {
    $("matchIdle").hidden = false;
    $("matchBusy").hidden = true;
  }
  showView("party");
  showPanel("partyChoose");
  $("partyStatus").textContent = navigator.onLine === false ? "Party games need a connection to pair." : "";
  $("partyStale").hidden = true;
  if (!$("joinName").value) $("joinName").value = getSettings().name ?? "";
}

export function openParty() {
  if (!role) {
    showChoose();
    return;
  }
  showView("party");
  if (role === "host") broadcast();
  else if (snapNow) renderParty(snapNow);
}

// Picks a party back up on load: a host's game in this tab, or a join link.
// True when the page opens on the party.
export function resumeParty() {
  const code = normaliseCode(new URLSearchParams(location.search).get("id"));
  if (location.pathname === "/join") {
    history.replaceState(null, "", "/");
    showChoose();
    $("joinCode").value = code;
    if (isValidCode(code)) join(code);
    return true;
  }
  let saved = null;
  try {
    saved = sessionStorage.getItem(PARTY_KEY);
  } catch {
    saved = null;
  }
  // An online match older than its window is not reopened.
  const online = readOnlineMatch();
  if (saved) {
    let at = NaN;
    try {
      at = JSON.parse(saved).at;
    } catch {
      at = NaN;
    }
    if (!partyFresh(at)) {
      // Too old to reopen: forgotten.
      clearBannedPids(sessionStorage, BANNED_PIDS_KEY);
      try {
        sessionStorage.removeItem(PARTY_KEY);
      } catch {
        // Nothing kept.
      }
      saved = null;
    }
  }
  if (saved) {
    let wasOnline = false;
    try {
      wasOnline = JSON.parse(saved).online === true;
    } catch {
      wasOnline = false;
    }
    if (wasOnline && online?.role !== "host") {
      clearBannedPids(sessionStorage, BANNED_PIDS_KEY);
      try {
        sessionStorage.removeItem(PARTY_KEY);
      } catch {
        // Nothing kept.
      }
      clearOnlineMatch();
      return false;
    }
    reopenUntil = Date.now() + JOIN_GIVE_UP_MS;
    resumedParty = true;
    showView("party");
    startHosting();
    return true;
  }
  if (online?.role === "guest") {
    resumeGuest(online);
    return true;
  }
  return false;
}

export function initParty({ board: b, replayer: r }) {
  board = b;
  replayer = r;
  chat.initChat({ send: sendChat });
  document.addEventListener("uwusort:recorded", (e) => onRecorded(e.detail));
  document.addEventListener("uwusort:refused", (e) => onRefused(e.detail));
  document.addEventListener("uwusort:view", syncChat);
  for (const id of ["lobbyPlayers", "partyPlayers"]) {
    $(id).addEventListener("click", (e) => {
      const btn = e.target.closest("[data-kick]");
      if (btn) hostKick(Number(btn.dataset.kick));
    });
  }
  const remembered = store.get(LAST_CODE_KEY) ?? "";
  if (remembered) $("joinCode").value = remembered;

  $("hostBtn").addEventListener("click", () => {
    cancelSearch();
    match = null;
    joinRetry = null;
    startHosting();
  });
  $("matchSize").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-match-size]");
    if (!btn) return;
    matchSize = Math.min(MAX_PLAYERS, Math.max(2, Number(btn.dataset.matchSize)));
    document.querySelectorAll("#matchSize [data-match-size]").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
  });
  $("matchBtn").addEventListener("click", startSearch);
  $("matchAgainBtn").addEventListener("click", () => {
    matchReset();
    $("partyStatus").textContent = "";
    $("partyStatus").classList.remove("error");
    startSearch();
  });
  $("matchCancelBtn").addEventListener("click", cancelSearch);
  document.addEventListener("uwusort:view", ({ detail }) => {
    if (detail !== "party") cancelSearch();
  });
  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    cancelSearch();
    match = null;
    joinRetry = null;
    join($("joinCode").value);
  });
  $("partyStartBtn").addEventListener("click", hostStartGame);
  $("newCodeBtn").addEventListener("click", () => restartWithFreshCode());
  $("copyJoinBtn").addEventListener("click", async () => {
    const label = $("copyJoinLabel");
    label.textContent = (await copyText(joinLink(H.code))) ? "Copied" : "Copy failed";
    setTimeout(() => (label.textContent = "Copy link"), 2000);
  });
  const option = (id, attr, key, clean) =>
    $(id).addEventListener("click", (e) => {
      const btn = e.target.closest(`[data-${attr}]`);
      if (!btn || role !== "host" || H?.phase !== "lobby") return;
      H.options[key] = clean(btn.getAttribute(`data-${attr}`));
      saveParty();
      broadcast();
    });
  option("pFormat", "format", "format", (v) => (FORMATS.includes(v) ? v : "race"));
  option("pMode", "p-mode", "mode", cleanMode);
  option("pDifficulty", "difficulty", "difficulty", cleanDifficulty);
  const setLevel = (level) => {
    if (role !== "host" || H?.phase !== "lobby" || H.online) return;
    H.options.level = cleanLevel(level);
    saveParty();
    broadcast();
  };
  $("pLevel").addEventListener("change", (e) => setLevel(e.target.value));
  $("pLevelDown").addEventListener("click", () => setLevel((H?.options.level ?? 1) - 1));
  $("pLevelUp").addEventListener("click", () => setLevel((H?.options.level ?? 1) + 1));
  document.querySelectorAll("[data-party-leave]").forEach((btn) =>
    btn.addEventListener("click", () => (role === "host" ? hostLeave() : guestLeave()))
  );
  $("pUndo").addEventListener("click", () => act({ act: "undo" }));
  $("pHint").addEventListener("click", () => act({ act: "hint" }));
  $("pExtra").addEventListener("click", () => act({ act: "extra" }));
  $("partyEndBtn").addEventListener("click", hostEnd);
  $("partyAgainBtn").addEventListener("click", hostAgain);
  $("partyReplayBtn").addEventListener("click", () => lastReplay && replayer.open(lastReplay, { verified: false, hideLevel: snapNow?.rank != null }));
  $("partyShareBtn").addEventListener("click", () => lastReplay && shareReplay(lastReplay, null, $("partyShareLabel")));
  $("partyBackBtn").addEventListener("click", () => document.dispatchEvent(new CustomEvent("uwusort:home")));

  // The page is going away: tell the guests, so they rejoin the reopened code.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !hostConn) return;
    // Seen now, so a reload inside the window reopens it.
    if (H && (H.phase === "game" || H.seats.some((s, i) => i > 0 && s.connected))) saveParty();
    hostConn.send({ type: "host-reload" });
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role) wakeLock(true);
    if (role === "guest" && guest?.status === "dropped") join(guestCode);
  });
  document.addEventListener("uwusort:settings", () => {
    if (currentView() === "party") redraw();
  });
}

export const inParty = () => role !== null;

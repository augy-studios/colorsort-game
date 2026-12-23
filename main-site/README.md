# main-site

What Vercel deploys, served at <https://sortr.uwuapps.org>. No build step:
the files are served as they are, and `api/` holds the serverless functions.

| Path | What it is |
| --- | --- |
| `index.html` | The only page. Its `<head>` is the template for any page added later. |
| `404.html`, `404.css` | The template's not-found page, as it was. |
| `sw.js` | Service worker: the offline shell, and the update bar's waiting worker. |
| `manifest.json` | PWA manifest. |
| `css/theme.css` | The uwuapps theme, verbatim from `docs/uwuapps-theme.md`, time-based mode included. |
| `css/style.css` | Layout, the Edge Tray, the flat board. Fixed-meaning colours (QR, metal, heart) are tokens at the top. |
| `js/` | ES modules, below. |
| `api/` | The API and the relay credentials, below. |
| `vendor/` | three.js (MIT) and PeerJS 1.5.4 (MIT), served from here so they are precached. PeerJS's default TURN servers are taken out; see *Party games*. |
| `fonts/` | Jua, self-hosted, with its licence. |
| `images/` | Manifest screenshots. |
| `UCS-main.png`, `UCS-192.png`, `UCS-512.png`, `favicon.ico` | The icon, kept inside the circle a round mask leaves. |

## Liquid glass

The edge tray, the chat and the dialogs are liquid glass, to
`docs/liquid-glass-spec.md` at the repo root: they bend the page behind them
in Chromium, and are frosted with lit edges elsewhere. The game card and the
replay controls are content, so they stay plain. `js/glass-page.js`, `js/glass-blobs.js` and
`css/liquid-glass.css` are copied from the spec unchanged; `js/glass.js` says
what is glass here. Graphics Low in Settings brings back the plain frosted
glass.

## js

Every file here is precached; `scripts/check-precache.mjs` fails if one is
not. `puzzle.js`, `rules.js`, `seed.js`, `palette.js` and `replay-format.js`
are pure, with no DOM, and the API imports them, so the browser and the
server always agree on a level.

| File | What it does |
| --- | --- |
| `puzzle.js` | The columns, what a move does, hidden nuts and layers, the solver, and dealing a level. |
| `rules.js` | Modes, difficulties and how each level is shaped; the game and its log; scoring; the server's check of a finished level. |
| `seed.js` | Seeds. |
| `palette.js` | The colours, each with a symbol. |
| `replay-format.js` | The replay format, and packing a whole game into a long link. |
| `board.js` | The board on screen, flat or 3D, and all input: tap, drag, keyboard. |
| `board3d.js` | The 3D board, with three.js. Loaded only when the 3D view is on. |
| `game.js` | A solo level: choosing, starting, playing, autoplay, the result, progress. |
| `queue.js` | Finished levels on their way to the server, kept until they get there. |
| `replay.js` | The instant replay, and sharing replays. |
| `party.js` | Party games on top of `p2p.js`: hosting, joining, the lobby, races and turns. |
| `p2p.js` | Pairing over PeerJS, from `docs/STUN-p2p-spec.md`, with the TURN fallback of `docs/CFTURN-p2p-spec.md`. |
| `qr.js` | QR encoder for the join link, from uwuPromptr, so it works offline. |
| `tray.js` | The Edge Tray (`docs/edge-tray-spec.md`). |
| `api.js`, `leaderboard.js`, `settings.js` | The API client, and the leaderboard and settings windows, after MRT Station Guesser's. |
| `theme.js`, `icons.js`, `ui.js`, `update-bar.js`, `app.js` | Theme, inline SVG icons, view, modal and storage helpers, the update bar, and boot. |

## The game

**Playing.** Tap a tube or bolt, then another, or drag (swipe) from one to
the other. The whole run of one colour on top moves, as much as fits, onto
an empty column or its own colour. A finished column is locked. The board
takes every touch, so a swipe never scrolls the page or pulls to refresh.
The keyboard works too: arrow keys move between columns, Enter picks up and
puts down, `U` undoes, `P` pauses (which hides the board and stops the
clock).

**Modes.**

| | Water | Bolts |
| --- | --- | --- |
| Easy | 4 a tube, 3 colours rising to 5 | 3 a bolt, 3 colours rising to 5 |
| Medium | 4 a tube, 6 rising to 8 | 4 a bolt, 5 rising to 7; 4 in 10 bolts hide all but their top nut |
| Hard | 4 a tube, 9 rising to 12; 3 in 10 tubes hide all but their top layer | 5 a bolt, 7 rising to 10; half the bolts hide all but their top nut |

Each difficulty adds a colour every few levels up to its cap, and there are
always two empty columns. A hidden nut or layer of water, grey with a
question mark, shows its colour when it reaches the top, and stays shown,
undo or not. Every colour carries a symbol, in both views, so no two are told
apart by colour alone.

**Helpers.** Unlimited undo, restart, a hint (the next move of a solution,
from where you are), and once a level an extra empty column. Each costs a
little; a setting asks before a hint or the extra column.

**Levels and progress.** Each mode and difficulty keeps its own level count
in this browser. Solving a level moves it on. A level on a pasted seed, or
one autoplay played, does not.

**3D and flat.** The board is three.js by default: glass tubes that tip and
pour, and bolts whose nuts lift off and spin across. Settings has a flat
view, which is also what plays where WebGL is missing, and what keyboards
and screen readers use underneath the 3D one.

**Seeds.** A seed looks like `WE12-BXK4-M9TR`: mode, difficulty, level, and
eight characters. It shows during play and on the result, where it can be
copied; paste one on the first card or the result to play that level.

**Scoring.** The score grows as the level goes on.

| | Points |
| --- | --- |
| Each unit moved onto its own colour | 10 |
| Finishing a column | 100 |
| A quick move (timed levels) | up to +50% on that move: full at 1 s, none at 8 s |
| Undo or restart | the move's points back, and minus 20 |
| A hint | minus 60 |
| The extra column | minus 150 |
| Solving in few moves | 40 x colours x (fewest possible moves / your moves) |
| Time to spare (timed levels) | up to +50%, against 4 s a unit |

Then scaled by the difficulty (100%, 175%, 275%) and the level (+1% a level,
up to +100%). A level is timed when it was started online: the server dealt
it and saw it start. A level played offline scores the same without the two
speed bonuses.

**Replay.** Watch replay on the result, or automatically (a setting). Every
move, undo, hint and restart plays back on the board, with a caption, the
score as it was, and ticks on the timeline at each undo and hint. Play and
pause, step back or forward, drag the timeline, 0.5x to 4x, as Word Rain's;
the speed is remembered. `Space`, arrows and `Esc` work too.

**Sharing a replay.** Online the link is short, `/r/<id>`, stored by
`/api/replay/create`. Offline, or if the API will not take it, the link
holds the whole game, as chess-game's do: `/?watch=<moves>&seed=...`. Every
score in a replay is worked out again from its moves. A solo replay of a
recorded level is checked by the server and says so.

**Settings,** kept in this browser, after MRT Station Guesser's:

| Setting | Default | What it does |
| --- | --- | --- |
| Leaderboard name | asked before the first level | Checked by `/api/leaderboard/name`. |
| Add finished levels to the leaderboard | on | Needs a name. |
| Play the replay when a level ends | off | |
| Ask before a hint or the extra column | on | A second tap, naming the cost. |
| Board | 3D | 3D or flat. |
| Show a symbol on each colour | on | |

**Leaderboards.** Water and Bolts each have three: Best score, Total points,
and Top level (per difficulty), one row per name, as MRT Station Guesser's.
See the root README for what is checked.

**Offline.** Everything is precached on the first visit. A level finished
offline is saved in `js/queue.js` and sent, in order, when the connection is
back (on `online`, on returning to the tab, and every minute).

## Party games

The people button. One device hosts and shows a code, a QR code and a link
(`/join?id=CODE`); up to three more join. The host picks Race (everyone the
same level on their own board; first to solve wins, the rest finish for
their place) or Take turns (one board, a move each; finishing a column keeps
the turn), and the mode, difficulty and level. The host's device runs every
board with `rules.js` and sends each guest a snapshot 20 times a second;
hidden nuts are sent as hidden, and the seed only at the end. Everyone gets
the replay, to watch or share. Party games never go on the leaderboard.

Pairing follows `docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`, the
way uwuPromptr's remote pairs. The same wifi, or a hotspot from one device, is
still the most reliable; different networks usually work through the relay.

**Direct first, relay second.** A guest first tries for 15 seconds with STUN
only, which works on the same wifi or a hotspot. If that cannot reach the
host, it fetches TURN credentials from `/api/turn` and tries once more, for
20 seconds, with Cloudflare's relay added. The screen says "Trying another
route." meanwhile, and never shows the failure in between. After 5 seconds of
a slow direct attempt the credentials are fetched ahead. A code that needed
the relay is remembered for the tab (sessionStorage), so a reconnect goes
straight to it. If the credentials cannot be had (403, 429, 503, offline),
the guest shows the same "could not reach" message as without the relay. A
wrong code or a broker error never touches the relay. The host is unchanged
and stays STUN only; a relayed guest shows "Connected via relay" once
connected. The relay carries DTLS encrypted packets: Cloudflare sees the IP
addresses and how much passes, never the game. Credentials live only in
memory, never in storage. No TURN URL is in the site's own files, and
`scripts/check-turn.mjs` fails if one appears. That includes
`vendor/peerjs/peerjs.min.js`: its default config named PeerJS's own public
TURN servers, and they have been taken out by hand, leaving Google's STUN
server. Do it again when updating PeerJS. Every peer passes its own list
anyway, so the default is never used.

To test the relay on purpose, `join` in `js/party.js` takes
`{ forceRelay: true }`, which skips the direct attempt (it is not exported:
call it from a debugger, or temporarily set `iceTransportPolicy: "relay"` in
`config` for the relay attempt and never ship that). Then check the selected
pair in `chrome://webrtc-internals` or `about:webrtc`: it should have a
`relay` candidate.

**Privacy:** in a party game each device learns the others' public IP
addresses, as any peer-to-peer connection does, and PeerJS's broker sees
peer ids and IP addresses, never the game. When the relay is used,
Cloudflare also sees the IP addresses and how much traffic passes, and a
relayed guest's peers see a Cloudflare address instead of its own. The
privacy policy should say so.

## Online matches

"Find a match" on the party panel pairs strangers who are searching too, then
plays over the usual peer to peer pairing. The searcher picks a match size (2
to 4); only players who picked the same size are matched. A search polls
`POST /api/match` about every two seconds, into one queue shared by every
uwugames app (`uwugames_matchmaking`). Skill comes first: the window starts
at plus or minus 0.1 of a percentile and widens, and after 30 seconds anyone
matches. The longest waiting player hosts, under the code they searched with,
and their options apply; the others see them on the "Match found" screen. The
host starts the game when the match is full, or after 30 seconds if at least
two are in; with nobody after 30 seconds the search can be run again.
Manual parties are not scored; online matches are ranked, below.

Online matches in the race format are ranked: each player's own result goes
on the **Online match** leaderboard, by difficulty only. A match has no level
number: the host picks a mode and a difficulty, the server deals the board on
one fixed shape (`MATCH_LEVEL` in `js/rules.js`), and the level is not shown
anywhere in the match (the seed, which spells it out, is hidden too). The
match is still played on the host's device, but when the host starts it, the
host's browser asks `POST /api/run/start` with `race: true`; the server deals
the seed (so the host does not make it up) and opens a run with a `race_id`.
Each guest then asks the same call with that `race_id` and gets a run of its
own, under its own browser key, on the same seed. The seed is not returned to a
guest, so it cannot read hidden units out of it; it learns the seed when the
match ends, and the server checks it. Four players at most, ten minutes to
join, and a guest that loses the last seat in a tie gives it back
(`api/_lib/race.js`). At the end each device sends its own log (the host's
replay holds all of them) and run through the usual queue
(`/api/play/record`), where the server replays it with `js/rules.js` as it does
for a solo level and works the score out itself. A player who did not solve the
board is not recorded. Taking turns, and a match whose ranked run could not be
opened (offline, or migrations 004 and 005 not run yet), is played Unranked and
labelled so on screen. Manual host and join parties are unchanged and never
scored.

A match play is kept apart from solo play. It carries the match's `race_id`,
is never "in order", and does not use up or advance anyone's solo levels (a
browser can send one result per match, and any number of matches). It is
ranked on its own board per mode and difficulty (`uwusort_leaderboard_match`)
rather than mixed into Best score, Total points or Top level, which now count
solo plays only: a solo score depends on the level number, and a match can be
played again and again on the same shape, so mixing would make Best score
incomparable and let repeats inflate Total points. Migrations
`004_uwusort_match_ranked.sql` (`race_id` on runs) and
`005_uwusort_match_plays.sql` (plays, boards, `uwusort_record` and
`uwusort_name`) go together.

A reload does not end an online match. The tab remembers it for 15 minutes
after it was last in use (`uwusort.onlineMatch` in sessionStorage): the host
reopens the same code with the same options as an ordinary party, to be
started by hand, and the guests join it again, retrying for 20 seconds while
the host is back. A reload never starts a new search.

Skill is a percentile worked out on the server (`api/_lib/skill.js`, the
`uwusort_match_skill` function) from this browser's own named levels: its best
score in each mode against the Best score board, the better mode counting. A
browser with none is unrated. The browser never sends a skill.

Two migrations: `migrations/002_uwugames_matchmaking.sql` (shared by every
uwugames app, safe to run again) and `migrations/003_uwusort_match_skill.sql`.
Without 003, matchmaking still works, unrated.

By hand in Vercel: a Firewall rule for `/api/match`, keyed by IP, 120
requests per 60 seconds, action Deny. A search polls about 30 times a minute.

## Live chat

Party games and online matches have a chat: a speech bubble button opens a
panel with the last 50 messages, quick reactions and a text box (140
characters). It is peer to peer only: a guest sends its text to the host over
the game's own connection and the host relays it to everyone. Nothing is sent
to or stored on a server, and it is gone when the party ends. Every message
goes through the GFTV word filter (`js/chat-core.js`, one file shared by every
uwugames app, byte for byte), and the host allows each player 3 messages in 5
seconds. Names come from the host's player list. Each player can mute another
on their own device, and chat can be turned off for the whole device in
Settings (or from the panel): nothing is sent and incoming chat is dropped,
though a host with chat off still relays for the others. The host can remove a
player (Remove, next to their name): they are told, their seat is freed, and
their connection and client key are refused for the rest of the party. Old
clients ignore the chat messages, so the protocol version is unchanged.

## Updates

A new service worker installs and waits. The update bar offers Reload or Not
now, and nothing reloads until the player asks (`docs/update-bar-spec.md`).
Bump `VERSION` in `sw.js` on every change to anything in this directory.

## API

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/run/start` | `client_key, mode, difficulty, level` | `run_id, seed, expires_in` |
| `POST /api/play/record` | `client_key, play_id, seed, run_id?, log, duration_ms, at?, name?` | `play_id, score, in_order, timed`, and the standing if named |
| `POST /api/leaderboard/submit` | `client_key, play_id, name` | `name, score, best_score, rank, total, levels, total_rank, top_level, level_rank` |
| `POST /api/leaderboard/name` | `name` | `name`, cleaned, or a `400` saying why not |
| `POST /api/match` | `client_key, action?, ticket?, size, code, name?, settings?` | `status` waiting or matched, with the match |
| `POST /api/turn` | `{}` | `iceServers, ttl`: Cloudflare TURN credentials for 4 hours |
| `GET /api/leaderboard` | `?mode=water\|bolts&board=best\|total\|level&difficulty=easy\|medium\|hard` | `entries`, cached 30 s |
| `POST /api/replay/create` | `replay`, and `play_id, client_key` for a recorded level | `id`, for `/r/<id>` |
| `GET /api/replay` | `?id=<id>` | `id, kind, verified, created_at, replay`, cached a day |

`log` is everything the player did, `[ms, code, ...]`, as `js/rules.js`
describes. The score is never taken from the browser. Errors are
`{ error, message? }`: `400` bad input or name, `404` no such level for this
browser, `409` already recorded or overlapping, `410` older than six hours,
`422` a level real play could not have made (the reason goes to the logs, not
the caller). There is no login and there are no rate limits.

`/api/turn` answers only pages on this same site, plus any origin listed in
`TURN_ALLOWED_ORIGINS`, and `403` to anything else. It answers `503` when
switched off or not configured, and `502` when Cloudflare fails. It does not
need Supabase. Its rate limit, 30 an address per minute, is a Vercel Firewall
rule, set in the dashboard rather than in code: see the root README.

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
| --- | --- |
| `SUPABASE_URL` | The shared uwuapps project. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID. Without it, party games stay STUN only. |
| `CF_TURN_API_TOKEN` | That key's API token. Server side only, never sent to a browser. |
| `TURN_ALLOWED_ORIGINS` | Optional. Extra origins allowed to use `/api/turn`, comma separated. |
| `TURN_DISABLED` | Optional. Any value switches the relay off, after a redeploy. |

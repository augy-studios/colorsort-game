# uwuSort

Pour water and spin nuts until every tube and bolt holds one colour. Two
modes, Water and Bolts, each with Easy, Medium and Hard, each an endless run
of levels. Every level has a seed that can be copied and played again, ends
with an instant replay that can be shared, and goes on its mode's
leaderboards. Party games for two to four players, each on their own device.

Live at <https://sortr.uwuapps.org>. A PWA drawn with three.js: once opened,
it plays offline, and levels finished offline go on the leaderboard once the
player is back online.

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `uwusort_*` tables | The shared uwuapps Supabase project |
| Party games | Browser to browser over WebRTC. PeerJS's public broker introduces the devices. When a guest cannot reach the host directly, it retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

There is nothing on the VPS.

**Privacy.** PeerJS's broker sees every device's IP address while it pairs
them. When the relay is used, Cloudflare also sees the IP addresses and how
much traffic passes, never the game: the data channel is DTLS encrypted end
to end.

## Layout

```text
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and the rules test
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs: `uwuapps-theme.md` and
`uwuapps-retrofit-time-mode.md` (theme, with time-based mode),
`update-bar-spec.md` (the update prompt), `edge-tray-spec.md` (the tray of
buttons top right), `STUN-p2p-spec.md` (party pairing),
`CFTURN-p2p-spec.md` (the relay fallback on top of it), and
`liquid-glass-spec.md` (the liquid glass).
`main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor of the shared uwuapps project. Each is safe to run again. Never edit
   one that has been run; a change is a new numbered file.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and
   for the relay `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (a key made under
   **Realtime > TURN Server** in the Cloudflare dashboard; best as team-level
   shared variables linked to each project).
3. Add the relay's rate limit: in the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard.
4. Add the domain `sortr.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the site still plays in full; the API answers
`not_configured`, finished levels wait in each browser's queue, and shared
replays use long links. Without the Cloudflare ones, `/api/turn` answers 503
and party games stay STUN only, exactly as before the relay.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only games whose direct path failed use it, at about
80 MB per relayed guest-hour. Watch usage under **Realtime** in the
Cloudflare dashboard. To switch the relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way party games fall back to STUN only. Credentials already handed out
keep working until their 4 hour TTL ends, unless the key is deleted.

| Migration | What it does |
| --- | --- |
| `001_uwusort_schema.sql` | Runs, plays (each browser's chain of levels), the three boards per mode, short replay links, and the record, name and prune functions. |

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the app loads is precached
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/check-p2p.mjs         # the first attempt is STUN only, every peer passes its ICE list
node scripts/check-turn.mjs        # no TURN URL or credential in the site
node scripts/test-rules.mjs        # seeds, dealing, the solver, scoring, the server's check, replay links
```

**If you change `js/puzzle.js`, `js/rules.js`, `js/seed.js` or
`js/palette.js`,** levels played on the old build stop verifying, and old
seeds deal different levels: the API replays every level with the code it has
now. Adding a colour at the end of the palette is safe; reordering one is not.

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

Party games and online matches have a peer to peer chat, and the host can remove a player. Kicks also use a hidden random per-browser id so a reload doesn't get round them; the id isn't the leaderboard key and never leaves the game connection.

## Leaderboard integrity

A browser game cannot prove its score, and every level is dealt in the
browser from its seed, so a script can solve it. What the API does instead,
with `checkGame` in `main-site/js/rules.js`, is refuse a level real play
could not have made:

- it replays the log from the seed and works the score out itself, refusing
  any move the rules would not allow and any level the log does not solve
- moves quicker than a hand can pick two columns, more than now and then, or
  quicker than 0.4 s a move on average
- a timed level longer than the time the server saw pass since it dealt it
- a timed level played at the same time as another under the same name

A level played with autoplay is never sent, and its pace is one the check
above refuses anyway. A pasted seed is never sent: the level could have been
known in advance. Each browser finishes each level once, and the Top level
board only counts levels whose level before was finished in the same
browser, so a level number cannot be claimed without the levels under it.
Levels played offline count, without speed bonuses, since the server did not
see them start. This bounds cheating; it does not prevent it.

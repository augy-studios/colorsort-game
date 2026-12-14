// Who may join a ranked online match, worked out from the runs already in
// it. Kept apart from the database calls in run/start.js so it can be tested
// alone.
//
// An online match plays on the host's device (js/party.js), but each player's
// result is recorded as a solo level of their own. So a match is the host's
// run plus up to RACE_MAX_PLAYERS - 1 guests' runs, all on the host's seed.
// A guest's run is its own row with its own client_key, recorded and scored
// like any other run (api/play/record.js); it just shares the deal.

import { HttpError } from "./http.js";

// The most an online match seats: MAX_SIZE in api/match.js.
export const RACE_MAX_PLAYERS = 4;

// A match is joined as it starts. Past this, the host's run is just an old
// level, and a guest joining it would be timed from the wrong moment.
export const RACE_FRESH_MS = 10 * 60 * 1000;

// `rows` are the match's runs, oldest first:
// { id, client_key, seed, mode, difficulty, level, created_at }.
// Returns { existing } when this client already has a run in the match (a
// reload asking again gets the same one back), or the host's { seed, mode,
// difficulty, level } for a new run copied from it.
export function planJoin(rows, key, now) {
  if (!rows.length) throw new HttpError(404, "no_race", "That match does not exist.");

  const [host] = rows;
  if (now - Date.parse(host.created_at) > RACE_FRESH_MS) {
    throw new HttpError(410, "race_over", "That match started too long ago to join.");
  }

  const mine = rows.find((row) => row.client_key === key);
  if (mine) return { existing: mine };

  if (rows.length >= RACE_MAX_PLAYERS) throw new HttpError(409, "race_full", "That match is full.");
  return { seed: host.seed, mode: host.mode, difficulty: host.difficulty, level: host.level };
}

// Whether `id` is among the first RACE_MAX_PLAYERS rows. Two guests joining at
// the same moment can both pass planJoin; the one that did not make the cut
// takes its row back out.
export function holdsSeat(rows, id) {
  return rows.slice(0, RACE_MAX_PLAYERS).some((row) => row.id === id);
}

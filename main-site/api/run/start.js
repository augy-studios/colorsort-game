// POST /api/run/start  { client_key, mode, difficulty, level }
//   -> { run_id, seed, expires_in }
// Deals a timed level: the server picks the seed and starts its clock. A
// level finished under a run is held to this seed and to the time the
// server saw pass, and so may earn speed bonuses.
//
// Ranked online matches (js/party.js) use two more shapes of the same call:
//
//   { client_key, mode, difficulty, race: true }
//     -> { run_id, seed, expires_in, race_id }
//     The host opens a match: a run, plus the id its guests join by. A match
//     is ranked by difficulty only, so any level sent is ignored: the server
//     deals it on MATCH_LEVEL's shape (js/rules.js), and the result sits
//     outside every browser's solo chain (migrations/005).
//   { client_key, race_id }
//     -> { run_id, expires_in, race_id }
//     A guest takes a run of its own in that match, on the host's seed. The
//     seed is NOT returned: the board is dealt on the host's device and the
//     guest must not read hidden units out of it. The guest learns the seed
//     when the match is over, and the server checks it when the level is
//     recorded. Asking again from the same browser gives the same run back.
//     See _lib/race.js for who may join.

import { randomInt, randomUUID } from "node:crypto";
import { clientKey, endpoint, HttpError, uuid } from "../_lib/http.js";
import { holdsSeat, planJoin } from "../_lib/race.js";
import { rest, rpc } from "../_lib/supabase.js";
import { MATCH_LEVEL, RUN_TTL_MS, cleanDifficulty, cleanLevel, cleanMode } from "../../js/rules.js";
import { newSeed } from "../../js/seed.js";

const RACE_RUNS = "id,client_key,seed,mode,difficulty,level,created_at";

// A guest's own run in a match, on the host's seed.
async function joinRace(key, value) {
  const raceId = uuid(value, "bad_race_id");

  const rows = (await rest(`uwusort_runs?race_id=eq.${raceId}&select=${RACE_RUNS}&order=created_at.asc,id.asc&limit=8`)) ?? [];
  const plan = planJoin(rows, key, Date.now());
  if (plan.existing) return { run_id: plan.existing.id, expires_in: RUN_TTL_MS, race_id: raceId };

  const [run] = await rest("uwusort_runs", {
    method: "POST",
    body: { client_key: key, mode: plan.mode, difficulty: plan.difficulty, level: plan.level, seed: plan.seed, race_id: raceId },
    prefer: "return=representation",
  });

  // Two guests can both have passed the check above. Whoever is not among the
  // first RACE_MAX_PLAYERS now gives the seat back.
  const after = (await rest(`uwusort_runs?race_id=eq.${raceId}&select=id&order=created_at.asc,id.asc&limit=8`)) ?? [];
  if (!holdsSeat(after, run.id)) {
    await rest(`uwusort_runs?id=eq.${run.id}`, { method: "DELETE" });
    throw new HttpError(409, "race_full", "That match is full.");
  }
  return { run_id: run.id, expires_in: RUN_TTL_MS, race_id: raceId };
}

export default endpoint("POST", async ({ body }) => {
  const key = clientKey(body.client_key);

  if (body.race_id !== undefined) {
    if (body.race !== undefined) throw new HttpError(400, "bad_race");
    return joinRace(key, body.race_id);
  }
  if (body.race !== undefined && typeof body.race !== "boolean") throw new HttpError(400, "bad_race");
  const raceId = body.race === true ? randomUUID() : null;

  const mode = cleanMode(body.mode);
  const difficulty = cleanDifficulty(body.difficulty);
  const level = raceId ? MATCH_LEVEL : cleanLevel(body.level);
  const seed = newSeed(mode, difficulty, level, () => randomInt(256));

  const [run] = await rest("uwusort_runs", {
    method: "POST",
    body: {
      client_key: key,
      mode,
      difficulty,
      level,
      seed: seed.text,
      // race_id only goes in for a match, so a solo run works even before
      // migration 004 has been run.
      ...(raceId ? { race_id: raceId } : {}),
    },
    prefer: "return=representation",
  });

  // Now and then, clear out runs nobody finished.
  if (randomInt(50) === 0) rpc("uwusort_prune", {}).catch((err) => console.warn("prune failed:", err.message));

  return { run_id: run.id, seed: seed.text, expires_in: RUN_TTL_MS, ...(raceId ? { race_id: raceId } : {}) };
});

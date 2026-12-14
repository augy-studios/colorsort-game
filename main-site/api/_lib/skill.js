// A browser's skill for online matches (api/match.js): a percentile, 0..1
// with 1 the best, or null when it has none. Worked out in the database by
// uwusort_match_skill (migrations/003_uwusort_match_skill.sql) from the named
// levels recorded under this client_key, the same ones the Best score board
// is made of. Nothing the browser sends is used.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const result = await rpc("uwusort_match_skill", { p_client_key: clientKey });
    const value = Array.isArray(result) ? result[0] : result;
    const n = typeof value === "object" && value !== null ? Object.values(value)[0] : value;
    return typeof n === "number" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
  } catch (err) {
    // Not applied yet, or the database is slow: matchmaking goes on unrated.
    console.warn("skill unavailable:", err.message);
    return null;
  }
}

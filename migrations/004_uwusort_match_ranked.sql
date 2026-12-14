-- Ranked online matches: each player's own result goes on the leaderboard.
-- Run after 001. Safe to run again.
--
-- Run it before deploying the site version that starts ranked matches:
-- /api/run/start writes the new column when it opens or joins a match. Until
-- then a host's match falls back to an unranked one (nothing is recorded),
-- and solo levels, which never send a race_id, are not affected.
--
-- race_id ties the runs of one match together. The host's run is the first
-- row with it and holds the seed; every other row in the match is a guest's
-- own run (their own client_key) carrying a copy of that seed, mode,
-- difficulty and level. Runs outside a match have none. What a match play
-- does once recorded (it sits outside the solo chain, on a board of its own)
-- is migration 005; run both together.
--
-- uwusort_prune is unchanged: it only deletes unfinished runs more than a day
-- old, and a match can only be joined for ten minutes after its host's run.
-- RLS stays on with no policies and the functions stay service role only, as
-- in 001; a new column needs no new grants.

alter table uwusort_runs add column if not exists race_id uuid;

-- Only match runs, which are few: looking one up by its match.
create index if not exists uwusort_runs_race
  on uwusort_runs (race_id)
  where race_id is not null;

alter table uwusort_runs enable row level security;

-- uwuSort: the skill an online match (api/match.js) sorts searchers by.
-- Paste into the Supabase SQL editor and run once.
-- Safe to run again: "or replace".
-- Never edit this file once it has been run; a change is a new numbered file.
--
-- A browser's percentile, 0..1 (1 = best), from its own named levels: its
-- best level score in each mode, placed among every name's best on the "Best
-- score" board (uwusort_leaderboard_best) of that mode, ties counting half.
-- The better of the two modes is used. null when this browser has no named
-- level, so it is unrated. Worked out on the server from the client_key the
-- levels were recorded under; the browser never sends a skill.
create or replace function uwusort_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select p.mode, max(p.score) as score
    from uwusort_plays p
    where p.client_key = p_client_key and p.name is not null
    group by p.mode
  ),
  placed as (
    select
      (count(*) filter (where b.score < m.score) + 0.5 * count(*) filter (where b.score = m.score))::real
        / count(*) as pct
    from mine m
    join uwusort_leaderboard_best b on b.mode = m.mode
    group by m.mode, m.score
  )
  select max(pct)::real from placed;
$$;

-- Service role only.
revoke all on function uwusort_match_skill(text) from public, anon, authenticated;
grant execute on function uwusort_match_skill(text) to service_role;

-- Ranked online matches, part two: a match play sits OUTSIDE the solo chain
-- and is ranked on its own board, by difficulty only. Run after 004.
-- Safe to run again: "if not exists", "or replace", "drop ... if exists".
-- Never edit this file once it has been run; a change is a new numbered file.
--
-- Run it with 004, before deploying the site version that starts ranked
-- matches. Until both are applied a host's match is played unranked.
--
-- What changes:
--
--   plays.race_id   set when the play came from a run opened for a match
--                   (uwusort_runs.race_id, migration 004). Null for solo.
--   uniqueness      a browser finishes each solo level once, as before (the
--                   index is now partial, solo plays only); it finishes each
--                   match once (client_key, race_id). A match play never
--                   collides with a solo level, and never uses one up.
--   the chain       a match play is never "in order" and is skipped when the
--                   chain is looked at, so it neither extends nor needs it.
--   boards          Best score, Total points and Top level count solo plays
--                   only (views recreated with race_id is null). Match plays
--                   have a board of their own, per mode and difficulty:
--                   uwusort_leaderboard_match, each name's best match score.
--                   They are not mixed with solo plays: a solo score depends
--                   on the level number (more colours, a bigger level bonus),
--                   and a match is dealt on one fixed shape and can be played
--                   again and again, so mixing would let repeats inflate
--                   Total points and make Best score incomparable.
--   functions       uwusort_record and uwusort_name are replaced with the
--                   same signatures (the race is read from the run, so the
--                   API does not change); uwusort_match_skill now ignores
--                   match plays, as it ranks against the solo Best board.
--
-- RLS stays on with no policies, and every function stays service role only.

alter table uwusort_plays add column if not exists race_id uuid;

-- Solo plays only: one per browser per level, as before.
create unique index if not exists uwusort_plays_level_solo
  on uwusort_plays (client_key, mode, difficulty, level)
  where race_id is null;
drop index if exists uwusort_plays_level;

-- Match plays: one per browser per match.
create unique index if not exists uwusort_plays_race
  on uwusort_plays (client_key, race_id)
  where race_id is not null;

create index if not exists uwusort_plays_match_name
  on uwusort_plays (mode, difficulty, lower(name))
  where race_id is not null and name is not null;

-- The solo boards, now ignoring match plays. Same columns as in 001.
create or replace view uwusort_leaderboard_best
with (security_invoker = true) as
select distinct on (mode, lower(name)) mode, name, score, named_at
from uwusort_plays
where name is not null and race_id is null
order by mode, lower(name), score desc, named_at asc;

create or replace view uwusort_leaderboard_total
with (security_invoker = true) as
select
  mode,
  (array_agg(name order by named_at desc))[1] as name,
  sum(score)::bigint as total,
  count(*)::int as levels,
  max(named_at) as last_at
from uwusort_plays
where name is not null and race_id is null
group by mode, lower(name);

create or replace view uwusort_leaderboard_level
with (security_invoker = true) as
select distinct on (mode, difficulty, lower(name)) mode, difficulty, name, level, named_at
from uwusort_plays
where name is not null and in_order and race_id is null
order by mode, difficulty, lower(name), level desc, named_at asc;

-- The online match board: each name's best match score, per mode and
-- difficulty. The earliest of an equal top score wins.
create or replace view uwusort_leaderboard_match
with (security_invoker = true) as
select distinct on (mode, difficulty, lower(name)) mode, difficulty, name, score, named_at
from uwusort_plays
where name is not null and race_id is not null
order by mode, difficulty, lower(name), score desc, named_at asc;

-- 001's uwusort_record, with one more outcome and a match branch:
--
--   race_done    this browser already has a play in this match
--
-- A run that belongs to a match (uwusort_runs.race_id) makes a match play:
-- it keeps the run's race_id, is never in order, and does not look at the
-- solo level or chain at all. Everything else is as in 001.
create or replace function uwusort_record(
  p_id uuid,
  p_client_key text,
  p_mode text,
  p_difficulty text,
  p_level int,
  p_seed text,
  p_run_id uuid,
  p_score int,
  p_moves int,
  p_undos int,
  p_hints int,
  p_duration_ms int,
  p_log jsonb,
  p_played_at timestamptz,
  p_slack_ms int,
  p_ttl_ms int
)
returns table (status text, in_order boolean, score int, timed boolean)
language plpgsql
volatile
as $$
#variable_conflict use_column
declare
  v_play uwusort_plays%rowtype;
  v_run uwusort_runs%rowtype;
  v_in_order boolean;
begin
  select * into v_play from uwusort_plays p where p.id = p_id;
  if found then
    if v_play.client_key <> p_client_key then
      return query select 'not_yours'::text, null::boolean, null::int, null::boolean;
      return;
    end if;
    return query select 'duplicate'::text, v_play.in_order, v_play.score, v_play.timed;
    return;
  end if;

  if p_run_id is not null then
    select * into v_run from uwusort_runs r
    where r.id = p_run_id and r.client_key = p_client_key
    for update;
    if not found then
      return query select 'run_not_found'::text, null::boolean, null::int, null::boolean;
      return;
    end if;
    if v_run.used then
      return query select 'run_used'::text, null::boolean, null::int, null::boolean;
      return;
    end if;
    if v_run.created_at < now() - make_interval(secs => p_ttl_ms / 1000.0) then
      return query select 'expired'::text, null::boolean, null::int, null::boolean;
      return;
    end if;
    if v_run.seed <> p_seed or v_run.mode <> p_mode or v_run.difficulty <> p_difficulty or v_run.level <> p_level then
      return query select 'mismatch'::text, null::boolean, null::int, null::boolean;
      return;
    end if;
    -- A level cannot have lasted longer than the server has known about it.
    if p_duration_ms > extract(epoch from (now() - v_run.created_at)) * 1000 + p_slack_ms then
      return query select 'too_long'::text, null::boolean, null::int, null::boolean;
      return;
    end if;
  end if;

  -- One chain at a time per browser, so two levels sent together cannot
  -- both miss each other below.
  perform pg_advisory_xact_lock(hashtext('uwusort_record:' || p_client_key));

  if v_run.race_id is not null then
    -- A match play: outside the solo chain, once per match.
    if exists (
      select 1 from uwusort_plays p
      where p.client_key = p_client_key and p.race_id = v_run.race_id
    ) then
      return query select 'race_done'::text, null::boolean, null::int, null::boolean;
      return;
    end if;
    v_in_order := false;
  else
    if exists (
      select 1 from uwusort_plays p
      where p.client_key = p_client_key and p.race_id is null
        and p.mode = p_mode and p.difficulty = p_difficulty and p.level = p_level
    ) then
      return query select 'level_done'::text, null::boolean, null::int, null::boolean;
      return;
    end if;

    v_in_order := p_level = 1 or exists (
      select 1 from uwusort_plays p
      where p.client_key = p_client_key and p.race_id is null
        and p.mode = p_mode and p.difficulty = p_difficulty
        and p.level = p_level - 1 and p.in_order
    );
  end if;

  if p_run_id is not null then
    update uwusort_runs r set used = true where r.id = p_run_id;
  end if;

  insert into uwusort_plays (
    id, client_key, mode, difficulty, level, seed, run_id, timed, score, moves, undos, hints,
    duration_ms, log, in_order, started_at, played_at, race_id
  )
  values (
    p_id, p_client_key, p_mode, p_difficulty, p_level, p_seed, p_run_id, p_run_id is not null, p_score, p_moves,
    p_undos, p_hints, p_duration_ms, p_log, v_in_order, v_run.created_at, p_played_at, v_run.race_id
  );

  return query select 'ok'::text, v_in_order, p_score, p_run_id is not null;
end;
$$;

-- 001's uwusort_name, with a match branch. A solo play is named and ranked
-- as before, but only solo plays count in its standings. A match play is
-- named and ranked on the match board of its mode and difficulty: best_score
-- and best_rank are its standing there, and total, levels, total_rank,
-- top_level and level_rank are null (a match has none of them).
--
--   ok, already_named, not_found, overlap
create or replace function uwusort_name(p_id uuid, p_client_key text, p_name text)
returns table (
  status text,
  name text,
  score int,
  best_score int,
  best_rank bigint,
  total bigint,
  levels int,
  total_rank bigint,
  top_level int,
  level_rank bigint
)
language plpgsql
volatile
as $$
#variable_conflict use_column
declare
  v_play uwusort_plays%rowtype;
  v_best int;
  v_best_at timestamptz;
  v_total bigint;
  v_levels int;
  v_top int;
  v_top_at timestamptz;
begin
  select * into v_play from uwusort_plays p
  where p.id = p_id and p.client_key = p_client_key
  for update;
  if not found then
    status := 'not_found';
    return next;
    return;
  end if;
  if v_play.name is not null then
    status := 'already_named';
    name := v_play.name;
    return next;
    return;
  end if;

  -- One name at a time, so two levels named together cannot both miss each
  -- other in the overlap check.
  perform pg_advisory_xact_lock(hashtext('uwusort_name:' || lower(p_name)));

  if v_play.started_at is not null and exists (
    select 1 from uwusort_plays p
    where p.name is not null
      and lower(p.name) = lower(p_name)
      and p.started_at is not null
      and p.id <> p_id
      and p.started_at < v_play.started_at + make_interval(secs => v_play.duration_ms / 1000.0)
      and p.started_at + make_interval(secs => p.duration_ms / 1000.0) > v_play.started_at
  ) then
    status := 'overlap';
    return next;
    return;
  end if;

  update uwusort_plays p set name = p_name, named_at = now() where p.id = p_id;

  if v_play.race_id is not null then
    select p.score, p.named_at into v_best, v_best_at
    from uwusort_plays p
    where p.race_id is not null and p.mode = v_play.mode and p.difficulty = v_play.difficulty
      and p.name is not null and lower(p.name) = lower(p_name)
    order by p.score desc, p.named_at asc
    limit 1;

    status := 'ok';
    name := p_name;
    score := v_play.score;
    best_score := v_best;
    best_rank := (
      select count(*) + 1
      from uwusort_leaderboard_match b
      where b.mode = v_play.mode and b.difficulty = v_play.difficulty
        and lower(b.name) <> lower(p_name)
        and (b.score > v_best or (b.score = v_best and b.named_at < v_best_at))
    );
    total := null;
    levels := null;
    total_rank := null;
    top_level := null;
    level_rank := null;
    return next;
    return;
  end if;

  select p.score, p.named_at into v_best, v_best_at
  from uwusort_plays p
  where p.race_id is null and p.mode = v_play.mode and p.name is not null and lower(p.name) = lower(p_name)
  order by p.score desc, p.named_at asc
  limit 1;

  select sum(p.score)::bigint, count(*)::int into v_total, v_levels
  from uwusort_plays p
  where p.race_id is null and p.mode = v_play.mode and p.name is not null and lower(p.name) = lower(p_name);

  select p.level, p.named_at into v_top, v_top_at
  from uwusort_plays p
  where p.race_id is null and p.mode = v_play.mode and p.difficulty = v_play.difficulty and p.in_order
    and p.name is not null and lower(p.name) = lower(p_name)
  order by p.level desc, p.named_at asc
  limit 1;

  status := 'ok';
  name := p_name;
  score := v_play.score;
  best_score := v_best;
  best_rank := (
    select count(*) + 1
    from uwusort_leaderboard_best b
    where b.mode = v_play.mode
      and (b.score > v_best or (b.score = v_best and b.named_at < v_best_at))
  );
  total := v_total;
  levels := v_levels;
  total_rank := (
    select count(*) + 1
    from uwusort_leaderboard_total t
    where t.mode = v_play.mode
      and lower(t.name) <> lower(p_name)
      and (
        t.total > v_total
        or (t.total = v_total and t.levels < v_levels)
        -- This name's total was only just reached, so an equal one got there first.
        or (t.total = v_total and t.levels = v_levels)
      )
  );
  top_level := v_top;
  level_rank := case when v_top is null then null else (
    select count(*) + 1
    from uwusort_leaderboard_level l
    where l.mode = v_play.mode and l.difficulty = v_play.difficulty
      and (l.level > v_top or (l.level = v_top and l.named_at < v_top_at))
  ) end;
  return next;
end;
$$;

-- 003's match skill ranks against the solo Best board, so it counts solo
-- plays only.
create or replace function uwusort_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select p.mode, max(p.score) as score
    from uwusort_plays p
    where p.client_key = p_client_key and p.name is not null and p.race_id is null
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

alter table uwusort_plays enable row level security;

-- Service role only.
revoke all on function uwusort_record(uuid, text, text, text, int, text, uuid, int, int, int, int, int, jsonb, timestamptz, int, int) from public, anon, authenticated;
revoke all on function uwusort_name(uuid, text, text) from public, anon, authenticated;
revoke all on function uwusort_match_skill(text) from public, anon, authenticated;
grant execute on function uwusort_record(uuid, text, text, text, int, text, uuid, int, int, int, int, int, jsonb, timestamptz, int, int) to service_role;
grant execute on function uwusort_name(uuid, text, text) to service_role;
grant execute on function uwusort_match_skill(text) to service_role;

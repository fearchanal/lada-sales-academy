begin;

-- Keep the existing accounts, profiles, trainings and historical reviews.
create schema if not exists academy_private;
revoke all on schema academy_private from public;

-- Existing policies depend on this function by object ID. Moving it removes the public RPC.
alter function public.is_admin() set schema academy_private;
revoke all on function academy_private.is_admin() from public, anon, authenticated;
grant execute on function academy_private.is_admin() to authenticated;
revoke all on function public.rls_auto_enable() from public, anon, authenticated;

create or replace function academy_private.has_role(expected text)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and role::text = expected
  );
$$;

revoke all on function academy_private.has_role(text) from public;
grant usage on schema academy_private to authenticated;
grant execute on function academy_private.has_role(text) to authenticated;

create table if not exists public.academy_rubrics (
  id text primary key check (length(id) between 1 and 100),
  title text not null,
  criteria jsonb not null check (jsonb_typeof(criteria) = 'array'),
  penalties jsonb not null check (jsonb_typeof(penalties) = 'array'),
  version_at timestamptz not null default now()
);

create table if not exists public.academy_tasks (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references public.profiles(id),
  created_by uuid not null default auth.uid() references public.profiles(id),
  kind text not null check (kind in ('training', 'task', 'plan')),
  title text not null check (length(btrim(title)) between 1 and 180),
  description text not null default '' check (length(description) <= 12000),
  success_criteria text not null default '' check (length(success_criteria) <= 4000),
  due_date date,
  parameters jsonb check (parameters is null or jsonb_typeof(parameters) = 'object'),
  source_training_id uuid references public.trainings(id),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  check ((kind = 'training') = (parameters is not null)),
  check (kind <> 'training' or completed_at is null)
);

alter table public.trainings
  add column if not exists academy_task_id uuid references public.academy_tasks(id),
  add column if not exists academy_request_id uuid,
  add column if not exists academy_report text,
  add column if not exists academy_shared_url text;

create unique index if not exists academy_training_task_once
  on public.trainings (academy_task_id) where academy_task_id is not null;
create unique index if not exists academy_training_request_once
  on public.trainings (seller_id, academy_request_id) where academy_request_id is not null;
create index if not exists academy_trainings_seller_date on public.trainings (seller_id, created_at desc);
create index if not exists academy_tasks_seller_date on public.academy_tasks (seller_id, created_at desc);

create table if not exists public.academy_evaluations (
  training_id uuid primary key references public.trainings(id),
  reviewer_id uuid not null default auth.uid() references public.profiles(id),
  rubric_id text references public.academy_rubrics(id),
  criterion_marks jsonb not null default '{}' check (jsonb_typeof(criterion_marks) = 'object'),
  penalty_marks jsonb not null default '{}' check (jsonb_typeof(penalty_marks) = 'object'),
  strengths text not null default '' check (length(strengths) <= 8000),
  mistakes text not null default '' check (length(mistakes) <= 8000),
  recommendations text not null check (length(btrim(recommendations)) between 1 and 8000),
  manager_actions text not null check (length(btrim(manager_actions)) between 1 and 8000),
  base_score numeric,
  max_score numeric,
  score numeric,
  stage_scores jsonb not null default '{}',
  updated_at timestamptz not null default now()
);

-- Keep earlier policies in place. These restrictive policies cap existing grants and policies.
alter table public.profiles enable row level security;
alter table public.trainings enable row level security;
alter table public.reviews enable row level security;
alter table public.checklists enable row level security;
alter table public.assignments enable row level security;
alter table public.learning_plans enable row level security;
alter table public.academy_tasks enable row level security;
alter table public.academy_evaluations enable row level security;
alter table public.academy_rubrics enable row level security;

revoke all on public.profiles, public.trainings, public.reviews, public.checklists,
  public.assignments, public.learning_plans, public.academy_tasks, public.academy_evaluations,
  public.academy_rubrics from public, anon, authenticated;

grant select (id, full_name, role) on public.profiles to authenticated;
grant select on public.trainings, public.reviews, public.checklists, public.assignments,
  public.learning_plans, public.academy_tasks, public.academy_evaluations, public.academy_rubrics to authenticated;
grant insert (seller_id, direction, car_model, difficulty, customer_type, reply_limit,
  game_format, prompt, dialogue, outcome, academy_task_id, academy_request_id,
  academy_report, academy_shared_url) on public.trainings to authenticated;
grant insert (id, seller_id, kind, title, description, success_criteria, due_date, parameters,
  source_training_id) on public.academy_tasks to authenticated;
grant update (completed_at) on public.academy_tasks to authenticated;
grant insert (training_id, rubric_id, criterion_marks, penalty_marks, strengths, mistakes,
  recommendations, manager_actions) on public.academy_evaluations to authenticated;
grant update (rubric_id, criterion_marks, penalty_marks, strengths, mistakes,
  recommendations, manager_actions) on public.academy_evaluations to authenticated;

create policy academy_profile_access on public.profiles as restrictive for select to authenticated
  using (id = (select auth.uid()) or (select academy_private.has_role('admin')));
create policy academy_profile_read on public.profiles for select to authenticated
  using (id = (select auth.uid()) or (select academy_private.has_role('admin')));

create policy academy_training_access on public.trainings as restrictive for select to authenticated
  using ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));
create policy academy_training_read on public.trainings for select to authenticated
  using ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));
create policy academy_training_insert_access on public.trainings as restrictive for insert to authenticated
  with check ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));
create policy academy_training_insert on public.trainings for insert to authenticated
  with check ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));

create policy academy_legacy_review_access on public.reviews as restrictive for select to authenticated
  using ((select academy_private.has_role('admin')) or
    (confirmed is true and exists (select 1 from public.trainings t where t.id = training_id)));
create policy academy_legacy_review_read on public.reviews for select to authenticated
  using ((select academy_private.has_role('admin')) or
    (confirmed is true and exists (select 1 from public.trainings t where t.id = training_id)));
create policy academy_legacy_checklist_access on public.checklists as restrictive for select to authenticated
  using ((select academy_private.has_role('admin')));
create policy academy_legacy_checklist_read on public.checklists for select to authenticated
  using ((select academy_private.has_role('admin')));
create policy academy_legacy_assignment_access on public.assignments as restrictive for select to authenticated
  using ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));
create policy academy_legacy_assignment_read on public.assignments for select to authenticated
  using ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));
create policy academy_legacy_plan_access on public.learning_plans as restrictive for select to authenticated
  using ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));
create policy academy_legacy_plan_read on public.learning_plans for select to authenticated
  using ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));

create policy academy_rubric_read on public.academy_rubrics for select to authenticated
  using ((select academy_private.has_role('admin')));
create policy academy_task_read on public.academy_tasks for select to authenticated
  using ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin')));
create policy academy_task_insert on public.academy_tasks for insert to authenticated
  with check (
    (select academy_private.has_role('admin')) and created_by = (select auth.uid()) and
    exists (select 1 from public.profiles p where p.id = seller_id and p.role::text = 'seller') and
    (source_training_id is null or exists (
      select 1 from public.trainings t where t.id = source_training_id and t.seller_id = academy_tasks.seller_id
    ))
  );
create policy academy_task_complete on public.academy_tasks for update to authenticated
  using (completed_at is null and kind in ('task', 'plan') and
    ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin'))))
  with check (completed_at is not null and kind in ('task', 'plan') and
    ((seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))) or (select academy_private.has_role('admin'))));

create policy academy_review_read on public.academy_evaluations for select to authenticated
  using (exists (select 1 from public.trainings t where t.id = training_id));
create policy academy_review_insert on public.academy_evaluations for insert to authenticated
  with check ((select academy_private.has_role('admin')) and reviewer_id = (select auth.uid()));
create policy academy_review_update on public.academy_evaluations for update to authenticated
  using ((select academy_private.has_role('admin')))
  with check ((select academy_private.has_role('admin')) and reviewer_id = (select auth.uid()));

create or replace function academy_private.stamp_task_completion()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.completed_at is null and new.completed_at is not null then
    new.completed_at := now();
  end if;
  return new;
end;
$$;
revoke all on function academy_private.stamp_task_completion() from public;
create trigger academy_stamp_task_completion before update of completed_at on public.academy_tasks
for each row execute function academy_private.stamp_task_completion();

create or replace function academy_private.validate_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  task public.academy_tasks%rowtype;
begin
  if not exists (select 1 from public.profiles where id = new.seller_id and role::text = 'seller') then
    raise exception 'Тренировка должна принадлежать продавцу';
  end if;
  if new.dialogue is null or length(btrim(new.dialogue)) = 0 or length(new.dialogue) > 250000
    or coalesce(length(new.academy_report), 0) > 25000 or coalesce(length(new.outcome), 0) > 2000
    or coalesce(length(new.prompt), 0) > 25000 then
    raise exception 'Проверьте диалог и длину полей результата';
  end if;
  if new.academy_shared_url is not null and new.academy_shared_url
      !~ '^https://(chatgpt\.com|chat\.openai\.com)/share/[A-Za-z0-9_-]{1,120}/?$' then
    raise exception 'Ссылка должна вести на опубликованный диалог ChatGPT';
  end if;
  if new.academy_task_id is not null then
    select * into task from public.academy_tasks where id = new.academy_task_id;
    if not found or task.kind <> 'training' or task.seller_id <> new.seller_id or
      task.parameters->>'direction' is distinct from new.direction::text or
      task.parameters->>'car_model' is distinct from new.car_model::text or
      task.parameters->>'difficulty' is distinct from new.difficulty::text or
      task.parameters->>'customer_type' is distinct from new.customer_type::text or
      task.parameters->>'reply_limit' is distinct from new.reply_limit::text or
      task.parameters->>'game_format' is distinct from new.game_format::text then
      raise exception 'Результат не соответствует назначенной тренировке';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function academy_private.validate_submission() from public;
create trigger academy_validate_submission before insert on public.trainings
for each row execute function academy_private.validate_submission();

-- These are the exact workbook stage names. A focused exercise only scores its applicable stage.
create or replace function academy_private.scoring_block(direction text)
returns text language sql immutable set search_path = '' as $$
  select case direction
    when 'Полный цикл продажи' then '*'
    when 'Контакт' then 'Контакт'
    when 'Выявление потребностей' then 'Выявление потребностей'
    when 'Презентация' then 'Презентация'
    when 'Конкуренты' then 'Конкурентная работа'
    when 'Тест-драйв' then 'Тест-драйв'
    when 'Трейд-ин' then 'Trade-in'
    when 'Кредит' then 'Кредит / финпродукты'
    when 'Переговоры и торг' then 'Переговоры / торг'
    when 'Закрытие сделки' then 'Закрытие'
  end
$$;
revoke all on function academy_private.scoring_block(text) from public;

create or replace function academy_private.score_evaluation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  rubric public.academy_rubrics%rowtype;
  entry jsonb;
  mark jsonb;
  block text;
  stage text;
  stage_total jsonb;
  allowed_count int := 0;
  applied_count int := 0;
  fact text;
  penalty_total numeric := 0;
begin
  new.reviewer_id := auth.uid();
  new.updated_at := clock_timestamp();
  new.base_score := null;
  new.max_score := null;
  new.score := null;
  new.stage_scores := '{}'::jsonb;
  if new.rubric_id is null then
    if new.criterion_marks <> '{}'::jsonb or new.penalty_marks <> '{}'::jsonb then
      raise exception 'Для баллов требуется исходный чек-лист';
    end if;
    return new;
  end if;

  select * into rubric from public.academy_rubrics where id = new.rubric_id;
  if not found then raise exception 'Чек-лист не найден'; end if;
  select academy_private.scoring_block(t.direction::text) into block
    from public.trainings t where t.id = new.training_id;
  if block is null then raise exception 'Для этого упражнения предусмотрен разбор без баллов'; end if;
  new.base_score := 0;
  new.max_score := 0;
  for entry in select value from jsonb_array_elements(rubric.criteria) loop
    if block = '*' or entry->>'stage' = block then
      allowed_count := allowed_count + 1;
      mark := new.criterion_marks->(entry->>'id');
      if jsonb_typeof(mark->'percent') is distinct from 'number' or
          mark->>'percent' not in ('0', '50', '100') or
          jsonb_typeof(mark->'evidence') is distinct from 'string' or
          length(btrim(mark->>'evidence')) not between 1 and 1200 then
        raise exception 'Укажите 0, 50 или 100 процентов и факт по критерию %', entry->>'id';
      end if;
      stage := entry->>'stage';
      stage_total := coalesce(new.stage_scores->stage, '{"score":0,"max":0}'::jsonb);
      new.stage_scores := jsonb_set(new.stage_scores, array[stage], jsonb_build_object(
        'score', (stage_total->>'score')::numeric + (entry->>'max')::numeric * (mark->>'percent')::numeric / 100,
        'max', (stage_total->>'max')::numeric + (entry->>'max')::numeric
      ));
      new.max_score := new.max_score + (entry->>'max')::numeric;
      new.base_score := new.base_score + (entry->>'max')::numeric * (mark->>'percent')::numeric / 100;
    end if;
  end loop;
  if allowed_count = 0 or new.max_score <= 0 or
      (select count(*) from jsonb_object_keys(new.criterion_marks)) <> allowed_count then
    raise exception 'Набор критериев не соответствует этапу игры';
  end if;

  for entry in select value from jsonb_array_elements(rubric.penalties) loop
    if new.penalty_marks ? (entry->>'id') then
      applied_count := applied_count + 1;
      mark := new.penalty_marks->(entry->>'id');
      if jsonb_typeof(mark) is distinct from 'string' or length(btrim(mark #>> '{}')) not between 1 and 1200
        or (block <> '*' and not (entry->'stages' ? block)) then
        raise exception 'Проверьте факт и применимость штрафа %', entry->>'id';
      end if;
      penalty_total := penalty_total + (entry->>'points')::numeric;
    end if;
  end loop;
  if (select count(*) from jsonb_object_keys(new.penalty_marks)) <> applied_count then
    raise exception 'В оценке есть неизвестный штраф';
  end if;
  for fact in select lower(regexp_replace(btrim(value), '[[:space:]]+', ' ', 'g'))
     from jsonb_each_text(new.penalty_marks) group by 1 having count(*) > 1 loop
    raise exception 'Один факт может использоваться только для одного штрафа';
  end loop;
  new.score := greatest(0, new.base_score + penalty_total);
  return new;
end;
$$;
revoke all on function academy_private.score_evaluation() from public;
create trigger academy_score_evaluation before insert or update on public.academy_evaluations
for each row execute function academy_private.score_evaluation();

notify pgrst, 'reload schema';
commit;

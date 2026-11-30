begin;

-- Keep imported model reports separate from the manager's optional evaluations.
create table public.academy_chatgpt_evaluations (
  training_id uuid primary key references public.trainings(id),
  reviewer_id uuid not null references public.profiles(id),
  rubric_id text references public.academy_rubrics(id),
  criterion_marks jsonb not null default '{}' check (jsonb_typeof(criterion_marks) = 'object'),
  penalty_marks jsonb not null default '{}' check (jsonb_typeof(penalty_marks) = 'object'),
  strengths text not null check (length(strengths) between 1 and 4000),
  mistakes text not null check (length(mistakes) between 1 and 4000),
  recommendations text not null check (length(recommendations) between 1 and 4000),
  manager_actions text not null check (length(manager_actions) between 1 and 4000),
  base_score numeric,
  max_score numeric,
  score numeric,
  stage_scores jsonb not null default '{}',
  updated_at timestamptz not null default now()
);

alter table public.academy_chatgpt_evaluations enable row level security;
revoke all on public.academy_chatgpt_evaluations from public, anon, authenticated;
grant select on public.academy_chatgpt_evaluations to authenticated;

create policy academy_chatgpt_evaluation_read on public.academy_chatgpt_evaluations for select to authenticated
  using (exists (select 1 from public.trainings t where t.id = training_id));

create policy academy_rubric_seller_read on public.academy_rubrics for select to authenticated
  using ((select academy_private.has_role('seller')));

create trigger academy_score_chatgpt_evaluation before insert on public.academy_chatgpt_evaluations
for each row execute function academy_private.score_evaluation();

-- The training and its imported assessment are saved in the same transaction.
create function academy_private.import_chatgpt_evaluation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  payload jsonb;
  selected_rubric text;
  required_field text;
begin
  if left(ltrim(coalesce(new.academy_report, '')), 1) <> '{' then
    return new;
  end if;
  begin
    payload := new.academy_report::jsonb;
  exception when invalid_text_representation then
    return new;
  end;
  if payload->>'format' is distinct from 'lada-review-v1' then
    return new;
  end if;

  foreach required_field in array array['strengths','mistakes','recommendations','manager_actions'] loop
    if jsonb_typeof(payload->required_field) is distinct from 'string'
      or length(btrim(payload->>required_field)) not between 1 and 4000 then
      raise exception 'В отчёте ChatGPT не заполнено одно из полей разбора. Скопируйте ответ полностью.';
    end if;
  end loop;
  if not (payload ? 'rubric_id') or jsonb_typeof(payload->'rubric_id') not in ('null', 'string')
    or jsonb_typeof(payload->'criterion_marks') is distinct from 'object'
    or jsonb_typeof(payload->'penalty_marks') is distinct from 'object' then
    raise exception 'Проверьте формат блока JSON из ответа ChatGPT.';
  end if;
  selected_rubric := payload->>'rubric_id';
  if selected_rubric is not null and not exists (select 1 from public.academy_rubrics where id = selected_rubric) then
    raise exception 'Версия конкурсного листа в отчёте не найдена. Сформируйте запрос на разбор заново.';
  end if;

  insert into public.academy_chatgpt_evaluations (
    training_id, reviewer_id, rubric_id, criterion_marks, penalty_marks,
    strengths, mistakes, recommendations, manager_actions
  ) values (
    new.id, auth.uid(), selected_rubric, payload->'criterion_marks', payload->'penalty_marks',
    btrim(payload->>'strengths'), btrim(payload->>'mistakes'),
    btrim(payload->>'recommendations'), btrim(payload->>'manager_actions')
  );
  return new;
end;
$$;
revoke all on function academy_private.import_chatgpt_evaluation() from public, anon, authenticated;

create trigger academy_import_chatgpt_evaluation after insert on public.trainings
for each row execute function academy_private.import_chatgpt_evaluation();

notify pgrst, 'reload schema';
commit;

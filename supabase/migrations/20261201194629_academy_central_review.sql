begin;

create table public.academy_attempts (
  id uuid primary key,
  seller_id uuid not null references public.profiles(id),
  seller_name text not null,
  parameters jsonb not null check (jsonb_typeof(parameters) = 'object'),
  task_id uuid references public.academy_tasks(id),
  material_id uuid references public.academy_knowledge_materials(id),
  checklist_id text not null references public.academy_rubrics(id),
  checklist_version text not null,
  prompt text not null check (length(prompt) between 1 and 25000),
  state text not null default 'registered' check (state in ('registered','pending','returned','clarification','confirmed')),
  source_revision integer not null default 0,
  current_review_id uuid,
  return_comment text,
  created_at timestamptz not null default now()
);
create index academy_attempts_owner on public.academy_attempts(seller_id, created_at desc);
create index academy_attempts_queue on public.academy_attempts(state, created_at desc) where source_revision > 0;

create table public.academy_dialogue_files (
  training_id uuid not null references public.academy_attempts(id),
  revision integer not null,
  game_status text not null check (game_status in ('завершена','прервана')),
  outcome text not null,
  legend jsonb not null,
  turns jsonb not null,
  workbook bytea not null check (octet_length(workbook) between 4 and 2097152),
  submitted_at timestamptz not null default now(),
  primary key (training_id, revision)
);

create table public.academy_review_revisions (
  id uuid primary key default gen_random_uuid(),
  training_id uuid not null references public.academy_attempts(id),
  source_revision integer not null,
  reviewer_id uuid not null references public.profiles(id),
  rubric_id text not null references public.academy_rubrics(id),
  checklist_version text not null,
  analysis_status text not null check (analysis_status in ('ready','requires_clarification')),
  score numeric,
  max_score numeric,
  stage_scores jsonb not null,
  criterion_marks jsonb not null,
  payload jsonb not null,
  fingerprint text not null,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  foreign key (training_id,source_revision) references public.academy_dialogue_files(training_id,revision),
  unique (training_id,source_revision,fingerprint)
);
alter table public.academy_attempts add foreign key (current_review_id) references public.academy_review_revisions(id);
create index academy_review_revisions_training on public.academy_review_revisions(training_id,created_at desc);

create table public.academy_review_events (
  id bigint generated always as identity primary key,
  training_id uuid not null references public.academy_attempts(id),
  reviewer_id uuid not null references public.profiles(id),
  action text not null check (action in ('returned','confirmed')),
  review_id uuid references public.academy_review_revisions(id),
  comment text,
  created_at timestamptz not null default now()
);
create index academy_review_events_training on public.academy_review_events(training_id,created_at desc);

alter table public.academy_attempts enable row level security;
alter table public.academy_dialogue_files enable row level security;
alter table public.academy_review_revisions enable row level security;
alter table public.academy_review_events enable row level security;

revoke all on public.academy_attempts, public.academy_dialogue_files, public.academy_review_revisions,
  public.academy_review_events from public, anon, authenticated;
grant select on public.academy_attempts, public.academy_review_revisions, public.academy_review_events to authenticated;
grant select (training_id,revision,game_status,outcome,legend,turns,submitted_at) on public.academy_dialogue_files to authenticated;

create policy academy_attempts_read on public.academy_attempts for select to authenticated
  using ((select academy_private.has_role('admin')) or
    (seller_id = (select auth.uid()) and (select academy_private.has_role('seller'))));
create policy academy_dialogue_files_read on public.academy_dialogue_files for select to authenticated
  using ((select academy_private.has_role('admin')) or exists (
    select 1 from public.academy_attempts a
    where a.id = training_id and a.seller_id = (select auth.uid()) and a.source_revision = revision
  ));
create policy academy_review_revisions_read on public.academy_review_revisions for select to authenticated
  using ((select academy_private.has_role('admin')) or (confirmed_at is not null and exists (
    select 1 from public.academy_attempts a
    where a.id = training_id and a.seller_id = (select auth.uid()) and a.current_review_id = academy_review_revisions.id
  )));
create policy academy_review_events_read on public.academy_review_events for select to authenticated
  using ((select academy_private.has_role('admin')));

create function academy_private.checklist_version(value timestamptz)
returns text language sql immutable set search_path = '' as $$
  select to_char(value at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

create function academy_private.register_attempt(p_id uuid,p_seller uuid,p_name text,p_params jsonb,p_task uuid,p_material uuid,p_prompt text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  registered public.academy_attempts%rowtype;
  rubric public.academy_rubrics%rowtype;
  surname text;
  assignment public.academy_tasks%rowtype;
begin
  if not (academy_private.has_role('admin') or (p_seller = auth.uid() and academy_private.has_role('seller'))) then
    raise exception 'Недостаточно прав для создания тренировки' using errcode='42501';
  end if;
  select split_part(btrim(full_name), ' ', 1) into surname from public.profiles where id=p_seller and role::text='seller';
  if surname is null or p_name is distinct from surname then raise exception 'Проверьте фамилию продавца'; end if;
  if jsonb_typeof(p_params) is distinct from 'object' or not (p_params ?& array['direction','car_model','difficulty','customer_type','reply_limit','game_format'])
    or p_params->>'direction' not in ('Полный цикл продажи','Контакт','Выявление потребностей','Презентация','Конкуренты','Тест-драйв',
      'Трейд-ин','Кредит','Коммерческое предложение','Переговоры и торг','Закрытие сделки','Возражения','Телефонный звонок')
    or p_params->>'car_model' not in ('Случайная','Granta','Vesta','Iskra','Largus','Niva Legend','Niva Travel','Aura')
    or p_params->>'difficulty' not in ('Лёгкая','Средняя','Высокая','Случайная')
    or p_params->>'game_format' not in ('Текст','Голос')
    or coalesce(p_params->>'reply_limit','') not in ('','15','25','40','60')
    or not coalesce(p_params->>'customer_type','') in ('Случайный','Семейный','Рациональный','Недоверчивый',
      'Сравнивает конкурентов','Ограниченный бюджет','Для работы','Первый новый автомобиль','Город и дача')
    or exists (select 1 from jsonb_each(p_params) item where item.key <> 'reply_limit' and jsonb_typeof(item.value) <> 'string') then
    raise exception 'Некорректные параметры тренировки';
  end if;
  if p_task is not null then
    select * into assignment from public.academy_tasks where id=p_task;
    if not found or assignment.kind <> 'training' or assignment.seller_id <> p_seller
      or assignment.knowledge_material_id is distinct from p_material
      or assignment.parameters->>'direction' is distinct from p_params->>'direction'
      or (p_material is null and assignment.parameters is distinct from p_params)
      or exists (select 1 from public.trainings where academy_task_id=p_task) then
      raise exception 'Назначение недоступно или уже выполнено';
    end if;
  end if;
  if p_material is not null and not exists (select 1 from public.academy_knowledge_materials
    where id=p_material and status='published' and (p_task is not null or practice_direction=p_params->>'direction')) then
    raise exception 'Материал скрыт или не соответствует тренировке';
  end if;
  select * into strict rubric from public.academy_rubrics order by version_at desc,id desc limit 1;
  insert into public.academy_attempts(id,seller_id,seller_name,parameters,task_id,material_id,checklist_id,checklist_version,prompt)
  values(p_id,p_seller,p_name,p_params,p_task,p_material,rubric.id,academy_private.checklist_version(rubric.version_at),p_prompt)
  on conflict (id) do nothing;
  select * into registered from public.academy_attempts where id=p_id;
  if registered.seller_id is distinct from p_seller or registered.parameters is distinct from p_params
    or registered.task_id is distinct from p_task or registered.material_id is distinct from p_material
    or registered.prompt is distinct from p_prompt then raise exception 'Номер уже отведён другой тренировке'; end if;
  return p_id;
end;
$$;

create function academy_private.submit_dialogue(p_id uuid,p_parameters jsonb,p_legend jsonb,p_turns jsonb,p_workbook text,p_expected integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  a public.academy_attempts%rowtype;
  prior public.academy_dialogue_files%rowtype;
  raw_file bytea;
  dialogue_text text;
  invalid boolean;
  status_text text := p_parameters->>'status';
  result_text text := btrim(p_parameters->>'outcome');
begin
  select * into a from public.academy_attempts where id=p_id for update;
  if not found or a.seller_id is distinct from auth.uid() or not academy_private.has_role('seller') then
    raise exception 'Диалог может отправить только продавец, которому принадлежит тренировка';
  end if;
  if p_parameters->>'schema_version' is distinct from '1.0' or p_parameters->>'training_id' is distinct from a.id::text
    or p_parameters->>'seller_id' is distinct from a.seller_id::text or p_parameters->>'seller_name' is distinct from a.seller_name
    or p_parameters->>'mode' is distinct from a.parameters->>'direction'
    or exists (select 1 from unnest(array['car_model','difficulty','customer_type','game_format']) k
      where p_parameters->>k is distinct from a.parameters->>k) then
    raise exception 'Номер, продавец или параметры файла отличаются от зарегистрированной тренировки';
  end if;
  if not coalesce(status_text in ('завершена','прервана'),false) or not coalesce(length(result_text) between 1 and 2000,false)
    or jsonb_typeof(p_legend) is distinct from 'array' or jsonb_array_length(p_legend) not between 10 and 30
    or jsonb_typeof(p_turns) is distinct from 'array' or jsonb_array_length(p_turns) not between 1 and 500
    or not coalesce(length(p_workbook) between 8 and 2796204,false) then raise exception 'Проверьте легенду, итог и полноту диалога'; end if;
  if exists (select 1 from jsonb_array_elements(p_legend) item where
    not coalesce(length(btrim(item->>'parameter')) between 1 and 180,false)
    or not coalesce(length(btrim(item->>'value')) between 1 and 4000,false)) then raise exception 'Проверьте параметры легенды'; end if;
  select bool_or((item->>'turn_id') is distinct from n::text or not coalesce((item->>'role') in ('seller','customer'),false)
    or not coalesce(length(btrim(item->>'text')) between 1 and 32767,false)),
    string_agg('[#' || n || '] ' || case item->>'role' when 'seller' then 'Продавец' else 'Клиент' end || ': ' || (item->>'text'), E'\n\n' order by n)
    into invalid,dialogue_text from jsonb_array_elements(p_turns) with ordinality as turns(item,n);
  if invalid or length(dialogue_text)>250000 or not exists(select 1 from jsonb_array_elements(p_turns) item where item->>'role'='customer')
    or (status_text='завершена' and not exists(select 1 from jsonb_array_elements(p_turns) item where item->>'role'='seller')) then
    raise exception 'Проверьте нумерацию и роли реплик';
  end if;
  raw_file := decode(p_workbook,'base64');
  if substring(raw_file from 1 for 4) <> decode('504b0304','hex') then raise exception 'Нужен исходный файл Excel XLSX'; end if;
  select * into prior from public.academy_dialogue_files where training_id=p_id and revision=a.source_revision;
  if found and prior.workbook=raw_file and a.state <> 'returned' then return prior.revision; end if;
  if a.source_revision is distinct from p_expected then raise exception 'Тренировка уже обновилась. Повторите предпросмотр'; end if;
  if a.state not in ('registered','returned') then raise exception 'Диалог уже отправлен. Заменить файл можно после возврата РОПом'; end if;
  if found and prior.workbook=raw_file then raise exception 'После возврата загрузите исправленный диалог'; end if;
  if a.source_revision=0 then
    insert into public.trainings(id,seller_id,direction,car_model,difficulty,customer_type,reply_limit,game_format,
      prompt,dialogue,outcome,academy_task_id,academy_request_id,knowledge_material_id)
    values(p_id,a.seller_id,a.parameters->>'direction',a.parameters->>'car_model',a.parameters->>'difficulty',
      a.parameters->>'customer_type',nullif(a.parameters->>'reply_limit','')::integer,a.parameters->>'game_format',
      a.prompt,dialogue_text,result_text,a.task_id,p_id,a.material_id);
  else
    update public.trainings set dialogue=dialogue_text,outcome=result_text where id=p_id;
  end if;
  insert into public.academy_dialogue_files(training_id,revision,game_status,outcome,legend,turns,workbook)
  values(p_id,a.source_revision+1,status_text,result_text,p_legend,p_turns,raw_file);
  update public.academy_attempts set source_revision=a.source_revision+1,state='pending',return_comment=null where id=p_id;
  return a.source_revision+1;
end;
$$;

create function academy_private.review_number(value jsonb)
returns numeric language plpgsql immutable set search_path = '' as $$
begin
  if value is null or value='null'::jsonb then return null; end if;
  if jsonb_typeof(value) <> 'number' then raise exception 'Баллы должны быть числами'; end if;
  return (value #>> '{}')::numeric;
end;
$$;

create function academy_private.review_check(a public.academy_attempts,p_document jsonb)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  meta jsonb := p_document->'parameters';
  overall jsonb := p_document->'overall';
  rubric public.academy_rubrics%rowtype;
  source jsonb;
  block text := academy_private.scoring_block(a.parameters->>'direction');
  item jsonb;
  criterion jsonb;
  matched jsonb;
  base numeric := 0;
  max_points numeric := 0;
  deductions numeric := 0;
  award numeric;
  ceiling numeric;
  final_score numeric;
  stage text;
  stage_scores jsonb := '{}'::jsonb;
  criterion_marks jsonb := '{}'::jsonb;
  expected jsonb := '{}'::jsonb;
  stage_total jsonb;
  unchecked boolean := false;
  item_id text;
  item_status text;
  previous_facts text[] := '{}';
  fact text;
  quote text;
  sheet text;
  col text;
  columns text[];
  max_turn integer;
  refs jsonb;
begin
  if p_document is null or length(p_document::text)>240000
    or meta->>'schema_version' is distinct from '1.0' or meta->>'training_id' is distinct from a.id::text
    or meta->>'seller_id' is distinct from a.seller_id::text or meta->>'seller_name' is distinct from a.seller_name
    or meta->>'mode' is distinct from a.parameters->>'direction'
    or meta->>'checklist_id' is distinct from a.checklist_id or meta->>'checklist_version' is distinct from a.checklist_version
    or not coalesce(meta->>'analysis_status' in ('ready','requires_clarification'),false) then
    raise exception 'Проверьте идентификаторы, статус и версию чек-листа анализа';
  end if;
  if not coalesce(length(btrim(overall->>'outcome')) between 1 and 8000,false)
    or not coalesce(length(btrim(overall->>'strengths')) between 1 and 8000,false)
    or not coalesce(length(btrim(overall->>'conclusion')) between 1 and 8000,false) then raise exception 'Заполните общий результат анализа'; end if;
  select * into strict rubric from public.academy_rubrics where id=a.checklist_id;
  select turns into strict source from public.academy_dialogue_files where training_id=a.id and revision=a.source_revision;
  max_turn:=jsonb_array_length(source);

  foreach sheet in array array['checklist','errors','recommendations','competencies','seller_tasks','manager_tasks'] loop
    if jsonb_typeof(p_document->sheet) is distinct from 'array' or jsonb_array_length(p_document->sheet)>180 then
      raise exception 'Проверьте состав листов анализа';
    end if;
    columns:=case sheet
      when 'checklist' then array['criterion_id','criterion','status','justification']
      when 'errors' then array['skill','quote','mistake','consequence','correct_action','priority']
      when 'recommendations' then array['skill','situation','recommended_action','example_phrase','purpose']
      when 'competencies' then array['skill','status','justification']
      else array['skill','task','success_criteria','priority'] end;
    for item in select value from jsonb_array_elements(p_document->sheet) loop
      foreach col in array columns loop
        if not coalesce(jsonb_typeof(item->col)='string' and length(btrim(item->>col)) between 1 and 8000,false)
          and not (col='quote' and item->>'status'='Не проверено') then raise exception 'В анализе не заполнено поле %',col; end if;
      end loop;
      if sheet in ('checklist','errors') then
        refs:=item->'turn_ids';
        if jsonb_typeof(refs) is distinct from 'array' or jsonb_array_length(refs)>50 or exists (
          select 1 from jsonb_array_elements(refs) ref where ref::text !~ '^[1-9][0-9]{0,2}$'
            or (case when ref::text ~ '^[1-9][0-9]{0,2}$' then ref::text::integer else 0 end) not between 1 and max_turn
        ) then raise exception 'В анализе указан номер реплики, которой нет в диалоге'; end if;
        if item->>'status' is distinct from 'Не проверено' and jsonb_array_length(refs)=0 then
          raise exception 'Укажите реплики, подтверждающие вывод анализа'; end if;
        quote:=btrim(item->>'quote');
        if quote<>'' and not exists (select 1 from jsonb_array_elements(refs) ref
          where strpos(source->((ref::text)::integer-1)->>'text',quote)>0) then
          raise exception 'Цитата не совпадает с дословной репликой диалога'; end if;
      end if;
    end loop;
  end loop;

  for item in select value from jsonb_array_elements(p_document->'checklist') loop
    item_id:=item->>'criterion_id';
    item_status:=item->>'status';
    if expected ? item_id then raise exception 'Критерий % повторяется',item_id; end if;
    expected:=expected || jsonb_build_object(item_id,true);
    award:=academy_private.review_number(item->'score');
    ceiling:=academy_private.review_number(item->'max_score');
    if item_id like 'penalty:%' then
      select value into matched from jsonb_array_elements(rubric.penalties) where value->>'id'=substring(item_id from 9);
      if not found or block is null or (block<>'*' and not matched->'stages' ? block)
        or item_status<>'Штраф' or ceiling is not null or award is distinct from (matched->>'points')::numeric
        or item->>'criterion' is distinct from matched->>'title' then raise exception 'Проверьте утверждённый штраф %',item_id; end if;
      fact:=lower(regexp_replace(btrim(item->>'quote'),'[[:space:]]+',' ','g'));
      if fact=any(previous_facts) then raise exception 'Одна цитата не может обосновывать два штрафа'; end if;
      previous_facts:=array_append(previous_facts,fact);
      deductions:=deductions+award;
    else
      select value into criterion from jsonb_array_elements(rubric.criteria) where value->>'id'=item_id;
      if not found or block is null or (block<>'*' and criterion->>'stage'<>block)
        or ceiling is distinct from (criterion->>'max')::numeric or item->>'criterion' is distinct from criterion->>'title' then
        raise exception 'Критерий % не соответствует утверждённому чек-листу',item_id; end if;
      max_points:=max_points+ceiling;
      if item_status='Не проверено' then
        if award is not null then raise exception 'Нельзя оценить непроверенный критерий %',item_id; end if;
        unchecked:=true;
        continue;
      end if;
      if award is null or not (
        (award=ceiling and item_status='Выполнено') or (award=ceiling/2 and item_status='Частично')
        or (award=0 and item_status='Не выполнено')
      ) then raise exception 'Критерий % допускает 0, 50 или 100 процентов от максимума',item_id; end if;
      base:=base+award;
      stage:=criterion->>'stage';
      stage_total:=coalesce(stage_scores->stage,'{"score":0,"max":0}');
      stage_scores:=jsonb_set(stage_scores,array[stage],jsonb_build_object(
        'score',(stage_total->>'score')::numeric+award,'max',(stage_total->>'max')::numeric+ceiling));
      criterion_marks:=criterion_marks||jsonb_build_object(item_id,jsonb_build_object(
        'percent',award*100/ceiling,'evidence',item->>'justification'));
    end if;
  end loop;
  if block is not null and exists (select 1 from jsonb_array_elements(rubric.criteria) where
    (block='*' or value->>'stage'=block) and not expected ? (value->>'id')) then raise exception 'В анализе отсутствуют применимые критерии'; end if;
  if block is not null and not unchecked and meta->>'analysis_status'='ready' then final_score:=greatest(0,base+deductions);
  else max_points:=null; end if;
  if academy_private.review_number(overall->'score') is distinct from final_score
    or academy_private.review_number(overall->'max_score') is distinct from max_points then raise exception 'Итоговые баллы не совпадают с методикой чек-листа'; end if;

  expected:='{}';
  for item in select value from jsonb_array_elements(p_document->'competencies') loop
    stage:=item->>'skill';
    item_status:=item->>'status';
    if expected ? stage or item_status not in ('Проверено','Не проверено') then raise exception 'Проверьте статус компетенции %',stage; end if;
    expected:=expected || jsonb_build_object(stage,true);
    award:=academy_private.review_number(item->'score');
    ceiling:=academy_private.review_number(item->'max_score');
    stage_total:=stage_scores->stage;
    if item_status='Не проверено' and stage_total is not null then raise exception 'Компетенция % проверялась',stage; end if;
    if award is distinct from (stage_total->>'score')::numeric or ceiling is distinct from (stage_total->>'max')::numeric then
      raise exception 'Баллы компетенции % не совпадают с наблюдаемыми критериями',stage;
    end if;
  end loop;
  if exists (select 1 from jsonb_object_keys(stage_scores) k where not expected ? k) then raise exception 'Укажите все проверенные компетенции'; end if;
  return jsonb_build_object('score',final_score,'max_score',max_points,'stage_scores',stage_scores,'criterion_marks',criterion_marks);
end;
$$;

create function academy_private.review_operation(p_id uuid,p_expected integer,p_operation text,p_document jsonb,p_comment text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.academy_attempts%rowtype;
  calculated jsonb;
  saved public.academy_review_revisions%rowtype;
  document_digest text;
  analysis_state text := p_document->'parameters'->>'analysis_status';
begin
  if not academy_private.has_role('admin') then raise exception 'Подтверждать оценки может только РОП' using errcode='42501'; end if;
  select * into a from public.academy_attempts where id=p_id for update;
  if not found or a.source_revision=0 or a.source_revision is distinct from p_expected or a.state='returned' then
    raise exception 'Диалог изменился или возвращён продавцу. Откройте актуальную версию';
  end if;
  if p_operation='return' then
    if not coalesce(length(btrim(p_comment)) between 1 and 4000,false) then raise exception 'Укажите, что продавцу нужно исправить'; end if;
    insert into public.academy_review_events(training_id,reviewer_id,action,review_id,comment)
      values(p_id,auth.uid(),'returned',a.current_review_id,btrim(p_comment));
    update public.academy_attempts set state='returned',return_comment=btrim(p_comment),current_review_id=null where id=p_id;
    return jsonb_build_object('state','returned');
  end if;
  if p_operation not in ('preview','draft','confirm') then raise exception 'Неизвестное действие'; end if;
  calculated:=academy_private.review_check(a,p_document);
  if p_operation='preview' then return calculated; end if;
  if p_operation='confirm' and analysis_state<>'ready' then raise exception 'Анализ, требующий уточнения, нельзя подтвердить'; end if;
  document_digest:=md5(p_document::text);
  insert into public.academy_review_revisions(training_id,source_revision,reviewer_id,rubric_id,checklist_version,analysis_status,
    score,max_score,stage_scores,criterion_marks,payload,fingerprint)
  values(p_id,p_expected,auth.uid(),a.checklist_id,a.checklist_version,analysis_state,
    (calculated->>'score')::numeric,(calculated->>'max_score')::numeric,calculated->'stage_scores',calculated->'criterion_marks',p_document,document_digest)
  on conflict (training_id,source_revision,fingerprint) do nothing;
  select * into strict saved from public.academy_review_revisions r where
    r.training_id=p_id and r.source_revision=p_expected and r.fingerprint=document_digest;
  if p_operation='draft' then
    if analysis_state='requires_clarification' and a.current_review_id is null then
      update public.academy_attempts set state='clarification' where id=p_id;
    end if;
  elsif a.current_review_id is distinct from saved.id then
    if saved.confirmed_at is not null then raise exception 'Эта версия уже подтверждалась. Выберите новый анализ'; end if;
    update public.academy_review_revisions set confirmed_at=now(),reviewer_id=auth.uid() where id=saved.id;
    update public.academy_attempts set state='confirmed',current_review_id=saved.id,return_comment=null where id=p_id;
    insert into public.academy_review_events(training_id,reviewer_id,action,review_id) values(p_id,auth.uid(),'confirmed',saved.id);
  end if;
  return calculated||jsonb_build_object('id',saved.id);
end;
$$;

create function academy_private.download_dialogue(p_id uuid,p_revision integer)
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if not academy_private.has_role('admin') then raise exception 'Исходный файл доступен РОПу' using errcode='42501'; end if;
  return (select encode(workbook,'base64') from public.academy_dialogue_files where training_id=p_id and revision=p_revision);
end;
$$;

create function academy_private.legacy_report(p_id uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if not academy_private.has_role('admin') then raise exception 'Архив оценок доступен РОПу' using errcode='42501'; end if;
  return (select academy_report from public.trainings where id=p_id);
end;
$$;

-- Public PostgREST endpoints have invoker privileges. Private routines enforce the Academy role.
create function public.academy_register_attempt(p_id uuid,p_seller uuid,p_name text,p_params jsonb,p_task uuid,p_material uuid,p_prompt text)
returns uuid language sql security invoker set search_path = '' as $$
  select academy_private.register_attempt(p_id,p_seller,p_name,p_params,p_task,p_material,p_prompt)
$$;
create function public.academy_submit_dialogue(p_id uuid,p_parameters jsonb,p_legend jsonb,p_turns jsonb,p_workbook text,p_expected integer)
returns integer language sql security invoker set search_path = '' as $$
  select academy_private.submit_dialogue(p_id,p_parameters,p_legend,p_turns,p_workbook,p_expected)
$$;
create function public.academy_review_operation(p_id uuid,p_expected integer,p_operation text,p_document jsonb,p_comment text)
returns jsonb language sql security invoker set search_path = '' as $$
  select academy_private.review_operation(p_id,p_expected,p_operation,p_document,p_comment)
$$;
create function public.academy_download_dialogue(p_id uuid,p_revision integer)
returns text language sql security invoker set search_path = '' as $$
  select academy_private.download_dialogue(p_id,p_revision)
$$;
create function public.academy_legacy_report(p_id uuid)
returns text language sql security invoker set search_path = '' as $$ select academy_private.legacy_report(p_id) $$;

revoke all on function academy_private.checklist_version(timestamptz),academy_private.review_number(jsonb),
  academy_private.review_check(public.academy_attempts,jsonb) from public,anon,authenticated;
revoke all on function academy_private.register_attempt(uuid,uuid,text,jsonb,uuid,uuid,text),
  academy_private.submit_dialogue(uuid,jsonb,jsonb,jsonb,text,integer),academy_private.review_operation(uuid,integer,text,jsonb,text),
  academy_private.download_dialogue(uuid,integer),academy_private.legacy_report(uuid),
  public.academy_register_attempt(uuid,uuid,text,jsonb,uuid,uuid,text),public.academy_submit_dialogue(uuid,jsonb,jsonb,jsonb,text,integer),
  public.academy_review_operation(uuid,integer,text,jsonb,text),public.academy_download_dialogue(uuid,integer),
  public.academy_legacy_report(uuid) from public,anon,authenticated;
grant execute on function academy_private.register_attempt(uuid,uuid,text,jsonb,uuid,uuid,text),
  academy_private.submit_dialogue(uuid,jsonb,jsonb,jsonb,text,integer),academy_private.review_operation(uuid,integer,text,jsonb,text),
  academy_private.download_dialogue(uuid,integer),academy_private.legacy_report(uuid),
  public.academy_register_attempt(uuid,uuid,text,jsonb,uuid,uuid,text),public.academy_submit_dialogue(uuid,jsonb,jsonb,jsonb,text,integer),
  public.academy_review_operation(uuid,integer,text,jsonb,text),public.academy_download_dialogue(uuid,integer),
  public.academy_legacy_report(uuid) to authenticated;

notify pgrst,'reload schema';
commit;

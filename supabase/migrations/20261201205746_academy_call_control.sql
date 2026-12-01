begin;

create table public.academy_call_checklists (
  checklist_id text not null check (length(btrim(checklist_id)) between 1 and 100),
  version text not null check (length(btrim(version)) between 1 and 100),
  title text not null check (length(btrim(title)) between 1 and 180),
  method text not null check (method in ('sum','sum_floor_0')),
  criteria jsonb not null check (jsonb_typeof(criteria)='array' and jsonb_array_length(criteria) between 1 and 100),
  state text not null default 'draft' check (state in ('draft','active','archived')),
  approved_by uuid references public.profiles(id),
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  primary key(checklist_id,version)
);
create unique index academy_call_checklists_one_active on public.academy_call_checklists(checklist_id) where state='active';

create table public.academy_calls (
  id text primary key check (length(btrim(id)) between 1 and 160),
  seller_id uuid not null references public.profiles(id),
  customer_id text check (length(customer_id)<=160),
  call_at timestamptz not null,
  call_day date not null,
  call_type text not null check (length(btrim(call_type)) between 1 and 100),
  car_model text check (length(car_model)<=100),
  fingerprint text not null,
  status text not null check (status in ('draft','published')),
  checklist_id text,
  checklist_version text,
  score numeric,
  max_score numeric,
  payload jsonb not null,
  reviewed_by uuid not null references public.profiles(id),
  confirmed_at timestamptz,
  actual_visit boolean,
  actual_sale boolean,
  outcome_source text check (outcome_source in ('CRM','Отчёт сотрудника')),
  outcome_evidence text,
  outcome_recorded_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (checklist_id,checklist_version) references public.academy_call_checklists(checklist_id,version),
  unique (seller_id,call_day,fingerprint)
);
create index academy_calls_seller_date on public.academy_calls(seller_id,call_at desc);

create table public.academy_call_actions (
  id uuid primary key default gen_random_uuid(),
  call_id text not null references public.academy_calls(id),
  seller_id uuid not null references public.profiles(id),
  source_key text not null,
  kind text not null check (kind in ('client','coaching','manager')),
  action text not null check (length(btrim(action)) between 1 and 4000),
  reason text not null default '',
  priority text check (priority in ('Высокий','Средний','Низкий')),
  due_date date,
  example_phrase text not null default '',
  expected_result text not null default '',
  status text not null default 'proposed' check (status in ('proposed','assigned','working','done','cancelled')),
  result_comment text,
  assigned_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (call_id,source_key)
);
create index academy_call_actions_seller_status on public.academy_call_actions(seller_id,status,due_date);

alter table public.academy_call_checklists enable row level security;
alter table public.academy_calls enable row level security;
alter table public.academy_call_actions enable row level security;
revoke all on public.academy_call_checklists,public.academy_calls,public.academy_call_actions from public,anon,authenticated;
grant select on public.academy_call_checklists,public.academy_calls,public.academy_call_actions to authenticated;

create policy academy_call_checklists_manager_read on public.academy_call_checklists for select to authenticated
  using ((select academy_private.has_role('admin')));
create policy academy_calls_read on public.academy_calls for select to authenticated
  using ((select academy_private.has_role('admin')) or
    (status='published' and seller_id=(select auth.uid()) and (select academy_private.has_role('seller'))));
create policy academy_call_actions_read on public.academy_call_actions for select to authenticated
  using ((select academy_private.has_role('admin')) or
    (kind<>'manager' and status<>'proposed' and seller_id=(select auth.uid()) and (select academy_private.has_role('seller'))
      and exists (select 1 from public.academy_calls c where c.id=call_id and c.status='published')));

create function academy_private.call_number(value jsonb)
returns numeric language plpgsql immutable set search_path = '' as $$
begin
  if value is null or value='null'::jsonb then return null; end if;
  if jsonb_typeof(value)<>'number' or abs((value #>> '{}')::numeric)>10000 then raise exception 'Проверьте числовые поля анализа'; end if;
  return (value #>> '{}')::numeric;
end;
$$;

create function academy_private.call_score(document jsonb)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  p jsonb:=document->'parameters';
  overall jsonb:=document->'overall';
  rubric public.academy_call_checklists%rowtype;
  mark jsonb;
  criterion jsonb;
  seen text[]:='{}';
  mark_id text;
  expected_max numeric;
  award numeric;
  total numeric:=0;
  possible numeric:=0;
  score numeric;
  max_score numeric;
  incomplete boolean:=false;
begin
  if jsonb_typeof(document->'checklist') is distinct from 'array' then raise exception 'В Excel отсутствует лист чек-листа'; end if;
  if coalesce(p->>'checklist_id','')='' and coalesce(p->>'checklist_version','')='' then
    if jsonb_array_length(document->'checklist')<>0 or academy_private.call_number(overall->'score') is not null
      or academy_private.call_number(overall->'max_score') is not null then
      raise exception 'Баллы возможны только по утверждённому чек-листу звонков';
    end if;
    return jsonb_build_object('score',null,'max_score',null);
  end if;
  select * into rubric from public.academy_call_checklists
  where checklist_id=p->>'checklist_id' and version=p->>'checklist_version' and approved_at is not null;
  if not found then raise exception 'Версия чек-листа звонков не утверждена или не найдена'; end if;

  for mark in select value from jsonb_array_elements(document->'checklist') loop
    mark_id:=mark->>'criterion_id';
    if not coalesce(length(mark_id)>0,false) or mark_id=any(seen) then raise exception 'Критерий пропущен или повторяется'; end if;
    seen:=array_append(seen,mark_id);
    select value into criterion from jsonb_array_elements(rubric.criteria) where value->>'id'=mark_id;
    if not found or criterion->>'title' is distinct from mark->>'criterion'
      or not coalesce(length(btrim(mark->>'justification'))>0,false) then raise exception 'Неизвестный критерий или нет обоснования: %',mark_id; end if;
    expected_max:=academy_private.call_number(criterion->'max');
    if academy_private.call_number(mark->'max_score') is distinct from expected_max then raise exception 'Максимум критерия % отличается от методики',mark_id; end if;
    award:=academy_private.call_number(mark->'score');
    if expected_max is not null then possible:=possible+expected_max; end if;
    if mark->>'status'='Не проверено' and expected_max is not null then
      if award is not null then raise exception 'Непроверенный критерий % не оценивается',mark_id; end if;
      incomplete:=true;
      continue;
    end if;
    if award is null or not exists(select 1 from jsonb_array_elements(criterion->'awards') x
      where x->>'status'=mark->>'status' and (x->>'score')::numeric=award)
      or not coalesce(length(btrim(mark->>'quote'))>0,false) then raise exception 'Баллы, статус или цитата по критерию % не соответствуют методике',mark_id; end if;
    total:=total+award;
  end loop;
  if exists(select 1 from jsonb_array_elements(rubric.criteria) c where c->'max'<>'null'::jsonb and not (c->>'id')=any(seen)) then
    raise exception 'В файле отсутствуют обязательные критерии чек-листа';
  end if;
  if not incomplete and p->>'analysis_status'='ready' then
    score:=case rubric.method when 'sum_floor_0' then greatest(0,total) else total end;
    max_score:=possible;
  end if;
  if academy_private.call_number(overall->'score') is distinct from score
    or academy_private.call_number(overall->'max_score') is distinct from max_score then raise exception 'Итоговые баллы не совпадают с утверждённой методикой'; end if;
  return jsonb_build_object('score',score,'max_score',max_score);
end;
$$;

create function academy_private.call_import(p_document jsonb,p_operation text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  p jsonb:=p_document->'parameters';
  info jsonb:=p_document->'overall';
  dx jsonb:=p_document->'diagnostics';
  call_id text:=btrim(p->>'call_id');
  employee uuid;
  actual_name text;
  call_time timestamptz;
  call_local_day date;
  raw_turns jsonb:=p_document->'turns';
  sheet text;
  item jsonb;
  refs jsonb;
  quote text;
  signature text;
  duplicate public.academy_calls%rowtype;
  calculated jsonb;
  allowed jsonb;
  k text;
  desired_status text;
  saved text;
begin
  if not academy_private.has_role('admin') then raise exception 'Импорт звонков доступен только РОПу' using errcode='42501'; end if;
  if not coalesce(p_operation in ('preview','draft','confirm'),false)
    or p->>'schema_version' is distinct from '1.0' or not coalesce(p->>'analysis_status' in ('ready','requires_clarification'),false)
    or not coalesce(length(call_id) between 1 and 160,false) or not coalesce(length(btrim(p->>'call_type')) between 1 and 100,false)
    or coalesce(length(p->>'car_model'),0)>100 or coalesce(length(p->>'customer_id'),0)>160
    or coalesce(length(p_document::text),0)>510000
    or not coalesce(p->>'seller_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false) then
    raise exception 'Проверьте обязательные параметры звонка и формат файла';
  end if;
  if not coalesce(p->>'call_date' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?([zZ]|[+-]\d{2}:\d{2})$',false) then
    raise exception 'Дата звонка должна быть в формате ISO 8601';
  end if;
  begin
    call_time:=(p->>'call_date')::timestamptz;
  exception when data_exception then
    raise exception 'Дата звонка недействительна';
  end;
  call_local_day:=(call_time at time zone 'Europe/Moscow')::date;
  employee:=(p->>'seller_id')::uuid;
  select full_name into actual_name from public.profiles where id=employee and role::text='seller';
  if not found or lower(regexp_replace(btrim(p->>'seller_name'),'[[:space:]]+',' ','g')) is null
    or lower(regexp_replace(btrim(p->>'seller_name'),'[[:space:]]+',' ','g'))
      not in (lower(regexp_replace(btrim(actual_name),'[[:space:]]+',' ','g')),lower(split_part(btrim(actual_name),' ',1))) then
    raise exception 'Фамилия и идентификатор не совпадают с учётной записью продавца';
  end if;
  if jsonb_typeof(raw_turns) is distinct from 'array' or jsonb_array_length(raw_turns) not between 1 and 3000
    or exists(select 1 from jsonb_array_elements(raw_turns) with ordinality t(item,n)
      where t.item->>'turn_id' is distinct from t.n::text or not coalesce(t.item->>'role' in ('seller','customer','unknown'),false)
        or not coalesce(length(btrim(t.item->>'text')) between 1 and 32767,false)) then raise exception 'Проверьте реплики и порядок диалога'; end if;
  if ((p_document-'parameters')::text || coalesce(p->>'seller_name','')) ~* '[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    or ((p_document-'parameters')::text || coalesce(p->>'seller_name','')) ~ '(^|[^0-9])(\+7|7|8)[ -]*(\([0-9]{3}\)|[0-9]{3})[ -]*[0-9]{3}[ -]*[0-9]{2}[ -]*[0-9]{2}([^0-9]|$)' then
    raise exception 'Уберите телефон или email из анализа и используйте обезличенный идентификатор';
  end if;
  if jsonb_typeof(info) is distinct from 'object' or jsonb_typeof(dx) is distinct from 'object' then
    raise exception 'В анализе отсутствуют общий результат или диагностика';
  end if;
  allowed:='{
    "seller_interest":["высокая","средняя","низкая","недостаточно данных"],
    "customer_warmth_start":["холодный","тёплый","горячий","не определён"],
    "customer_warmth_end":["холодный","тёплый","горячий","не определён"],
    "dialogue_control":["управляет продавец","управляет клиент","совместное управление","отсутствие управления","недостаточно данных"],
    "invitation_quality":["персонализированное приглашение","шаблонное приглашение","приглашение отсутствует","приглашение в данной ситуации нецелесообразно"],
    "appointment_status":["визит предложен","визит согласован","визит отклонён","решение отложено","визит не обсуждался"],
    "next_contact_status":["следующий контакт предложен","следующий контакт согласован","следующий контакт отклонён","решение отложено","следующий контакт не обсуждался","не определён"]
  }';
  for k in select jsonb_object_keys(allowed) loop
    if coalesce(dx->>k,'')<>'' and not ((allowed->k) ? (dx->>k)) then raise exception 'Недопустимое значение диагностики %',k; end if;
  end loop;

  foreach sheet in array array['checklist','regulations','agreements','errors','visit','actions','next_call','manager_tasks','sources'] loop
    if jsonb_typeof(p_document->sheet) is distinct from 'array' or jsonb_array_length(p_document->sheet)>200 then
      raise exception 'Проверьте состав листов анализа';
    end if;
    if sheet in ('checklist','regulations','agreements','errors') then
      for item in select value from jsonb_array_elements(p_document->sheet) loop
        refs:=item->'turn_ids';
        quote:=btrim(item->>'quote');
        if jsonb_typeof(refs) is distinct from 'array' or exists(select 1 from jsonb_array_elements(refs) x
          where x::text !~ '^[1-9][0-9]{0,3}$' or
          (case when x::text ~ '^[1-9][0-9]{0,3}$' then x::text::integer else 0 end) not between 1 and jsonb_array_length(raw_turns))
          then raise exception 'В анализе указан неверный номер реплики'; end if;
        if quote<>'' and not exists(select 1 from jsonb_array_elements(refs) x
          where strpos(raw_turns->(x::text::integer-1)->>'text',quote)>0) then raise exception 'Цитата отличается от расшифровки'; end if;
      end loop;
    end if;
  end loop;
  if dx->>'appointment_status'='визит согласован' and not exists(
    select 1 from jsonb_array_elements(p_document->'agreements') g
    where lower(g->>'status')='согласовано' and g->>'agreement' ~* 'визит|встреч|прие[зх]|заед'
      and exists(select 1 from jsonb_array_elements(g->'turn_ids') ref where
        raw_turns->(ref::text::integer-1)->>'role'='customer' and coalesce(btrim(g->>'quote'),'')<>''
        and strpos(raw_turns->(ref::text::integer-1)->>'text',btrim(g->>'quote'))>0)
  ) then raise exception 'Для согласованного визита нужна договорённость с подтверждающей репликой клиента'; end if;
  if dx->>'next_contact_status'='следующий контакт согласован' and not exists(
    select 1 from jsonb_array_elements(p_document->'agreements') g
    where lower(g->>'status')='согласовано' and g->>'agreement' ~* 'звон|свяж|контакт|сообщен'
      and exists(select 1 from jsonb_array_elements(g->'turn_ids') ref where
        raw_turns->(ref::text::integer-1)->>'role'='customer' and coalesce(btrim(g->>'quote'),'')<>''
        and strpos(raw_turns->(ref::text::integer-1)->>'text',btrim(g->>'quote'))>0)
  ) then raise exception 'Для согласованного контакта нужна договорённость с подтверждающей репликой клиента'; end if;
  if exists(select 1 from jsonb_array_elements(p_document->'actions') a where
    not coalesce(length(btrim(a.value->>'action_id')) between 1 and 100,false) or not coalesce(length(btrim(a.value->>'action')) between 1 and 4000,false))
    or exists(select 1 from jsonb_array_elements(p_document->'actions') a group by a.value->>'action_id' having count(*)>1) then
    raise exception 'Для каждого действия укажите уникальный action_id и описание';
  end if;

  select md5(regexp_replace(lower(string_agg(t.item->>'text',' ' order by t.n)),'[^[:alnum:]]','','g'))
  into signature from jsonb_array_elements(raw_turns) with ordinality t(item,n);
  select * into duplicate from public.academy_calls c
  where c.id=call_id or (c.seller_id=employee and c.call_day=call_local_day and c.fingerprint=signature)
  order by case when c.id=call_id then 0 else 1 end limit 1 for update;
  if found and (duplicate.id<>call_id or duplicate.seller_id<>employee or duplicate.call_day<>call_local_day or duplicate.fingerprint<>signature) then
    raise exception 'Звонок уже существует или его идентификатор относится к другому разговору';
  end if;
  calculated:=academy_private.call_score(p_document);
  if p_operation='preview' then
    return calculated||jsonb_build_object('id',call_id,'existing_status',duplicate.status,'seller_name',actual_name);
  end if;
  if p_operation='confirm' and p->>'analysis_status'<>'ready' then raise exception 'Анализ, требующий уточнения, нельзя подтвердить'; end if;
  if duplicate.status='published' then
    if duplicate.payload=p_document then return calculated||jsonb_build_object('id',duplicate.id,'status','published'); end if;
    raise exception 'Этот звонок уже подтверждён';
  end if;
  desired_status:=case p_operation when 'confirm' then 'published' else 'draft' end;
  insert into public.academy_calls(id,seller_id,customer_id,call_at,call_day,call_type,car_model,fingerprint,status,
      checklist_id,checklist_version,score,max_score,payload,reviewed_by,confirmed_at)
  values(call_id,employee,nullif(p->>'customer_id',''),call_time,call_local_day,p->>'call_type',nullif(p->>'car_model',''),signature,desired_status,
    nullif(p->>'checklist_id',''),nullif(p->>'checklist_version',''),(calculated->>'score')::numeric,(calculated->>'max_score')::numeric,
    p_document,auth.uid(),case when desired_status='published' then now() else null end)
  on conflict (id) do update set customer_id=excluded.customer_id,call_at=excluded.call_at,call_type=excluded.call_type,car_model=excluded.car_model,
    status=excluded.status,checklist_id=excluded.checklist_id,checklist_version=excluded.checklist_version,score=excluded.score,max_score=excluded.max_score,
    payload=excluded.payload,reviewed_by=excluded.reviewed_by,confirmed_at=excluded.confirmed_at
    where academy_calls.status='draft' and academy_calls.fingerprint=excluded.fingerprint
      and academy_calls.seller_id=excluded.seller_id and academy_calls.call_day=excluded.call_day
  returning id into saved;
  if saved is null then raise exception 'Звонок уже обновился. Откройте актуальную карточку'; end if;
  if desired_status='published' then
    for item in select value from jsonb_array_elements(p_document->'actions') loop
      insert into public.academy_call_actions(call_id,seller_id,source_key,kind,action,reason,priority,due_date,example_phrase,expected_result)
      values(call_id,employee,'client:'||(item->>'action_id'),'client',item->>'action',left(coalesce(item->>'reason',''),4000),
        case lower(item->>'priority') when 'высокий' then 'Высокий' when 'низкий' then 'Низкий' when 'средний' then 'Средний' end,
        case when coalesce(item->>'suggested_deadline','') ~ '^\d{4}-\d{2}-\d{2}$' then (item->>'suggested_deadline')::date else null end,
        left(coalesce(item->>'example_phrase',''),4000),left(coalesce(item->>'expected_result',''),4000));
    end loop;
  end if;
  return calculated||jsonb_build_object('id',call_id,'status',desired_status);
exception when unique_violation then
  raise exception 'Звонок с таким диалогом и датой уже зарегистрирован';
end;
$$;

create function academy_private.call_manage_action(p_id uuid,p_call text,p_operation text,p_data jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  row_before public.academy_call_actions%rowtype;
  call_row public.academy_calls%rowtype;
  target uuid;
  role_admin boolean:=academy_private.has_role('admin');
  status_value text:=p_data->>'status';
  comment_value text:=btrim(p_data->>'result_comment');
begin
  if p_data::text ~* '[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    or p_data::text ~ '(^|[^0-9])(\+7|7|8)[ -]*(\([0-9]{3}\)|[0-9]{3})[ -]*[0-9]{3}[ -]*[0-9]{2}[ -]*[0-9]{2}([^0-9]|$)' then
    raise exception 'Уберите телефон или email из действия';
  end if;
  if p_operation='create' then
    if not role_admin then raise exception 'Назначения создаёт РОП' using errcode='42501'; end if;
    select * into call_row from public.academy_calls where id=p_call and status='published';
    if not found then raise exception 'Действие можно создать по подтверждённому звонку'; end if;
    if not coalesce(p_data->>'kind' in ('manager','coaching','client'),false) then raise exception 'Проверьте тип действия'; end if;
    insert into public.academy_call_actions(id,call_id,seller_id,source_key,kind,action,reason,priority,due_date,example_phrase,expected_result,status,assigned_at)
    values(p_id,p_call,call_row.seller_id,'manual:'||p_id,p_data->>'kind',btrim(p_data->>'action'),left(coalesce(p_data->>'reason',''),4000),
      nullif(p_data->>'priority',''),nullif(p_data->>'due_date','')::date,left(coalesce(p_data->>'example_phrase',''),4000),
      left(coalesce(p_data->>'expected_result',''),4000),'assigned',now())
    on conflict(id) do nothing returning id into target;
    if target is null and exists(select 1 from public.academy_call_actions where id=p_id and call_id=p_call) then return p_id; end if;
    return target;
  end if;
  select * into row_before from public.academy_call_actions where id=p_id for update;
  if not found then raise exception 'Действие недоступно'; end if;
  if not (role_admin or (row_before.seller_id=auth.uid() and row_before.kind<>'manager' and academy_private.has_role('seller'))) then
    raise exception 'Действие недоступно' using errcode='42501';
  end if;
  if p_data->>'updated_at' is distinct from row_before.updated_at::text and
    (p_data->>'updated_at')::timestamptz is distinct from row_before.updated_at then raise exception 'Действие изменилось. Обновите список'; end if;
  if p_operation='edit' then
    if not role_admin or not coalesce(status_value in ('proposed','assigned','working','cancelled','done'),false)
      or (status_value='done' and row_before.status<>'done') or length(coalesce(comment_value,''))>4000 then
      raise exception 'Проверьте статус и права изменения действия';
    end if;
    update public.academy_call_actions set action=btrim(p_data->>'action'), reason=left(coalesce(p_data->>'reason',''),4000),
      priority=nullif(p_data->>'priority',''),due_date=nullif(p_data->>'due_date','')::date,example_phrase=left(coalesce(p_data->>'example_phrase',''),4000),
      expected_result=left(coalesce(p_data->>'expected_result',''),4000),status=status_value,
      assigned_at=case when status_value in ('assigned','working') then coalesce(assigned_at,now()) else assigned_at end,
      completed_at=case when status_value='done' then completed_at else null end,updated_at=clock_timestamp()
      where id=p_id;
  elsif p_operation in ('start','finish') then
    if row_before.status not in ('assigned','working') then raise exception 'Действие должно быть назначено РОПом'; end if;
    if p_operation='finish' and not coalesce(length(comment_value) between 1 and 4000,false) then
      raise exception 'Запишите фактический результат выполнения';
    end if;
    -- The seller can update execution only. The call score has no write permission for this role.
    update public.academy_call_actions set status=case p_operation when 'finish' then 'done' else 'working' end,
      result_comment=case p_operation when 'finish' then comment_value else result_comment end,
      completed_at=case p_operation when 'finish' then now() else null end,updated_at=clock_timestamp() where id=p_id;
  else
    raise exception 'Неизвестное действие';
  end if;
  return p_id;
end;
$$;

create function academy_private.call_manage_checklist(p_document jsonb,p_operation text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  c jsonb;
  award jsonb;
  seen text[]:='{}';
  statuses text[];
  ceiling numeric;
  option_points numeric;
  maximum numeric:=0;
  cid text:=btrim(p_document->>'checklist_id');
  ver text:=btrim(p_document->>'version');
  current_row public.academy_call_checklists%rowtype;
begin
  if not academy_private.has_role('admin') then raise exception 'Чек-листы звонков доступны только РОПу' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtext('academy-call-checklists:'||coalesce(cid,'')));
  select * into current_row from public.academy_call_checklists where checklist_id=cid and version=ver for update;
  if p_operation='archive' then
    if not found or current_row.state<>'active' then raise exception 'Эту версию нельзя вывести из действия'; end if;
    update public.academy_call_checklists set state='archived' where checklist_id=cid and version=ver;
    return;
  end if;
  if p_operation not in ('draft','approve') or (found and current_row.state<>'draft') then
    raise exception 'Утверждённая версия сохраняется в истории. Создайте новую версию';
  end if;
  if not coalesce(length(cid) between 1 and 100 and length(ver) between 1 and 100 and
    length(btrim(p_document->>'title')) between 1 and 180,false)
    or not coalesce(p_document->>'method' in ('sum','sum_floor_0'),false)
    or jsonb_typeof(p_document->'criteria') is distinct from 'array'
    or jsonb_array_length(p_document->'criteria') not between 1 and 100 then raise exception 'Проверьте параметры чек-листа'; end if;
  for c in select value from jsonb_array_elements(p_document->'criteria') loop
    if not coalesce(length(btrim(c->>'id')) between 1 and 100 and length(btrim(c->>'title')) between 1 and 300,false)
      or (c->>'id')=any(seen) or jsonb_typeof(c->'awards') is distinct from 'array' or jsonb_array_length(c->'awards') not between 1 and 20 then
      raise exception 'Для каждого критерия укажите уникальный код, название и допустимые баллы';
    end if;
    seen:=array_append(seen,c->>'id');
    ceiling:=academy_private.call_number(c->'max');
    if ceiling is not null and ceiling<=0 then raise exception 'Максимум обычного критерия должен быть больше нуля'; end if;
    maximum:=maximum+coalesce(ceiling,0);
    statuses:='{}';
    for award in select value from jsonb_array_elements(c->'awards') loop
      option_points:=academy_private.call_number(award->'score');
      if not coalesce(length(btrim(award->>'status')) between 1 and 100,false) or award->>'status'='Не проверено'
        or (award->>'status')=any(statuses) or option_points is null
        or (ceiling is null and option_points>=0)
        or (ceiling is not null and option_points not between 0 and ceiling) then raise exception 'Проверьте статусы и допустимые баллы критерия %',c->>'id'; end if;
      statuses:=array_append(statuses,award->>'status');
    end loop;
  end loop;
  if maximum<=0 then raise exception 'Чек-лист должен содержать обычные критерии с положительным максимумом'; end if;
  if p_operation='approve' then
    update public.academy_call_checklists set state='archived' where checklist_id=cid and state='active';
  end if;
  insert into public.academy_call_checklists(checklist_id,version,title,method,criteria,state,approved_by,approved_at)
  values(cid,ver,btrim(p_document->>'title'),p_document->>'method',p_document->'criteria',
    case p_operation when 'approve' then 'active' else 'draft' end,
    case p_operation when 'approve' then auth.uid() else null end,case p_operation when 'approve' then now() else null end)
  on conflict(checklist_id,version) do update set title=excluded.title,method=excluded.method,criteria=excluded.criteria,
    state=excluded.state,approved_by=excluded.approved_by,approved_at=excluded.approved_at;
end;
$$;

create function academy_private.call_record_outcome(p_id text,p_visit boolean,p_sale boolean,p_source text,p_evidence text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not academy_private.has_role('admin') then raise exception 'Факт визита и продажи подтверждает РОП' using errcode='42501'; end if;
  if (p_visit is not null or p_sale is not null) and (
    not coalesce(p_source in ('CRM','Отчёт сотрудника'),false) or not coalesce(length(btrim(p_evidence)) between 1 and 300,false)
    or p_evidence ~* '[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    or p_evidence ~ '(^|[^0-9])(\+7|7|8)[ -]*(\([0-9]{3}\)|[0-9]{3})[ -]*[0-9]{3}[ -]*[0-9]{2}[ -]*[0-9]{2}([^0-9]|$)'
  ) then raise exception 'Укажите источник и обезличенную ссылку на подтверждение'; end if;
  update public.academy_calls set actual_visit=p_visit,actual_sale=p_sale,
    outcome_source=case when p_visit is not null or p_sale is not null then p_source end,
    outcome_evidence=case when p_visit is not null or p_sale is not null then btrim(p_evidence) end,
    outcome_recorded_at=case when p_visit is not null or p_sale is not null then now() end
    where id=p_id and status='published';
  if not found then raise exception 'Подтверждённый звонок не найден'; end if;
end;
$$;

create function public.academy_call_import(p_document jsonb,p_operation text)
returns jsonb language sql security invoker set search_path = '' as $$ select academy_private.call_import(p_document,p_operation) $$;
create function public.academy_call_manage_action(p_id uuid,p_call text,p_operation text,p_data jsonb)
returns uuid language sql security invoker set search_path = '' as $$ select academy_private.call_manage_action(p_id,p_call,p_operation,p_data) $$;
create function public.academy_call_manage_checklist(p_document jsonb,p_operation text)
returns void language sql security invoker set search_path = '' as $$ select academy_private.call_manage_checklist(p_document,p_operation) $$;
create function public.academy_call_record_outcome(p_id text,p_visit boolean,p_sale boolean,p_source text,p_evidence text)
returns void language sql security invoker set search_path = '' as $$ select academy_private.call_record_outcome(p_id,p_visit,p_sale,p_source,p_evidence) $$;

revoke all on function academy_private.call_number(jsonb),academy_private.call_score(jsonb) from public,anon,authenticated;
revoke all on function academy_private.call_import(jsonb,text),academy_private.call_manage_action(uuid,text,text,jsonb),
  academy_private.call_manage_checklist(jsonb,text),academy_private.call_record_outcome(text,boolean,boolean,text,text),
  public.academy_call_import(jsonb,text),public.academy_call_manage_action(uuid,text,text,jsonb),
  public.academy_call_manage_checklist(jsonb,text),public.academy_call_record_outcome(text,boolean,boolean,text,text) from public,anon,authenticated;
grant execute on function academy_private.call_import(jsonb,text),academy_private.call_manage_action(uuid,text,text,jsonb),
  academy_private.call_manage_checklist(jsonb,text),academy_private.call_record_outcome(text,boolean,boolean,text,text),
  public.academy_call_import(jsonb,text),public.academy_call_manage_action(uuid,text,text,jsonb),
  public.academy_call_manage_checklist(jsonb,text),public.academy_call_record_outcome(text,boolean,boolean,text,text) to authenticated;

notify pgrst,'reload schema';
commit;

begin;

-- Existing rows and RLS policies remain in force. The exact report is stored apart
-- from the structured payload used for scoring, filtering and tasks.
alter table public.academy_calls add column report_markdown text
  check (report_markdown is null or (length(report_markdown) between 1 and 450000
    and report_markdown ~ '[^[:space:]]'));

create or replace function academy_private.call_import(p_document jsonb,p_operation text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  p jsonb:=p_document->'parameters';
  info jsonb:=p_document->'overall';
  dx jsonb:=p_document->'diagnostics';
  call_id text:=btrim(p->>'call_id');
  call_date_input text:=nullif(btrim(p->>'call_date'),'');
  phone text:=academy_private.call_normalize_phone(p->>'customer_phone');
  report text:=p_document->>'full_analysis';
  same_document boolean:=false;
  can_add_report boolean:=false;
  private_text text;
  stored_document jsonb;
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
    or not coalesce(p->>'schema_version' in ('1.0','1.1','1.2'),false) or not coalesce(p->>'analysis_status' in ('ready','requires_clarification'),false)
    or not coalesce(length(call_id) between 1 and 160,false) or not coalesce(length(btrim(p->>'call_type')) between 1 and 100,false)
    or coalesce(length(p->>'car_model'),0)>100 or coalesce(length(p->>'customer_id'),0)>160
    or coalesce(length((p_document-'full_analysis')::text),0)>510000
    or not coalesce(p->>'seller_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false) then
    raise exception 'Проверьте обязательные параметры звонка и формат файла';
  end if;
  if p_document ? 'full_analysis' and (
      jsonb_typeof(p_document->'full_analysis') is distinct from 'string'
      or not coalesce(length(report) between 1 and 450000,false)
      or not coalesce(report ~ '[^[:space:]]',false)) then
    raise exception 'Полный Markdown-отчёт пуст или превышает допустимый объём';
  end if;
  if p->>'schema_version'='1.2' and report is null then
    raise exception 'Для формата 1.2 требуется полный Markdown-отчёт';
  end if;
  if report is not null and (
    report ~* '[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    or report ~ '(^|[^0-9])(\+7|7|8)[[:space:]().  ‐‑‒–—−-]*([0-9][[:space:]().  ‐‑‒–—−-]*){9}[0-9]([^0-9]|$)'
    or (phone is not null and report ~ (
      '(^|[^0-9])((\+7|7|8)[[:space:]().  ‐‑‒–—−-]*)?' ||
      array_to_string(regexp_split_to_array(substr(phone,3),''),'[[:space:]().  ‐‑‒–—−-]*') || '([^0-9]|$)'))) then
    raise exception 'Уберите телефон и email из полного Markdown-отчёта';
  end if;
  if call_date_input is not null then
    begin
      if call_date_input ~ '^\d{4}-\d{2}-\d{2}$' then
        call_local_day:=call_date_input::date;
      elsif call_date_input ~ '^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?([zZ]|[+-]\d{2}:\d{2})$' then
        call_time:=call_date_input::timestamptz;
        call_local_day:=(call_time at time zone 'Europe/Moscow')::date;
      else
        raise exception 'Дата звонка должна быть в формате YYYY-MM-DD или ISO 8601';
      end if;
    exception when data_exception then
      raise exception 'Дата звонка недействительна';
    end;
  end if;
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
  -- Keep the number in its access-controlled column and validate all other workbook text.
  stored_document:=(p_document-'full_analysis') #- '{parameters,customer_phone}';
  private_text:=((stored_document-'parameters') || jsonb_build_object('parameters',
    p - array['customer_phone','customer_id','call_id','seller_id','checklist_id','call_date']))::text;
  if private_text ~* '[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    or private_text ~ '(^|[^0-9])(\+7|7|8)[[:space:]().  ‐‑‒–—−-]*([0-9][[:space:]().  ‐‑‒–—−-]*){9}[0-9]([^0-9]|$)'
    or (phone is not null and stored_document::text ~ (
      '(^|[^0-9])((\+7|7|8)[[:space:]().  ‐‑‒–—−-]*)?' ||
      array_to_string(regexp_split_to_array(substr(phone,3),''),'[[:space:]().  ‐‑‒–—−-]*') || '([^0-9]|$)')) then
    raise exception 'Уберите телефон и email из текста анализа. Номер клиента указывается только в customer_phone';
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
  if p_operation<>'preview' then
    perform pg_advisory_xact_lock(hashtextextended('academy-call:'||employee::text||':'||signature,0));
  end if;
  select * into duplicate from public.academy_calls c where c.id=call_id for update;
  if found then
    if duplicate.seller_id<>employee or duplicate.fingerprint<>signature
      or (duplicate.customer_phone is not null and duplicate.customer_phone is distinct from phone)
      or ((duplicate.status='published' or duplicate.call_day is not null)
        and duplicate.call_day is distinct from call_local_day) then
      raise exception 'Этот call_id уже относится к другому разговору или его параметры отличаются';
    end if;
  elsif exists(select 1 from public.academy_calls c where c.seller_id=employee and c.fingerprint=signature) then
    raise exception 'Звонок с таким диалогом уже зарегистрирован';
  end if;
  if phone is null then
    -- An unchanged, already saved 1.0 record can still be opened and confirmed.
    if duplicate.id is null or duplicate.customer_phone is not null
      or duplicate.payload is distinct from stored_document or nullif(btrim(p->>'customer_phone'),'') is not null then
      raise exception 'Укажите российский номер клиента в строке customer_phone';
    end if;
  end if;
  if duplicate.id is not null then
    same_document:=(duplicate.payload #- '{parameters,schema_version}') =
      (stored_document #- '{parameters,schema_version}');
    can_add_report:=duplicate.status='published' and same_document and duplicate.report_markdown is null
      and report is not null and p->>'analysis_status'='ready';
    if duplicate.status='published' and report is not null and
      (not same_document or (duplicate.report_markdown is not null and duplicate.report_markdown is distinct from report)) then
      raise exception 'Звонок уже подтверждён. Для добавления статьи используйте исходный XLSX с неизменёнными структурированными данными';
    end if;
    if duplicate.status='draft' and duplicate.report_markdown is not null and report is null then
      raise exception 'В сохранённом черновике есть полный отчёт. Загрузите его вместе со структурированными данными';
    end if;
  end if;
  calculated:=academy_private.call_score(p_document);
  if p_operation='preview' then
    return calculated||jsonb_build_object('id',call_id,'existing_status',duplicate.status,'can_add_report',can_add_report,'seller_name',actual_name,
      'customer_phone',phone,'call_at',call_time,'call_day',call_local_day,'created_at',duplicate.created_at);
  end if;
  if p_operation='confirm' and p->>'analysis_status'<>'ready' then raise exception 'Анализ, требующий уточнения, нельзя подтвердить'; end if;
  if duplicate.status='published' then
    if can_add_report and p_operation='confirm' then
      update public.academy_calls set report_markdown=report where id=duplicate.id and report_markdown is null;
      return calculated||jsonb_build_object('id',duplicate.id,'status','published');
    end if;
    if same_document and (report is null or duplicate.report_markdown=report) then
      return calculated||jsonb_build_object('id',duplicate.id,'status','published');
    end if;
    raise exception 'Этот звонок уже подтверждён';
  end if;
  desired_status:=case p_operation when 'confirm' then 'published' else 'draft' end;
  insert into public.academy_calls(id,seller_id,customer_id,customer_phone,call_at,call_day,call_type,car_model,fingerprint,status,
      checklist_id,checklist_version,score,max_score,payload,report_markdown,reviewed_by,confirmed_at)
  values(call_id,employee,nullif(p->>'customer_id',''),phone,call_time,call_local_day,p->>'call_type',nullif(p->>'car_model',''),signature,desired_status,
    nullif(p->>'checklist_id',''),nullif(p->>'checklist_version',''),(calculated->>'score')::numeric,(calculated->>'max_score')::numeric,
    stored_document,report,auth.uid(),case when desired_status='published' then now() else null end)
  on conflict (id) do update set customer_id=excluded.customer_id,customer_phone=excluded.customer_phone,
    call_at=excluded.call_at,call_day=excluded.call_day,call_type=excluded.call_type,car_model=excluded.car_model,
    status=excluded.status,checklist_id=excluded.checklist_id,checklist_version=excluded.checklist_version,score=excluded.score,max_score=excluded.max_score,
    payload=excluded.payload,report_markdown=excluded.report_markdown,reviewed_by=excluded.reviewed_by,confirmed_at=excluded.confirmed_at
    where academy_calls.status='draft' and academy_calls.fingerprint=excluded.fingerprint
      and academy_calls.seller_id=excluded.seller_id
      and (academy_calls.call_day is null or academy_calls.call_day=excluded.call_day)
      and (academy_calls.customer_phone is null or academy_calls.customer_phone=excluded.customer_phone)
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
  raise exception 'Звонок с таким идентификатором или диалогом уже зарегистрирован';
end;
$$;

notify pgrst,'reload schema';
commit;

begin;

create table public.academy_knowledge_categories (
  id uuid primary key default gen_random_uuid(),
  section text not null check (section in ('sales', 'product')),
  title text not null check (length(btrim(title)) between 1 and 120),
  position integer not null default 10 check (position >= 0),
  unique (section, title)
);

create table public.academy_knowledge_materials (
  id uuid primary key default gen_random_uuid(),
  category_id uuid references public.academy_knowledge_categories(id) on delete set null,
  title text not null check (length(btrim(title)) between 1 and 180),
  body text not null default '' check (length(body) <= 120000),
  position integer not null default 10 check (position >= 0),
  status text not null default 'draft' check (status in ('draft','published','hidden','deleted')),
  practice_direction text not null default 'Презентация' check (practice_direction in (
    'Полный цикл продажи','Контакт','Выявление потребностей','Презентация','Конкуренты','Тест-драйв',
    'Трейд-ин','Кредит','Коммерческое предложение','Переговоры и торг','Закрытие сделки','Возражения','Телефонный звонок'
  )),
  attachments jsonb not null default '[]' check (jsonb_typeof(attachments) = 'array' and jsonb_array_length(attachments) <= 20),
  updated_at timestamptz not null default now(),
  check (status = 'deleted' or category_id is not null)
);

create index academy_knowledge_materials_category_order
  on public.academy_knowledge_materials(category_id, position, id);

alter table public.academy_knowledge_categories enable row level security;
alter table public.academy_knowledge_materials enable row level security;
revoke all on public.academy_knowledge_categories, public.academy_knowledge_materials from public, anon, authenticated;
grant select, insert, update, delete on public.academy_knowledge_categories to authenticated;
grant select on public.academy_knowledge_materials to authenticated;
grant insert (id,category_id,title,body,position,status,practice_direction,attachments),
  update (category_id,title,body,position,status,practice_direction,attachments)
  on public.academy_knowledge_materials to authenticated;

create policy academy_knowledge_category_read on public.academy_knowledge_categories for select to authenticated
  using ((select academy_private.has_role('admin')) or (select academy_private.has_role('seller')));
create policy academy_knowledge_category_write on public.academy_knowledge_categories for all to authenticated
  using ((select academy_private.has_role('admin'))) with check ((select academy_private.has_role('admin')));

create policy academy_knowledge_material_read on public.academy_knowledge_materials for select to authenticated
  using ((select academy_private.has_role('admin')) or
    (status = 'published' and (select academy_private.has_role('seller'))));
create policy academy_knowledge_material_insert on public.academy_knowledge_materials for insert to authenticated
  with check ((select academy_private.has_role('admin')));
create policy academy_knowledge_material_update on public.academy_knowledge_materials for update to authenticated
  using ((select academy_private.has_role('admin'))) with check ((select academy_private.has_role('admin')));

create function academy_private.stamp_knowledge_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end;
$$;
revoke all on function academy_private.stamp_knowledge_update() from public;
create trigger academy_stamp_knowledge_material before update on public.academy_knowledge_materials
  for each row execute function academy_private.stamp_knowledge_update();

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('academy-knowledge', 'academy-knowledge', false, 10485760, array[
  'image/jpeg','image/png','image/webp','image/gif',
  'application/pdf','text/plain','text/csv',
  'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation'
]) on conflict (id) do nothing;

create policy academy_knowledge_attachment_read on storage.objects for select to authenticated
  using (bucket_id = 'academy-knowledge' and (
    (select academy_private.has_role('admin')) or
    ((select academy_private.has_role('seller')) and exists (
      select 1 from public.academy_knowledge_materials m
      where m.id::text = split_part(objects.name, '/', 1) and m.status = 'published'
        and m.attachments @> jsonb_build_array(jsonb_build_object('path', objects.name))
    ))
  ));
create policy academy_knowledge_attachment_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'academy-knowledge' and (select academy_private.has_role('admin'))
    and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}$' and exists (
      select 1 from public.academy_knowledge_materials m where m.id::text = split_part(objects.name, '/', 1)
        and m.status <> 'deleted'
    ));
create policy academy_knowledge_attachment_delete on storage.objects for delete to authenticated
  using (bucket_id = 'academy-knowledge' and (select academy_private.has_role('admin')));

alter table public.academy_tasks add column knowledge_material_id uuid references public.academy_knowledge_materials(id);
alter table public.trainings add column knowledge_material_id uuid references public.academy_knowledge_materials(id);
create index academy_tasks_knowledge_material on public.academy_tasks(knowledge_material_id);
create index academy_trainings_knowledge_material on public.trainings(knowledge_material_id);
grant insert (knowledge_material_id) on public.academy_tasks, public.trainings to authenticated;

create policy academy_knowledge_task_insert_guard on public.academy_tasks as restrictive for insert to authenticated
  with check (knowledge_material_id is null or exists (
    select 1 from public.academy_knowledge_materials m
    where m.id = knowledge_material_id and m.status = 'published'
      and (kind = 'task' or (kind = 'training' and parameters->>'direction' = m.practice_direction))
  ));
create or replace function academy_private.validate_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  task public.academy_tasks%rowtype;
  expected_direction text;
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
  if new.knowledge_material_id is not null then
    select practice_direction into expected_direction from public.academy_knowledge_materials
      where id = new.knowledge_material_id;
    if new.academy_task_id is null and expected_direction is distinct from new.direction::text then
      raise exception 'Направление тренировки не соответствует учебному материалу';
    end if;
  end if;
  if new.academy_task_id is not null then
    select * into task from public.academy_tasks where id = new.academy_task_id;
    if not found or task.kind <> 'training' or task.seller_id <> new.seller_id or
      task.knowledge_material_id is distinct from new.knowledge_material_id or
      task.parameters->>'direction' is distinct from new.direction::text or
      (task.knowledge_material_id is null and (
      task.parameters->>'car_model' is distinct from new.car_model::text or
      task.parameters->>'difficulty' is distinct from new.difficulty::text or
      task.parameters->>'customer_type' is distinct from new.customer_type::text or
      task.parameters->>'reply_limit' is distinct from new.reply_limit::text or
      task.parameters->>'game_format' is distinct from new.game_format::text)) then
      raise exception 'Результат не соответствует назначенной тренировке';
    end if;
  end if;
  return new;
end;
$$;

insert into public.academy_knowledge_categories (id, section, title, position)
select ('30a8ca00-1eab-49a7-a6ff-' || lpad(seed.number::text, 12, '0'))::uuid,
  seed.section, seed.title, seed.number * 10
from (values
  (1,'sales','Работа с возражениями'),(2,'sales','Установление контакта'),(3,'sales','Выявление потребностей'),
  (4,'sales','Презентация автомобиля'),(5,'sales','Телефонные переговоры'),(6,'sales','Trade-in'),
  (7,'sales','Кредитование'),(8,'sales','Переговоры и торг'),(9,'sales','Закрытие сделки'),
  (10,'product','Модельный ряд LADA'),(11,'product','Комплектации'),(12,'product','Двигатели и трансмиссии'),
  (13,'product','Преимущества автомобилей'),(14,'product','Сравнение с конкурентами'),(15,'product','Гарантия и обслуживание'),
  (16,'product','Дополнительное оборудование'),(17,'product','Программы и условия покупки')
) as seed(number,section,title)
on conflict do nothing;

insert into public.academy_knowledge_materials (id, category_id, title, body, position, status, practice_direction)
select ('30a8ca00-1eab-49a7-a6fe-' || lpad(seed.number::text, 12, '0'))::uuid, category.id, seed.title,
  '<p class="kb-task"><strong>Задача продавца.</strong> ' || seed.task || '</p>' ||
  '<div class="kb-example"><h3>Примеры фраз</h3><ul><li>' || array_to_string(seed.phrases,'</li><li>') || '</li></ul></div>' ||
  '<p class="kb-error"><strong>Ошибка.</strong> ' || seed.mistake || '</p>' ||
  '<p class="kb-goal"><strong>Цель.</strong> ' || seed.goal || '</p>',
  seed.number * 10, 'published', 'Возражения'
from (values
  (1,'Я подумаю','выявить истинную причину сомнения.',array[
    'Конечно, покупка автомобиля — серьёзное решение. Подскажите, над чем именно хотелось бы подумать?',
    'Если отвлечься от стоимости, сам автомобиль вам подходит?',
    'Что ещё необходимо обсудить, чтобы вы могли принять решение?',
    'Какие вопросы у вас остались после нашего разговора?'
  ],'«Хорошо, подумайте, если что — звоните».','выяснить причину сомнения, отработать её и согласовать следующий шаг.'),
  (2,'Мне надо посоветоваться','выявить, кто и как влияет на решение о покупке.',array[
    'Конечно. А с кем планируете обсудить покупку?',
    'Что для этого человека будет наиболее важным при выборе автомобиля?',
    'А лично вас автомобиль и предложенные условия устраивают?',
    'Может быть, пригласим вас вместе, чтобы я смог ответить на все вопросы?'
  ],'пытаться убедить клиента принять решение без участия семьи.',
    'выяснить позицию клиента и вовлечь в переговоры человека, влияющего на покупку.'),
  (3,'Дорого','понять, что именно клиент считает дорогим.',array[
    'Подскажите, дорого относительно вашего бюджета или другого предложения?',
    'На какую стоимость вы ориентировались изначально?',
    'Если мы найдём подходящий вариант по бюджету, сам автомобиль вас устраивает?',
    'Для вас важнее итоговая стоимость автомобиля, размер доплаты или ежемесячный платёж?'
  ],'сразу предлагать дополнительную скидку.','определить причину ценового возражения и предложить обоснованное решение.'),
  (4,'Я сам перезвоню','сохранить контакт и согласовать дальнейшее взаимодействие.',array[
    'Хорошо. Подскажите, какие вопросы вы ещё хотите для себя решить?',
    'Что должно произойти, чтобы вы вернулись к вопросу покупки автомобиля?',
    'Давайте я подготовлю для вас расчёт, чтобы вам было проще сравнить варианты.',
    'Вам будет удобно, если я сам свяжусь с вами в четверг после обеда?'
  ],'отпустить клиента без договорённости о следующем контакте.',
    'получить согласие на конкретный следующий контакт, не оказывая давления.')
) as seed(number,title,task,phrases,mistake,goal)
cross join public.academy_knowledge_categories category
where category.id = '30a8ca00-1eab-49a7-a6ff-000000000001'
on conflict (id) do nothing;

notify pgrst, 'reload schema';
commit;

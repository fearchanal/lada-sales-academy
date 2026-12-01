import {
  options, defaults, directions, buildPrompt, prepareReviewReport,
  sharedChatUrl, scoringCriteria, scoringPenalties, reportDetails
} from './training.mjs?v=knowledge-base';
import {
  stages, additionalSkills, competenceTotals, competenceLevel, planDraft, compareStages, spreadsheetCsv
} from './progress.mjs?v=training-plan';
import { readResultWorkbooks } from './excel.mjs?v=knowledge-base';
import { createKnowledge, knowledgeText } from './knowledge.mjs?v=knowledge-base';

const $ = id => document.getElementById(id);
const db = globalThis.supabase?.createClient(
  'https://ywyiemypzojrfsizxyuh.supabase.co',
  'sb_publishable_Qo7Rmr9L_ctJBjx6n_OzGg_A0JdnT05',
  { auth: { detectSessionInUrl: false } }
);

const state = {
  profile: null,
  people: [],
  trainings: [],
  tasks: [],
  legacyTasks: [],
  evaluations: new Map(),
  legacyReviews: new Map(),
  chatgptEvaluations: new Map(),
  reportIds: new Set(),
  rubric: null,
  view: 'overview',
  sessionVersion: 0,
  refreshVersion: 0,
  task: null,
  knowledgeMaterialId: null,
  generated: null,
  review: null,
  taskDraft: null,
  rubricVersions: new Map()
};

const dateTime = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow'
});
const dateOnly = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium', timeZone: 'Europe/Moscow'
});
const numeric = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
// The published sample belongs to a fictional seller and is displayed locally.
const sampleWorkbooks = {
  id: 'bac80dd3-5428-4efb-8ec4-2ebfe9c0da06',
  sellerId: '11000000-0000-0000-0000-000000000002'
};
const scoreColumns = 'training_id,score,max_score,base_score,stage_scores,rubric_id,criterion_marks';
const viewNames = {
  overview: 'Обзор',
  game: 'Новая тренировка',
  history: 'История',
  tasks: 'Задания и планы',
  knowledge: 'База знаний',
  analytics: 'Статистика'
};

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function action(label, callback, className = 'quiet') {
  const button = element('button', label, className);
  button.type = 'button';
  button.addEventListener('click', event => { run(event, callback, button); });
  return button;
}

function notice(message = '', type = 'ok', target = $('notice')) {
  target.hidden = !message;
  target.textContent = message;
  if (target === $('notice')) {
    target.className = 'message';
    target.dataset.type = type;
  }
}

function failure(error) {
  if (error?.code === '23505') return 'Эта запись уже сохранена. Обновите страницу для проверки.';
  if (error?.code === '42501' || error?.status === 403) return 'У этой учётной записи нет доступа к операции.';
  if (error?.code === 'PGRST205' || error?.code === 'PGRST204') return 'Не удалось загрузить настройки академии. Повторите позже.';
  if (error?.code === 'invalid_credentials') return 'Проверьте электронную почту и пароль.';
  if (error?.code === 'over_request_rate_limit' || error?.status === 429) return 'Слишком много попыток. Попробуйте позже.';
  if (error?.code === 'P0001' || error instanceof Error && !error.code && !error.status) {
    if (/[а-яё]/i.test(error.message)) return error.message;
  }
  return 'Не удалось завершить действие. Проверьте подключение и повторите попытку.';
}

async function run(event, callback, control = event?.submitter, target = $('notice')) {
  event?.preventDefault();
  if (control?.disabled) return;
  control && (control.disabled = true);
  notice('', 'ok', target);
  try {
    await callback();
  } catch (error) {
    notice(failure(error), 'error', target);
  } finally {
    if (control) control.disabled = false;
  }
}

function read(response) {
  if (response.error) throw response.error;
  return response.data;
}

const admin = () => state.profile?.role === 'admin';
const sellerName = id => state.people.find(person => person.id === id)?.full_name ?? 'Сотрудник';
const sellers = () => state.people.filter(person => person.role === 'seller');
const values = form => Object.fromEntries(new FormData(form));
const field = (form, name) => form.elements.namedItem(name);
const formattedDate = value => value ? dateOnly.format(new Date(value)) : 'Без срока';
const reviewed = training => state.reportIds.has(training.id)
  || state.evaluations.has(training.id) || state.legacyReviews.has(training.id);

function evaluationForStats(training) {
  const manager = state.evaluations.get(training.id);
  if (manager?.score != null) return { ...manager, source: 'РОП' };
  const chatgpt = state.chatgptEvaluations.get(training.id);
  return chatgpt?.score != null ? { ...chatgpt, source: 'ChatGPT' } : null;
}

function show(view, focus = true) {
  state.view = view;
  for (const [id, label] of Object.entries(viewNames)) {
    $(id).hidden = id !== view;
    const navButton = document.querySelector(`[data-view="${id}"]`);
    if (id === view) {
      navButton.setAttribute('aria-current', 'page');
      $('page-title').textContent = label;
    } else {
      navButton.removeAttribute('aria-current');
    }
  }
  if (focus) $('page-title').focus();
}

function replaceOptions(select, list, selected = select.value) {
  select.replaceChildren(...list.map(([value, label]) => new Option(label, value)));
  if (list.some(([value]) => value === selected)) select.value = selected;
}

function updatePeople() {
  const list = sellers().map(person => [person.id, person.full_name]);
  for (const id of ['game-seller', 'task-owner']) replaceOptions($(id), list);
  for (const id of ['history-seller', 'task-seller']) replaceOptions($(id), [['', 'Все продавцы'], ...list]);
  for (const id of ['game-seller-field', 'history-seller-field', 'task-seller-field', 'new-task', 'quick-plan', 'export-history']) {
    $(id).hidden = !admin();
  }
  $('assign-game').hidden = !admin() || Boolean(state.task || state.knowledgeMaterialId);
}

async function pageRows(table, columns, order, modify = query => query) {
  const rows = [];
  const pageSize = 250;
  for (let from = 0; ; from += pageSize) {
    let query = db.from(table).select(columns);
    for (const name of order) query = query.order(name, { ascending: false, nullsFirst: false });
    const data = read(await modify(query).range(from, from + pageSize - 1));
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}

async function refresh() {
  const sessionVersion = state.sessionVersion;
  const refreshVersion = ++state.refreshVersion;
  const result = await Promise.all([
    pageRows('profiles', 'id,full_name,role', ['id']),
    pageRows('trainings', 'id,seller_id,direction,car_model,difficulty,customer_type,reply_limit,game_format,outcome,created_at,academy_task_id', ['created_at','id']),
    pageRows('academy_evaluations', scoreColumns, ['updated_at','training_id']),
    pageRows('reviews', 'training_id,score,max_score,reviewed_at', ['reviewed_at','training_id'], query => query.eq('confirmed', true)),
    pageRows('academy_tasks', '*', ['created_at','id']),
    pageRows('assignments', '*', ['created_at','id']),
    pageRows('learning_plans', '*', ['created_at','id']),
    pageRows('academy_rubrics', '*', ['version_at','id']),
    pageRows('academy_chatgpt_evaluations', scoreColumns, ['updated_at','training_id']),
    pageRows('trainings', 'id', ['id'], query => query.not('academy_report', 'is', null))
  ]);
  if (sessionVersion !== state.sessionVersion || refreshVersion !== state.refreshVersion) return;
  const [people, trainings, evaluations, legacyReviews, tasks, oldAssignments, oldPlans, rubrics, chatgptEvaluations, reports] = result;
  state.people = people.sort((a, b) => a.full_name.localeCompare(b.full_name, 'ru'));
  state.trainings = trainings;
  state.tasks = tasks;
  state.evaluations = new Map(evaluations.map(entry => [entry.training_id, entry]));
  state.legacyReviews = new Map(legacyReviews.map(entry => [entry.training_id, entry]));
  state.chatgptEvaluations = new Map(chatgptEvaluations.map(entry => [entry.training_id, entry]));
  state.reportIds = new Set(reports.map(entry => entry.id));
  state.rubric = rubrics[0] ?? null;
  state.rubricVersions = new Map(rubrics.map(rubric => [rubric.id, rubric]));
  state.legacyTasks = [
    ...oldAssignments.map(item => ({ ...item, kind: 'task', legacy: true })),
    ...oldPlans.map(item => ({ ...item, title: item.skill, description: item.task, kind: 'plan', legacy: true }))
  ];
  updatePeople();
  renderOverview();
  renderHistory();
  renderTasks();
  renderAnalytics();
  if (state.view === 'knowledge') await knowledge.load();
}

async function openSession(user) {
  const version = ++state.sessionVersion;
  const response = await db.from('profiles').select('id,full_name,role').eq('id', user.id).maybeSingle();
  if (version !== state.sessionVersion) return;
  const profile = read(response);
  if (!profile || !['admin', 'seller'].includes(profile.role)) {
    await db.auth.signOut({ scope: 'local' });
    throw new Error('Для этой учётной записи не настроен доступ. Обратитесь к РОПу.');
  }
  state.profile = profile;
  $('who').textContent = `${profile.full_name} · ${admin() ? 'РОП' : 'Продавец'}`;
  $('account').hidden = false;
  $('login').hidden = true;
  $('app').hidden = false;
  show('overview');
  await refresh();
}

function clearSession() {
  state.sessionVersion++;
  state.refreshVersion++;
  Object.assign(state, {
    profile: null, people: [], trainings: [], tasks: [], legacyTasks: [], rubric: null,
    evaluations: new Map(), legacyReviews: new Map(), chatgptEvaluations: new Map(), reportIds: new Set(),
    task: null, generated: null,
    review: null, taskDraft: null, rubricVersions: new Map()
  });
  document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
  for (const id of ['who','metrics','overview-work','overview-history','history-list','task-list',
    'team-stats','matrix','detail-content','review-context','review-scoring','task-parameters']) $(id).replaceChildren();
  for (const id of ['game-seller','task-owner','history-seller','task-seller']) $(id).replaceChildren();
  for (const id of ['auth','result','excel-result','review-form','task-form']) $(id).reset();
  $('history-status').value = '';
  $('task-status').value = '';
  $('account').hidden = true;
  $('app').hidden = true;
  $('login').hidden = false;
  knowledge.reset();
  resetGame();
}

function groupedTasks() {
  const submitted = new Set(state.trainings.map(training => training.academy_task_id).filter(Boolean));
  return [...state.tasks, ...state.legacyTasks].map(item => ({
    ...item, done: Boolean(item.completed_at || submitted.has(item.id)
      || ['completed','done','выполнено'].includes(item.status))
  })).sort((a, b) => Number(a.done) - Number(b.done)
    || (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999')
    || (b.created_at ?? '').localeCompare(a.created_at ?? ''));
}

function entry(title, subtitle, status, done = false) {
  const card = element('article', undefined, 'item');
  const head = element('div', undefined, 'panel-head');
  head.append(element('h3', title), element('span', status, done ? 'status done' : 'status'));
  card.append(head);
  if (subtitle) card.append(element('p', subtitle, 'muted'));
  return card;
}

function scoreLabel(review) {
  if (review?.score == null || review?.max_score == null) return 'Разбор без баллов';
  return `${numeric.format(review.score)} / ${numeric.format(review.max_score)}`;
}

function trainingCard(training) {
  const managerReview = state.evaluations.get(training.id) ?? state.legacyReviews.get(training.id);
  const scored = evaluationForStats(training);
  const hasReport = state.reportIds.has(training.id);
  const status = scored ? `${scoreLabel(scored)} · ${scored.source}`
    : hasReport ? 'Разбор ChatGPT получен'
    : managerReview ? `${scoreLabel(managerReview)} · РОП` : 'Без разбора';
  const title = `${training.car_model} · ${training.direction}`;
  const meta = [admin() ? sellerName(training.seller_id) : '',
    training.created_at ? dateTime.format(new Date(training.created_at)) : '', training.difficulty].filter(Boolean).join(' · ');
  const card = entry(title, meta, status, reviewed(training));
  if (training.outcome) card.append(element('p', training.outcome, 'preserve'));
  const actions = element('div', undefined, 'actions');
  actions.append(action('Открыть результат', () => openDetail(training.id)));
  card.append(actions);
  return card;
}

function taskCard(item) {
  const kind = item.knowledge_material_id
    ? (item.kind === 'training' ? 'Практика по материалу' : 'Изучение материала')
    : { training: 'Тренировка', task: 'Задание', plan: 'Индивидуальный план' }[item.kind];
  const overdue = item.due_date && item.due_date < new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Moscow'
  }).format(new Date());
  const status = item.done ? 'Выполнено' : overdue ? 'Просрочено' : 'В работе';
  const meta = [kind, admin() ? sellerName(item.seller_id) : '', formattedDate(item.due_date)].filter(Boolean).join(' · ');
  const card = entry(item.title, meta, status, item.done);
  if (item.description) card.append(element('p', item.description, 'preserve'));
  if (item.success_criteria) card.append(element('p', `Критерий выполнения — ${item.success_criteria}`, 'preserve'));
  if (item.parameters && item.kind === 'training') {
    card.append(element('p', summarize(item.parameters), 'muted'));
  }
  const actions = element('div', undefined, 'actions');
  if (item.knowledge_material_id) actions.append(action('Открыть материал', () => knowledge.readAssigned(item.knowledge_material_id)));
  if (item.source_training_id) {
    actions.append(action('Связанный результат', () => openDetail(item.source_training_id)));
  }
  const completedTraining = state.trainings.find(training => training.academy_task_id === item.id);
  if (completedTraining) actions.append(action('Результат тренировки', () => openDetail(completedTraining.id)));
  if (!item.done && !item.legacy) {
    if (item.kind === 'training') {
      actions.append(action('Открыть тренировку', () => loadAssignment(item)));
    } else {
      actions.append(action(item.knowledge_material_id ? 'Отметить изученным' : 'Отметить выполненным', async () => {
        const updated = read(await db.from('academy_tasks').update({ completed_at: new Date().toISOString() })
          .eq('id', item.id).select('id').maybeSingle());
        if (!updated) throw new Error('Задание уже изменилось. Обновите список.');
        await refresh();
        notice('Задание отмечено выполненным.');
      }));
    }
  }
  if (actions.childElementCount) card.append(actions);
  return card;
}

function listInto(id, items, render, emptyText) {
  $(id).replaceChildren(...(items.length ? items.map(render) : [element('p', emptyText, 'empty')]));
}

function renderOverview() {
  const open = groupedTasks().filter(item => !item.done);
  const reports = state.trainings.filter(training => state.reportIds.has(training.id));
  const stats = [
    [admin() ? 'Продавцы' : 'Ваши тренировки', admin() ? sellers().length : state.trainings.length],
    ['Разборы ChatGPT', reports.length],
    [admin() ? 'Тренировок в истории' : 'Оценок с баллами', admin() ? state.trainings.length : state.trainings.filter(evaluationForStats).length],
    ['Задания и планы в работе', open.length]
  ];
  $('metrics').replaceChildren(...stats.map(([label, count]) => {
    const card = element('div', undefined, 'metric');
    card.append(element('strong', count), element('span', label, 'muted'));
    return card;
  }));
  $('overview-work-title').textContent = admin() ? 'Готовые разборы ChatGPT' : 'Ближайшие задания';
  if (admin()) listInto('overview-work', reports.slice(0, 4), trainingCard, 'Разборы появятся, когда продавцы отправят результаты.');
  else listInto('overview-work', open.slice(0, 4), taskCard, 'Активных заданий пока нет.');
  listInto('overview-history', state.trainings.slice(0, 4), trainingCard, 'Здесь появятся отправленные результаты.');
}

function renderHistory() {
  const owner = $('history-seller').value;
  const status = $('history-status').value;
  const selected = state.trainings.filter(training =>
    (!owner || training.seller_id === owner)
    && (!status || reviewed(training) === (status === 'reviewed')));
  $('history-count').textContent = `Всего ${selected.length}`;
  listInto('history-list', selected, trainingCard, 'Нет тренировок по выбранным фильтрам.');
}

function renderTasks() {
  const owner = $('task-seller').value;
  const status = $('task-status').value;
  const selected = groupedTasks().filter(item =>
    (!owner || item.seller_id === owner) && (!status || item.done === (status === 'done')));
  listInto('task-list', selected, taskCard, 'Нет заданий и планов по выбранным фильтрам.');
}

function tableInto(id, headers, rows) {
  const wrapper = element('div', undefined, 'table-wrap');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', id === 'matrix' ? 'Матрица компетенций' : 'Статистика тренировок');
  const table = element('table');
  const head = table.createTHead().insertRow();
  for (const label of headers) {
    const th = element('th', label);
    th.scope = 'col';
    head.append(th);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    const [label, ...cells] = row;
    const th = element('th', label);
    th.scope = 'row';
    tr.append(th);
    for (const value of cells) {
      const td = element('td');
      if (value instanceof Node) td.append(value);
      else td.textContent = value;
      tr.append(td);
    }
  }
  wrapper.append(table);
  $(id).replaceChildren(wrapper);
}

function renderAnalytics() {
  $('analytics-title').textContent = admin() ? 'Статистика отдела' : 'Моя статистика';
  const members = sellers();
  const summary = members.map(person => {
    const trainings = state.trainings.filter(training => training.seller_id === person.id);
    const scored = trainings.map(evaluationForStats).filter(Boolean);
    const full = trainings.filter(training => training.direction === 'Полный цикл продажи')
      .map(evaluationForStats).filter(review => Number(review?.max_score) === 100);
    const average = full.length ? full.reduce((total, review) => total + Number(review.score), 0) / full.length : null;
    const recent = full.slice(0, 3).reverse().map(review => `${numeric.format(review.score)} (${review.source})`).join(' → ') || '—';
    return { name: person.full_name, average, row: [person.full_name, trainings.length,
      trainings.filter(training => state.reportIds.has(training.id)).length, scored.length,
      full.length, average == null ? '—' : numeric.format(average), recent],
      totals: competenceTotals(scored, state.rubricVersions) };
  });
  tableInto('team-stats', ['Продавец','Игры','Разборы ChatGPT','Оценок с баллами','Из них за полный цикл',
    'Средний балл за полный цикл','Последние баллы за полный цикл'],
    [...summary].sort((a,b) => (b.average ?? -1) - (a.average ?? -1)).map(person => person.row));
  const matrix = [...stages, ...Object.keys(additionalSkills)].map(name => [name, ...summary.map(person => {
    const total = person.totals.get(name);
    if (!total?.max) return '—';
    const percent = 100 * total.score / total.max;
    const style = percent >= 85 ? 'level-strong' : percent >= 75 ? 'level-develop' : 'level-weak';
    const cell = element('div', undefined, style);
    cell.append(element('strong', `${numeric.format(percent)}%`), element('span', competenceLevel(percent)));
    return cell;
  })]);
  tableInto('matrix', ['Навык', ...summary.map(person => person.name)], matrix);
}

function exportHistory() {
  if (!admin()) return;
  const rows = [['Дата (МСК)', 'Продавец', 'Модель', 'Направление', 'Сложность', 'Итог игры',
    'Балл', 'Максимум', 'Источник оценки', 'Повтор по тренировке']];
  for (const training of state.trainings) {
    const evaluation = evaluationForStats(training) ?? state.legacyReviews.get(training.id);
    const assignment = state.tasks.find(item => item.id === training.academy_task_id);
    const previous = state.trainings.find(item => item.id === assignment?.source_training_id);
    rows.push([training.created_at ? dateTime.format(new Date(training.created_at)) : '',
      sellerName(training.seller_id), training.car_model, training.direction, training.difficulty,
      training.outcome, evaluation?.score ?? '', evaluation?.max_score ?? '', evaluation?.source ?? (evaluation ? 'Ранее сохранённая оценка' : ''),
      previous?.created_at ? dateTime.format(new Date(previous.created_at)) : '']);
  }
  const url = URL.createObjectURL(new Blob([spreadsheetCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  const link = element('a');
  link.href = url;
  link.download = 'lada-training-history.csv';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function summarize(parameters) {
  return [parameters.direction, parameters.car_model, parameters.difficulty,
    parameters.customer_type, parameters.reply_limit ? `${parameters.reply_limit} реплик` : 'до логического завершения',
    parameters.game_format].filter(Boolean).join(' · ');
}

function getGame() {
  const params = {};
  for (const name of Object.keys(options)) {
    const value = field($('parameters'), name).value;
    params[name] = name === 'reply_limit' ? Number(value) || null : value;
  }
  const sellerId = admin() ? $('game-seller').value : state.profile.id;
  if (!sellerId) throw new Error('Выберите продавца.');
  return { params, sellerId, taskId: state.task?.id ?? null, knowledgeMaterialId: state.knowledgeMaterialId };
}

function resetGame() {
  state.task = null;
  state.knowledgeMaterialId = null;
  state.generated = null;
  $('selected-task').hidden = true;
  $('clear-task').hidden = true;
  $('selected-task').textContent = '';
  $('game-seller').disabled = false;
  $('prompt-tools').hidden = true;
  $('prompt').value = '';
  for (const name of Object.keys(options)) {
    const select = field($('parameters'), name);
    select.disabled = false;
    select.value = String(defaults[name] ?? '');
  }
  $('assign-game').hidden = !admin();
}

function loadAssignment(item) {
  if (item.knowledge_material_id) return startKnowledgePractice(item.knowledge_material_id, item);
  state.knowledgeMaterialId = null;
  state.task = item;
  state.generated = null;
  $('prompt-tools').hidden = true;
  $('selected-task').hidden = false;
  $('selected-task').textContent = `Назначено РОПом — ${item.title}`;
  $('clear-task').hidden = false;
  $('assign-game').hidden = true;
  $('game-seller').value = item.seller_id;
  $('game-seller').disabled = true;
  for (const name of Object.keys(options)) {
    const select = field($('parameters'), name);
    select.value = String(item.parameters[name] ?? '');
    select.disabled = true;
  }
  show('game');
  return generateGame();
}

async function startKnowledgePractice(id, assignment = null) {
  const sessionVersion = state.sessionVersion;
  const material = await knowledge.getPublished(id);
  if (state.sessionVersion !== sessionVersion) return;
  resetGame();
  state.task = assignment;
  state.knowledgeMaterialId = id;
  const direction = assignment?.parameters.direction ?? material.practice_direction;
  const select = field($('parameters'), 'direction');
  select.value = direction;
  select.disabled = true;
  if (assignment) {
    $('game-seller').value = assignment.seller_id;
    $('game-seller').disabled = true;
  }
  $('selected-task').hidden = false;
  $('selected-task').textContent = `${assignment ? 'Назначено РОПом' : 'Материал из базы знаний'} · ${material.title}`;
  $('clear-task').hidden = false;
  $('assign-game').hidden = true;
  show('game');
}

async function generateGame() {
  const game = getGame();
  if (directions[game.params.direction] && !scoringCriteria(state.rubric, game.params.direction).length) {
    throw new Error('Не удалось загрузить конкурсный лист. Обновите данные и сформируйте промт ещё раз.');
  }
  const id = crypto.randomUUID();
  const rubricId = state.rubric?.id ?? null;
  let context;
  if (game.knowledgeMaterialId) {
    const sessionVersion = state.sessionVersion;
    const material = await knowledge.getPublished(game.knowledgeMaterialId);
    if (state.sessionVersion !== sessionVersion || JSON.stringify(getGame()) !== JSON.stringify(game)) return;
    if (!game.taskId && material.practice_direction !== game.params.direction) {
      throw new Error('Режим изменился. Откройте тренировку из карточки заново.');
    }
    context = { title: material.title, text: knowledgeText(material) };
  }
  const prompt = buildPrompt({ ...game.params, seller_name: sellerName(game.sellerId) }, state.rubric, { id, ...game, rubricId }, context);
  state.generated = { ...game, id, rubricId, prompt };
  $('prompt').value = state.generated.prompt;
  $('prompt-tools').hidden = false;
}

function invalidateGame() {
  state.generated = null;
  $('prompt-tools').hidden = true;
  $('prompt').value = '';
}

async function submitResult() {
  const generated = state.generated;
  const current = getGame();
  if (!generated || JSON.stringify(current) !== JSON.stringify({
    params: generated.params, sellerId: generated.sellerId, taskId: generated.taskId, knowledgeMaterialId: generated.knowledgeMaterialId
  })) throw new Error('Сначала сформируйте промт для этой тренировки.');
  const fields = values($('result'));
  const dialogue = fields.dialogue.trim();
  if (dialogue.length < 12) throw new Error('Добавьте полный диалог с обеими ролями.');
  const url = sharedChatUrl(fields.academy_shared_url);
  if (fields.academy_shared_url.trim() && !url) throw new Error('Вставьте ссылку «Поделиться» на диалог ChatGPT или оставьте поле пустым.');
  const report = prepareReviewReport(fields.academy_report);
  if (!report.text) throw new Error('Вставьте разбор ChatGPT целиком.');
  await saveResult(generated, dialogue, report, fields.outcome.trim(), url);
}

async function submitExcelResult() {
  const sessionVersion = state.sessionVersion;
  const fields = values($('excel-result'));
  const { id, settings, dialogue, report } = await readResultWorkbooks(fields.dialogue_file, fields.review_file);
  if (state.sessionVersion !== sessionVersion) return;
  const { sellerId, taskId, params, rubricId, knowledgeMaterialId } = settings;
  if (id === sampleWorkbooks.id && sellerId === sampleWorkbooks.sellerId && taskId === null) {
    showSampleResult(params, dialogue, report);
    return;
  }
  if (admin() ? !sellers().some(seller => seller.id === sellerId) : state.profile?.id !== sellerId) {
    throw new Error('В файлах указан другой продавец. Войдите под его учётной записью или выберите его файлы.');
  }
  const rubric = state.rubricVersions.get(rubricId);
  const generated = state.generated?.id === id ? state.generated : null;
  if (generated && (generated.sellerId !== sellerId || generated.taskId !== taskId
    || generated.knowledgeMaterialId !== knowledgeMaterialId || generated.rubricId !== rubricId
    || JSON.stringify(generated.params) !== JSON.stringify(params))) {
    throw new Error('Параметры в файлах отличаются от параметров упражнения. Попросите ChatGPT повторить экспорт Excel.');
  }
  const prompt = generated?.prompt ?? (knowledgeMaterialId ? null
    : buildPrompt({ ...params, seller_name: sellerName(sellerId) }, rubric, { id, ...settings }));
  await saveResult({ id, sellerId, taskId, params, prompt, knowledgeMaterialId }, dialogue, report);
}

function showSampleResult(params, dialogue, report) {
  const content = $('detail-content');
  const training = {
    ...params, seller_name: 'Учебный продавец', dialogue,
    academy_report: report.text, outcome: report.outcome
  };
  content.replaceChildren(element('p', 'Учебный пример. Результат открыт для просмотра и не добавлен в историю отдела.', 'info'));
  addSource(content, training, false, false);
  renderReview(content, JSON.parse(report.text), false, training, true);
  $('detail-dialog').showModal();
}

async function saveResult(game, dialogue, report, outcome = '', url = null) {
  const response = await db.from('trainings').insert({
    ...game.params, seller_id: game.sellerId, prompt: game.prompt, dialogue,
    outcome: outcome || report.outcome || null, academy_report: report.text,
    academy_shared_url: url, academy_task_id: game.taskId, academy_request_id: game.id,
    ...(game.knowledgeMaterialId ? { knowledge_material_id: game.knowledgeMaterialId } : {})
  });
  let alreadySaved = false;
  if (response.error?.code === '23505') {
    alreadySaved = Boolean(read(await db.from('trainings').select('id')
      .eq('seller_id', game.sellerId).eq('academy_request_id', game.id).maybeSingle()));
    if (!alreadySaved) throw new Error(game.taskId
      ? 'По этой тренировке уже отправлен результат. Откройте историю.'
      : 'Не удалось подтвердить сохранение. Проверьте историю тренировок.');
  } else {
    read(response);
  }
  $('result').reset();
  $('excel-result').reset();
  resetGame();
  show('history');
  try {
    await refresh();
    notice(alreadySaved ? 'Эта тренировка уже есть в истории.'
      : report.structured
      ? 'Диалог и разбор сохранены. Результат доступен РОПу.'
      : 'Диалог и текстовый разбор сохранены. Для подсчёта баллов нужен итоговый блок отчёта из ChatGPT.');
  } catch {
    notice('Результат сохранён. Историю можно обновить кнопкой «Обновить данные».');
  }
}

function addTurnLinks(parent, content) {
  for (const part of content.split(/(\[#\d+\])/g)) {
    const match = /^\[#(\d+)\]$/.exec(part);
    if (!match) {
      parent.append(part);
      continue;
    }
    const button = element('button', `Реплика №${match[1]}`, 'turn-link');
    button.type = 'button';
    button.addEventListener('click', () => {
      const turn = button.closest('dialog')?.querySelector(`[data-turn="${match[1]}"]`);
      if (!turn) return;
      turn.closest('details').open = true;
      turn.focus();
      turn.scrollIntoView({ block: 'center' });
    });
    parent.append(button);
  }
}

function labeledText(parent, label, content, linkTurns = false) {
  if (!content) return;
  const section = element('section', undefined, 'stack');
  const text = element('p', undefined, 'preserve');
  if (linkTurns) addTurnLinks(text, content);
  else text.textContent = content;
  section.append(element('h3', label), text);
  parent.append(section);
}

function disclosure(parent, label, content) {
  if (!content) return;
  const details = element('details');
  details.append(element('summary', label), element('pre', content));
  parent.append(details);
  return details;
}

function externalLink(label, url) {
  const link = element('a', label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

async function trainingResult(id) {
  const summary = state.trainings.find(training => training.id === id);
  if (!summary) throw new Error('Тренировка недоступна. Обновите историю.');
  const result = await db.from('trainings').select('dialogue,prompt,academy_report,academy_shared_url').eq('id', id).single();
  return { ...summary, ...read(result) };
}

function addSource(parent, training, expand = false, includeReport = true) {
  const meta = `${training.seller_name ?? sellerName(training.seller_id)} · ${summarize(training)}`;
  const { turn_offsets: offsets } = reportDetails(training.academy_report);
  parent.append(element('p', meta, 'muted'));
  labeledText(parent, 'Итог игры', training.outcome, Boolean(offsets));
  const dialogue = disclosure(parent, 'Полный диалог', training.dialogue);
  if (dialogue) {
    dialogue.open = expand;
    if (offsets) {
      const list = element('div', undefined, 'stack');
      offsets.forEach((start, index) => {
        const end = index === offsets.length - 1 ? training.dialogue.length : offsets[index + 1] - 2;
        const turn = element('p', training.dialogue.slice(start, end).replace(/^\[#(\d+)\]/, '№$1'), 'preserve turn');
        turn.dataset.turn = index + 1;
        turn.tabIndex = -1;
        list.append(turn);
      });
      dialogue.lastChild.replaceWith(list);
    }
  }
  else parent.append(element('p', 'Диалог к этой записи не приложен.', 'empty'));
  if (includeReport) disclosure(parent, 'Разбор ChatGPT', training.academy_report);
  if (!expand) disclosure(parent, 'Промт тренировки', training.prompt);
  const url = sharedChatUrl(training.academy_shared_url ?? '');
  if (url) parent.append(externalLink('Открыть опубликованный чат', url));
}

function contestStatus(value) {
  if (value >= 85) return 'Готов / высокий уровень';
  if (value >= 75) return 'Условно готов / точечная доработка';
  return 'Не готов / повторная подготовка';
}

function renderReview(parent, review, legacy, training, imported = false) {
  const section = element('section', undefined, 'stack');
  const report = imported ? reportDetails(training.academy_report) : {};
  const linkTurns = Boolean(report.turn_offsets);
  section.append(element('h3', imported ? 'Разбор ChatGPT' : legacy ? 'Ранее сохранённая оценка' : 'Разбор РОПа'));
  if (imported) section.append(element('p', 'Отчёт загружен после тренировки.', 'muted'));
  const score = review.score != null && review.max_score != null;
  let title = score ? scoreLabel(review) : 'Разбор без баллов';
  if (!legacy && score && training.direction === 'Полный цикл продажи' && Number(review.max_score) === 100) {
    title += ` · ${contestStatus(Number(review.score))}`;
  }
  section.append(element('strong', title));
  if (!legacy && score) {
    const deductions = Number(review.base_score) - Number(review.score);
    section.append(element('p', deductions > 0
      ? `Базовая оценка — ${numeric.format(review.base_score)}. Итог после критических штрафов — ${numeric.format(review.score)}.`
      : `Базовая оценка — ${numeric.format(review.base_score)}.`, 'muted'));
    const marks = Object.entries(review.stage_scores ?? {}).map(([stage, result]) =>
      `${stage} — ${numeric.format(result.score)} / ${numeric.format(result.max)}`);
    disclosure(section, 'Баллы по этапам', marks.join('\n'));
    if (imported) {
      const rubric = state.rubricVersions.get(review.rubric_id);
      const facts = scoringCriteria(rubric, training.direction).flatMap(criterion => {
        const mark = review.criterion_marks?.[criterion.id];
        return mark ? [`${criterion.title} · ${mark.percent}%\n${mark.evidence}`] : [];
      });
      const penalties = scoringPenalties(rubric, training.direction)
        .filter(penalty => review.penalty_marks?.[penalty.id])
        .map(penalty => `${penalty.points} · ${penalty.title}\n${review.penalty_marks[penalty.id]}`);
      for (const [label, rows] of [['Критерии и факты', facts], ['Применённые штрафы', penalties]]) {
        const content = rows.join('\n\n');
        const details = disclosure(section, label, content);
        if (linkTurns && details) {
          details.lastChild.textContent = '';
          addTurnLinks(details.lastChild, content);
        }
      }
    }
  }
  labeledText(section, 'Что получилось', review.strengths, linkTurns);
  labeledText(section, 'Ошибки и упущенные возможности', review.mistakes, linkTurns);
  if (imported) {
    labeledText(section, 'Как можно было ответить', report.better_phrases, linkTurns);
    labeledText(section, 'Тема следующей тренировки', report.next_training, linkTurns);
  }
  labeledText(section, 'Действия продавца', review.recommendations, linkTurns);
  labeledText(section, imported ? 'Что может проверить РОП' : 'Действия РОПа', review.manager_actions, linkTurns);
  parent.append(section);
}

function addTrainingProgress(parent, training) {
  const task = state.tasks.find(item => item.id === training.academy_task_id);
  const earlier = state.trainings.find(item => item.id === task?.source_training_id) ??
    state.trainings.slice(state.trainings.findIndex(item => item.id === training.id) + 1)
      .find(item => item.seller_id === training.seller_id && item.direction === training.direction
        && compareStages(evaluationForStats(item), evaluationForStats(training)).length);
  if (earlier) {
    const prior = evaluationForStats(earlier);
    const current = evaluationForStats(training);
    const comparison = compareStages(prior, current);
    const heading = task?.source_training_id ? 'Повторная проверка' : 'Динамика к предыдущей сопоставимой игре';
    const description = comparison.map(stage =>
      `${stage.stage} — ${numeric.format(stage.previous)}% → ${numeric.format(stage.current)}%`);
    if (comparison.length) description.push(`Источники оценок — ${prior.source} → ${current.source}.`);
    else description.push('Сопоставление появится, когда у обеих игр будут оценены общие этапы.');
    disclosure(parent, heading, description.join('\n'));
  }
  const followUps = groupedTasks().filter(item => item.source_training_id === training.id);
  if (followUps.length) {
    disclosure(parent, 'Назначения по этой игре', followUps.map(item =>
      `${item.title} · ${item.done ? 'Выполнено' : 'В работе'} · ${formattedDate(item.due_date)}`).join('\n'));
  }
}

async function openDetail(id) {
  const version = state.sessionVersion;
  const [training, current, previous, chatgpt] = await Promise.all([
    trainingResult(id),
    db.from('academy_evaluations').select('*').eq('training_id', id).maybeSingle(),
    db.from('reviews').select('*').eq('training_id', id).eq('confirmed', true).maybeSingle(),
    db.from('academy_chatgpt_evaluations').select('*').eq('training_id', id).maybeSingle()
  ]);
  if (version !== state.sessionVersion) return;
  const content = $('detail-content');
  content.replaceChildren();
  const report = read(chatgpt);
  addSource(content, training, false, !report);
  const review = read(current);
  const legacy = read(previous);
  if (report) renderReview(content, report, false, training, true);
  if (review || legacy) renderReview(content, review ?? legacy, !review, training);
  if (!report && !review && !legacy && !training.academy_report) {
    content.append(element('p', 'К этой тренировке разбор пока не приложен.', 'empty'));
  }
  addTrainingProgress(content, training);
  if (admin()) {
    const actions = element('div', undefined, 'actions');
    actions.append(action(review ? 'Редактировать комментарий РОПа' : 'Добавить комментарий РОПа', async () => {
      await openReview(id);
      $('detail-dialog').close();
    }));
    const source = review ?? report;
    if (source) {
      actions.append(action('Поставить задание', () => openTask({ training, review: source, kind: 'task' })));
      actions.append(action('Составить план', () => openTask({ training, review: source, kind: 'plan' })));
    }
    actions.append(action('Назначить повторную игру', () => {
      const params = Object.fromEntries(Object.keys(options).map(name => {
        const value = training[name];
        return [name, options[name].includes(String(value ?? '')) ? value : defaults[name]];
      }));
      openTask({ training, game: { params, sellerId: training.seller_id }, review: source });
    }));
    content.append(actions);
  }
  if (!$('detail-dialog').open) $('detail-dialog').showModal();
}

function scoreOptionText(criterion) {
  return `100% — ${criterion.full}\n50% — ${criterion.partial}\n0% — ${criterion.missing}`;
}

function createMarkField(criterion, mark) {
  const row = element('div', undefined, 'scorerow');
  row.dataset.criterion = criterion.id;
  row.append(element('h3', `№ ${criterion.id} · ${criterion.title}`));
  row.append(element('p', `Максимум — ${numeric.format(criterion.max)}`, 'muted'));
  disclosure(row, 'Как оценить', scoreOptionText(criterion));
  const grid = element('div', undefined, 'form-grid');
  const label = element('label', `Оценка критерия ${criterion.id}`);
  const select = element('select');
  replaceOptions(select, [['', 'Выберите оценку'], ['0','0%'], ['50','50%'], ['100','100%']], String(mark?.percent ?? ''));
  label.append(select);
  const evidence = element('label', `Факт по критерию ${criterion.id}`);
  const text = element('textarea');
  text.rows = 2;
  text.maxLength = 1200;
  text.value = mark?.evidence ?? '';
  text.placeholder = 'Цитата или наблюдаемое действие';
  evidence.append(text);
  grid.append(label, evidence);
  row.append(grid);
  return row;
}

function createPenaltyField(penalty, evidence) {
  const row = element('div', undefined, 'scorerow');
  row.dataset.penalty = penalty.id;
  const label = element('label', undefined, 'penalty');
  const checkbox = element('input');
  checkbox.type = 'checkbox';
  checkbox.checked = Boolean(evidence);
  label.append(checkbox, element('span', `${penalty.points} · ${penalty.title}`));
  const fact = element('label', `Факт по штрафу ${penalty.id}`);
  const text = element('textarea');
  text.rows = 2;
  text.maxLength = 1200;
  text.value = evidence ?? '';
  fact.append(text);
  fact.hidden = !checkbox.checked;
  checkbox.addEventListener('change', () => { fact.hidden = !checkbox.checked; });
  row.append(label, fact);
  return row;
}

function renderScoreControls(training, review, rubric) {
  const panel = $('review-scoring');
  panel.replaceChildren();
  const criteria = training.dialogue?.trim() ? scoringCriteria(rubric, training.direction) : [];
  const penalties = criteria.length ? scoringPenalties(rubric, training.direction) : [];
  $('review-mode').options[1].disabled = !criteria.length;
  if (!criteria.length) {
    $('review-mode').value = 'notes';
    return;
  }
  const maxima = criteria.reduce((sum, field) => sum + field.max, 0);
  panel.append(element('p', `${rubric.title} · ${criteria.length} критериев · максимум ${maxima}`, 'info'));
  const groups = new Map();
  for (const criterion of criteria) {
    if (!groups.has(criterion.stage)) {
      const group = element('details');
      group.append(element('summary', criterion.stage));
      groups.set(criterion.stage, group);
      panel.append(group);
    }
    groups.get(criterion.stage).append(createMarkField(criterion, review?.criterion_marks?.[criterion.id]));
  }
  if (groups.size === 1) groups.values().next().value.open = true;
  if (penalties.length) {
    const group = element('details');
    group.append(element('summary', 'Критические штрафы'));
    group.append(element('p', 'Один наблюдаемый факт — один штраф.', 'muted'));
    for (const penalty of penalties) group.append(createPenaltyField(penalty, review?.penalty_marks?.[penalty.id]));
    panel.append(group);
  }
  const preview = element('output', '', 'info');
  preview.id = 'score-preview';
  panel.append(preview);
  const updatePreview = () => {
    let count = 0;
    let base = 0;
    for (const row of panel.querySelectorAll('[data-criterion]')) {
      const id = row.dataset.criterion;
      const chosen = row.querySelector('select').value;
      if (!chosen) continue;
      const criterion = criteria.find(item => item.id === id);
      count++;
      base += criterion.max * Number(chosen) / 100;
    }
    const selected = [...panel.querySelectorAll('[data-penalty]')]
      .filter(row => row.querySelector('input').checked).map(row => row.dataset.penalty);
    const deduction = penalties.filter(item => selected.includes(item.id)).reduce((sum, item) => sum + item.points, 0);
    preview.textContent = `Отмечено ${count} из ${criteria.length} · предварительно ${numeric.format(Math.max(0, base + deduction))} / ${maxima}`;
  };
  panel.onchange = updatePreview;
  updatePreview();
}

async function openReview(id) {
  if (!admin()) return;
  const version = state.sessionVersion;
  const [training, response] = await Promise.all([trainingResult(id),
    db.from('academy_evaluations').select('*').eq('training_id', id).maybeSingle()]);
  if (version !== state.sessionVersion) return;
  const existing = read(response);
  const rubric = state.rubricVersions.get(existing?.rubric_id) ?? state.rubric;
  state.review = { training, existing, rubric };
  const form = $('review-form');
  form.reset();
  for (const name of ['strengths','mistakes','recommendations','manager_actions']) {
    field(form, name).value = existing?.[name] ?? '';
  }
  const context = $('review-context');
  context.replaceChildren();
  addSource(context, training, true, !state.chatgptEvaluations.has(id));
  $('review-mode').value = existing?.rubric_id ? 'score' : 'notes';
  renderScoreControls(training, existing, rubric);
  $('review-scoring').hidden = $('review-mode').value !== 'score';
  notice('', 'ok', $('review-error'));
  if (!$('review-dialog').open) $('review-dialog').showModal();
}

function getReviewMarks() {
  const criterionMarks = {};
  const penaltyMarks = {};
  const seen = new Set();
  for (const row of $('review-scoring').querySelectorAll('[data-criterion]')) {
    const select = row.querySelector('select');
    const text = row.querySelector('textarea');
    const evidence = text.value.trim();
    if (!select.value || !evidence) {
      row.closest('details').open = true;
      (select.value ? text : select).focus();
      throw new Error(`Укажите оценку и факт по критерию № ${row.dataset.criterion}.`);
    }
    criterionMarks[row.dataset.criterion] = { percent: Number(select.value), evidence };
  }
  for (const row of $('review-scoring').querySelectorAll('[data-penalty]')) {
    if (!row.querySelector('input').checked) continue;
    const field = row.querySelector('textarea');
    const evidence = field.value.trim();
    const normalized = evidence.replace(/\s+/g,' ').toLowerCase();
    if (!evidence || seen.has(normalized)) {
      row.closest('details').open = true;
      field.focus();
      throw new Error(evidence ? 'Один факт может использоваться только для одного штрафа.' : 'Укажите факт для выбранного штрафа.');
    }
    seen.add(normalized);
    penaltyMarks[row.dataset.penalty] = evidence;
  }
  return { criterion_marks: criterionMarks, penalty_marks: penaltyMarks };
}

async function saveReview() {
  if (!admin() || !state.review) return;
  const { training, existing, rubric } = state.review;
  const review = Object.fromEntries(Object.entries(values($('review-form'))).map(([key, value]) => [key, value.trim()]));
  if (!review.recommendations || !review.manager_actions) throw new Error('Укажите конкретные действия продавца и РОПа.');
  Object.assign(review, $('review-mode').value === 'score'
    ? { rubric_id: rubric.id, ...getReviewMarks() }
    : { rubric_id: null, criterion_marks: {}, penalty_marks: {} });
  if (existing) {
    const saved = read(await db.from('academy_evaluations').update(review)
      .eq('training_id', training.id).eq('updated_at', existing.updated_at)
      .select('training_id').maybeSingle());
    if (!saved) throw new Error('Разбор изменился. Откройте его заново, чтобы увидеть последнюю версию.');
  } else {
    read(await db.from('academy_evaluations').insert({ ...review, training_id: training.id }));
  }
  $('review-dialog').close();
  try {
    await refresh();
    notice('Разбор сохранён.');
  } catch {
    notice('Разбор сохранён. Историю можно обновить кнопкой «Обновить данные».');
  }
}

function openTask({ game, training, review, kind = 'task', suggestPlan = false } = {}) {
  if (!admin()) return;
  if (!sellers().length) throw new Error('Нет доступных продавцов.');
  const form = $('task-form');
  form.reset();
  state.taskDraft = { game, training, suggestPlan, requestId: null };
  const type = $('task-kind');
  type.value = game ? 'training' : kind;
  type.options[2].hidden = !game;
  type.disabled = Boolean(game);
  const owner = $('task-owner');
  owner.value = game?.sellerId ?? training?.seller_id ?? $('game-seller').value ?? owner.value;
  owner.disabled = Boolean(game || training);
  $('task-parameters').hidden = !game;
  $('task-parameters').textContent = game ? summarize(game.params) : '';
  $('task-dialog-title').textContent = game ? 'Назначить тренировку' : suggestPlan ? 'План тренировок' : 'Новое задание или план';
  $('plan-basis').hidden = !suggestPlan;
  if (game) {
    field(form, 'title').value = `${training ? 'Повтор · ' : ''}${game.params.direction} · ${game.params.car_model}`;
    if (training && review) field(form, 'description').value = review.recommendations ?? '';
  }
  if (!game && training && review) {
    field(form, 'title').value = `${kind === 'plan' ? 'План' : 'Задание'} · ${training.direction}`;
    field(form, 'description').value = review.recommendations ?? '';
    if (kind === 'plan') {
      const stages = Object.entries(review.stage_scores ?? {}).sort(([, a], [, b]) =>
        Number(a.score) / Number(a.max) - Number(b.score) / Number(b.max));
      if (stages.length) {
        field(form, 'description').value = `Этапы для отработки — ${stages.slice(0, 2).map(([name]) => name).join(', ')}.\n\n${review.recommendations}`;
      }
    }
  }
  if (suggestPlan) {
    type.disabled = true;
    applyPlanDraft();
  }
  notice('', 'ok', $('task-error'));
  $('task-dialog').showModal();
}

function applyPlanDraft() {
  const owner = $('task-owner').value;
  const form = $('task-form');
  const reviews = state.trainings.filter(training => training.seller_id === owner)
    .map(evaluationForStats).filter(Boolean);
  const plan = planDraft(reviews, state.rubricVersions);
  field(form, 'title').value = plan?.title ?? 'Стартовая диагностика';
  field(form, 'description').value = plan?.description ?? 'Провести одну игру полного цикла и выбрать приоритет после разбора.';
  field(form, 'success_criteria').value = plan?.success ?? 'Отправить полный диалог и разбор в Академию.';
  $('plan-basis').textContent = plan ? 'Черновик построен по оценённым этапам и повторяющимся ошибкам.'
    : reviews.length ? 'В сохранённых оценках нет устойчивой слабой зоны. Проверьте навыки в новой игре.'
    : 'Оценок пока нет. План начинается со стартовой диагностики.';
}

async function saveTask() {
  const draft = state.taskDraft;
  if (!admin() || !draft) return;
  const fields = values($('task-form'));
  const title = fields.title.trim();
  if (!title) throw new Error('Укажите название.');
  if (!draft.game && (!fields.description.trim() || !fields.success_criteria.trim())) {
    throw new Error('Укажите действия и критерий выполнения.');
  }
  draft.requestId ??= crypto.randomUUID();
  const response = await db.from('academy_tasks').insert({
    id: draft.requestId,
    kind: draft.game ? 'training' : draft.suggestPlan ? 'plan' : fields.kind,
    seller_id: draft.game?.sellerId ?? draft.training?.seller_id ?? $('task-owner').value,
    title,
    description: fields.description.trim(),
    success_criteria: fields.success_criteria.trim(),
    due_date: fields.due_date || null,
    parameters: draft.game?.params ?? null,
    source_training_id: draft.training?.id ?? null
  });
  if (response.error?.code === '23505') {
    const saved = read(await db.from('academy_tasks').select('id').eq('id', draft.requestId).maybeSingle());
    if (!saved) throw response.error;
  } else {
    read(response);
  }
  $('task-dialog').close();
  show('tasks');
  try {
    await refresh();
    notice('Назначение сохранено.');
  } catch {
    notice('Назначение сохранено. Список можно обновить кнопкой «Обновить данные».');
  }
}

for (const [name, list] of Object.entries(options)) {
  const pairs = list.map(value => [value, value || 'До логического завершения']);
  replaceOptions(field($('parameters'), name), pairs, String(defaults[name] ?? ''));
}
replaceOptions(field($('kb-material-form'), 'practice_direction'), options.direction.map(direction => [direction, direction]));
const knowledge = createKnowledge({
  db, admin, sellers, defaults, read, pageRows, element, action, run, notice, show, refresh, practice: startKnowledgePractice
});
$('nav').addEventListener('click', event => {
  const button = event.target.closest('button[data-view]');
  const view = button?.dataset.view;
  if (view) show(view);
  if (view === 'knowledge') run(event, knowledge.load, button);
});
$('quick-game').addEventListener('click', event => run(event, () => {
  show('game');
  return generateGame();
}, $('quick-game')));
$('quick-result').addEventListener('click', () => {
  if (admin()) {
    $('history-status').value = 'reviewed';
    renderHistory();
    show('history');
  } else {
    show('game', false);
    $('submit-title').focus();
  }
});
$('quick-plan').addEventListener('click', event => run(event, () => openTask({ kind: 'plan', suggestPlan: true }), $('quick-plan')));
$('task-owner').addEventListener('change', () => { if (state.taskDraft?.suggestPlan) applyPlanDraft(); });
$('export-history').addEventListener('click', event => run(event, exportHistory, $('export-history')));
for (const id of ['history-seller','history-status']) $(id).addEventListener('change', renderHistory);
for (const id of ['task-seller','task-status']) $(id).addEventListener('change', renderTasks);
document.querySelectorAll('.close-dialog').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
$('review-mode').addEventListener('change', () => {
  $('review-scoring').hidden = $('review-mode').value !== 'score';
});
$('auth').addEventListener('submit', event => run(event, async () => {
  if (!db) throw new Error('Не удалось подключиться к академии. Обновите страницу.');
  const credentials = values($('auth'));
  const { user } = read(await db.auth.signInWithPassword({ ...credentials, email: credentials.email.trim() }));
  $('auth').reset();
  await openSession(user);
}));
$('logout').addEventListener('click', event => run(event, async () => {
  read(await db.auth.signOut({ scope: 'local' }));
  clearSession();
}));
$('refresh').addEventListener('click', event => run(event, refresh, $('refresh')));
$('parameters').addEventListener('submit', event => run(event, generateGame));
$('parameters').addEventListener('change', invalidateGame);
$('clear-task').addEventListener('click', resetGame);
$('assign-game').addEventListener('click', event => run(event, () => openTask({ game: getGame() }), $('assign-game')));
$('new-task').addEventListener('click', event => run(event, () => openTask(), $('new-task')));
$('copy').addEventListener('click', event => run(event, async () => {
  try {
    await navigator.clipboard.writeText($('prompt').value);
    notice('Промт скопирован.');
  } catch {
    $('prompt').focus();
    $('prompt').select();
    notice('Промт выделен. Скопируйте его с клавиатуры.');
  }
}, $('copy')));
$('result').addEventListener('submit', event => run(event, submitResult));
$('excel-result').addEventListener('submit', event => run(event, submitExcelResult));
$('review-form').addEventListener('submit', event => run(event, saveReview, event.submitter, $('review-error')));
$('task-form').addEventListener('input', () => { if (state.taskDraft) state.taskDraft.requestId = null; });
$('task-form').addEventListener('submit', event => run(event, saveTask, event.submitter, $('task-error')));

if (db) {
  db.auth.onAuthStateChange(event => {
    if (event === 'SIGNED_OUT' && state.profile) clearSession();
  });
  run(null, async () => {
    const { session } = read(await db.auth.getSession());
    if (!session) return;
    const response = await db.auth.getUser();
    if (response.error?.status === 401 || response.error?.status === 403) {
      await db.auth.signOut({ scope: 'local' });
      return;
    }
    await openSession(read(response).user);
  });
} else {
  notice('Не удалось загрузить подключение к академии. Обновите страницу.', 'error');
}

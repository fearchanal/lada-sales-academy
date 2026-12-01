import { readDialogueWorkbook, readAnalysisWorkbook, workbookBase64 } from './excel.mjs?v=central-review';
import { buildAnalysisPrompt } from './training.mjs?v=central-review';

const $ = id => document.getElementById(id);
export const reviewStatus = {
  registered: 'Промт готов', pending: 'Ожидает проверки', returned: 'Возвращена',
  clarification: 'Требует уточнения', confirmed: 'Проверена', legacy: 'Архив'
};

const blocks = [
  ['checklist','Чек-лист',[['criterion','Критерий'],['status','Статус'],['quote','Цитата'],['justification','Обоснование']]],
  ['errors','Ошибки',[['skill','Навык'],['quote','Цитата'],['mistake','Ошибка'],['consequence','Последствие'],['correct_action','Что сделать'],['priority','Приоритет']]],
  ['recommendations','Рекомендации',[['skill','Навык'],['situation','Ситуация'],['recommended_action','Действие'],['example_phrase','Пример фразы'],['purpose','Цель']]],
  ['competencies','Компетенции',[['skill','Навык'],['status','Статус'],['justification','Обоснование']]],
  ['seller_tasks','Рекомендованные задания продавцу',[['skill','Навык'],['task','Задание'],['success_criteria','Критерий выполнения'],['priority','Приоритет']]],
  ['manager_tasks','Задания РОПу',[['skill','Навык'],['task','Задание'],['success_criteria','Критерий выполнения'],['priority','Приоритет']]]
];

export function createReview({ db, admin, profile, read, run, action, element, notice, show, refresh, entry,
  labelText, addTurnLinks, dateTime, numeric, rubricFor, createTask }) {
  let proposedDialogue;
  let active;
  let proposedReview;
  let opening = 0;
  const sourceTable = 'academy_dialogue_files';
  const reviewTable = 'academy_review_revisions';

  function rpc(name, data) {
    return db.rpc('academy_' + name, data).then(read);
  }

  function register(game, prompt) {
    return rpc('register_attempt', { p_id: game.id, p_seller: game.sellerId, p_name: game.sellerName,
      p_params: game.params, p_task: game.taskId, p_material: game.knowledgeMaterialId, p_prompt: prompt });
  }

  function reset() {
    ++opening;
    proposedDialogue = proposedReview = active = null;
    $('excel-result').reset();
    $('analysis-import').reset();
    $('review-return').reset();
    $('review-prompt').value = '';
    for (const id of ['dialogue-preview-content','review-context','analysis-preview','review-versions','queue-list']) $(id).replaceChildren();
    $('analysis-actions').hidden = $('analysis-preview').hidden = true;
  }

  async function getAttempt(id) {
    return read(await db.from('academy_attempts').select('*').eq('id',id).maybeSingle());
  }

  async function getSource(attempt) {
    return read(await db.from(sourceTable).select('revision,game_status,outcome,legend,turns,submitted_at')
      .eq('training_id', attempt.id).eq('revision', attempt.source_revision).single());
  }

  function renderDialogue(parent, source, expand = false) {
    labelText(parent, 'Итог игры', source.outcome ?? source.parameters?.outcome);
    const status = source.game_status ?? source.parameters?.status;
    if (status) parent.append(element('p', `Статус игры — ${status}`, 'muted'));
    const legend = element('details');
    legend.append(element('summary', 'Легенда покупателя'));
    const list = element('dl', undefined, 'review-grid');
    for (const row of source.legend) {
      const field = element('div');
      field.append(element('dt', row.parameter), element('dd', row.value, 'preserve'));
      list.append(field);
    }
    legend.append(list);
    const dialogue = element('details');
    dialogue.open = expand;
    dialogue.append(element('summary', `Полный диалог · ${source.turns.length} реплик`));
    const turns = element('div', undefined, 'turn-list');
    for (const turn of source.turns) {
      const row = element('article', undefined, 'turn');
      row.dataset.turn = turn.turn_id;
      row.tabIndex = -1;
      row.append(element('strong', `№${turn.turn_id} · ${turn.role === 'seller' ? 'Продавец' : 'Покупатель'}`),
        element('p', turn.text, 'preserve'));
      turns.append(row);
    }
    dialogue.append(turns);
    parent.append(legend, dialogue);
  }

  async function checkDialogue() {
    const file = $('excel-result').elements.namedItem('dialogue_file').files[0];
    const parsed = await readDialogueWorkbook(file);
    const meta = parsed.parameters;
    const person = profile();
    if (person?.role !== 'seller' || person.id !== meta.seller_id) throw new Error('В файле указан другой продавец.');
    const attempt = await getAttempt(meta.training_id);
    if (profile()?.id !== person.id) return;
    if (!attempt) throw new Error('Тренировка с этим номером не зарегистрирована. Сформируйте промт в Академии.');
    if (meta.seller_name !== attempt.seller_name || meta.mode !== attempt.parameters.direction ||
      ['car_model','difficulty','customer_type','game_format'].some(key => meta[key] !== attempt.parameters[key])) {
      throw new Error('В Excel изменены фамилия или параметры исходной тренировки.');
    }
    const content = $('dialogue-preview-content');
    content.replaceChildren(element('p', `${meta.seller_name} · ${meta.mode} · ${meta.car_model} · ${meta.training_id}`, 'muted'));
    renderDialogue(content, parsed, true);
    if (attempt.state === 'returned') labelText(content, 'Комментарий РОПа', attempt.return_comment);
    notice('', 'ok', $('dialogue-preview-error'));
    proposedDialogue = { parsed, file, attempt };
    $('dialogue-preview').showModal();
  }

  async function sendDialogue() {
    const { parsed, file, attempt } = proposedDialogue;
    await rpc('submit_dialogue', {
      p_id: attempt.id, p_parameters: parsed.parameters, p_legend: parsed.legend, p_turns: parsed.turns,
      p_workbook: await workbookBase64(file), p_expected: attempt.source_revision
    });
    proposedDialogue = null;
    $('dialogue-preview').close();
    $('excel-result').reset();
    show('history');
    await refresh();
    notice('Диалог отправлен руководителю.');
  }

  function renderGrade(parent, review, training, isPreview = false) {
    const report = review.payload;
    const overall = report.overall;
    parent.append(element('h3', isPreview ? 'Предпросмотр анализа' : 'Подтверждённый разбор'));
    if (review.confirmed_at) parent.append(element('p', `Подтверждено ${dateTime.format(new Date(review.confirmed_at))}`, 'muted'));
    const score = review.score == null ? 'Разбор без итоговых баллов' : `${numeric.format(review.score)} / ${numeric.format(review.max_score)}`;
    parent.append(element('strong', score));
    if (report.parameters.analysis_status === 'requires_clarification') {
      parent.append(element('p', 'Анализ требует уточнения.', 'info'));
    }
    labelText(parent, 'Фактический результат', overall.outcome);
    labelText(parent, 'Сильные стороны', overall.strengths);
    labelText(parent, 'Вывод', overall.conclusion);
    for (const [key, title, labels] of blocks) {
      if (!report[key]?.length || (key === 'manager_tasks' && !admin())) continue;
      const group = element('details');
      group.append(element('summary', `${title} · ${report[key].length}`));
      const rows = element('div', undefined, 'review-rows');
      for (const row of report[key]) {
        const card = element('article', undefined, 'item');
        for (const [field, label] of labels) {
          if (!row[field]) continue;
          const text = element('p', undefined, 'preserve');
          text.append(element('strong', label + ' — '), row[field]);
          card.append(text);
        }
        if (row.score != null) {
          card.append(element('p', row.max_score == null ? `Баллы — ${numeric.format(row.score)}`
            : `Баллы — ${numeric.format(row.score)} / ${numeric.format(row.max_score)}`));
        }
        if (row.turn_ids?.length) {
          const links = element('p');
          addTurnLinks(links, row.turn_ids.map(id => `[#${id}]`).join(' '));
          card.append(links);
        }
        if (!isPreview && admin() && key === 'seller_tasks' && training) {
          card.append(action('Назначить продавцу', () => createTask(training, row)));
        }
        rows.append(card);
      }
      group.append(rows);
      parent.append(group);
    }
  }

  function operation(name, document = null, comment = null) {
    const { attempt } = active;
    return rpc('review_operation', { p_id: attempt.id, p_expected: attempt.source_revision,
      p_operation: name, p_document: document, p_comment: comment });
  }

  async function open(id) {
    if (!admin()) return;
    const sequence = ++opening;
    const attempt = await getAttempt(id);
    if (!attempt || !attempt.source_revision) throw new Error('Диалог ещё не загружен.');
    const [source, revisions, events] = await Promise.all([
      getSource(attempt),
      db.from(reviewTable).select('*').eq('training_id',id).order('created_at',{ascending:false}).then(read),
      db.from('academy_review_events').select('*').eq('training_id',id).order('created_at',{ascending:false}).then(read)
    ]);
    if (opening !== sequence || !admin()) return;
    active = { attempt, source, revisions, events };
    const body = $('review-context');
    body.replaceChildren(element('p', `${attempt.seller_name} · ${attempt.parameters.direction} · ${reviewStatus[attempt.state]}`, 'muted'));
    renderDialogue(body, source);
    if (attempt.return_comment) labelText(body, 'Комментарий к возврату', attempt.return_comment);
    $('review-prompt').value = buildAnalysisPrompt(attempt, rubricFor(attempt.checklist_id));
    $('analysis-import').reset();
    $('review-return').reset();
    $('analysis-import').hidden = $('review-return').hidden = attempt.state === 'returned';
    $('analysis-actions').hidden = $('analysis-preview').hidden = true;
    $('analysis-preview').replaceChildren();
    proposedReview = null;
    notice('', 'ok', $('review-error'));
    renderVersions();
    if (!$('review-dialog').open) $('review-dialog').showModal();
  }

  function renderVersions() {
    const container = $('review-versions');
    container.replaceChildren();
    if (!active.revisions.length && !active.events.length) return;
    const list = element('details');
    list.append(element('summary', 'История проверок и возвратов'));
    const inner = element('div', undefined, 'stack');
    for (const revision of active.revisions) {
      const when = dateTime.format(new Date(revision.created_at));
      const status = revision.id === active.attempt.current_review_id ? 'Текущая оценка'
        : revision.confirmed_at ? 'Ранее подтверждена' : 'Черновик';
      const card = entry(when, `Диалог, версия ${revision.source_revision}`, status, Boolean(revision.confirmed_at));
      card.append(action('Открыть версию анализа', async () => {
        if (revision.source_revision !== active.attempt.source_revision) {
          const base = await getSource({ id: active.attempt.id, source_revision: revision.source_revision });
          const body = $('review-context');
          body.replaceChildren(element('p', `Исходный диалог, версия ${revision.source_revision}`, 'info'));
          renderDialogue(body, base);
          body.append(action('Скачать эту версию диалога', () => download(revision.source_revision)));
        } else {
          const body = $('review-context');
          body.replaceChildren();
          renderDialogue(body, active.source);
        }
        preview(revision.payload, revision, revision.source_revision === active.attempt.source_revision && !revision.confirmed_at);
      }));
      inner.append(card);
    }
    for (const event of active.events.filter(event => event.action === 'returned')) {
      const card = entry(dateTime.format(new Date(event.created_at)), event.comment, 'Возвращена');
      inner.append(card);
    }
    list.append(inner);
    container.append(list);
  }

  function preview(payload, calculated, editable = true) {
    proposedReview = editable ? payload : null;
    const content = $('analysis-preview');
    content.replaceChildren();
    renderGrade(content, { ...calculated, payload }, null, true);
    content.hidden = false;
    $('analysis-actions').hidden = !editable || active.attempt.state === 'returned';
    $('review-confirm').hidden = payload.parameters.analysis_status !== 'ready';
  }

  async function importAnalysis() {
    if (!admin() || !active) return;
    const selected = active;
    clearAnalysisPreview();
    const file = $('analysis-import').elements.namedItem('analysis_file').files[0];
    const payload = await readAnalysisWorkbook(file);
    if (selected !== active) return;
    if (payload.parameters.training_id !== selected.attempt.id) throw new Error('Файл анализа относится к другой тренировке.');
    const checked = await operation('preview', payload);
    if (selected !== active) return;
    $('review-context').replaceChildren();
    renderDialogue($('review-context'), active.source);
    preview(payload, checked);
  }

  function clearAnalysisPreview() {
    proposedReview = null;
    $('analysis-actions').hidden = $('analysis-preview').hidden = true;
    $('analysis-preview').replaceChildren();
  }

  async function saveReview(operationName) {
    if (!admin() || !proposedReview) return;
    await operation(operationName, proposedReview);
    const id = active.attempt.id;
    await refresh();
    await open(id);
    notice(operationName === 'confirm' ? 'Оценка подтверждена и доступна продавцу.' : 'Черновик анализа сохранён.');
  }

  async function returnForChanges() {
    if (!admin()) return;
    const comment = $('review-return').elements.namedItem('comment').value;
    await operation('return', null, comment);
    $('review-dialog').close();
    await refresh();
    notice('Тренировка возвращена продавцу.');
  }

  async function download(revision = active.attempt.source_revision) {
    const id = active.attempt.id;
    const [source, saved] = await Promise.all([
      rpc('download_dialogue', { p_id: id, p_revision: revision }),
      getSource({ id, source_revision: revision })
    ]);
    if (!source) throw new Error('Исходный Excel недоступен.');
    const bytes = Uint8Array.from(atob(source), char => char.charCodeAt(0));
    const file = new File([bytes], id + '_Dialog.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const parsed = await readDialogueWorkbook(file);
    if (parsed.parameters.training_id !== id || parsed.parameters.seller_id !== active.attempt.seller_id ||
      saved.turns.length !== parsed.turns.length || saved.turns.some((turn,index) =>
        ['turn_id','role','text'].some(key => turn[key] !== parsed.turns[index][key]))) {
      throw new Error('Исходный файл не соответствует сохранённому диалогу. Верните тренировку для повторной отправки.');
    }
    const url = URL.createObjectURL(file);
    const anchor = element('a');
    anchor.href = url;
    anchor.download = id + '_Dialog.xlsx';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const dateKey = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });

  function renderQueue(trainings, attempts) {
    const waiting = trainings.filter(row => ['pending','clarification'].includes(attempts.get(row.id)?.state)).length;
    $('review-count').textContent = waiting ? `(${waiting})` : '';
    if (!admin()) return;
    const filters = Object.fromEntries(['seller','direction','from','to','status'].map(key => [key, $('queue-' + key).value]));
    const relevant = trainings.filter(row => {
      const attempt = attempts.get(row.id);
      if (!attempt?.source_revision) return false;
      const date = dateKey.format(new Date(row.created_at));
      return (!filters.seller || filters.seller === row.seller_id) && (!filters.direction || filters.direction === row.direction)
        && (!filters.from || date >= filters.from) && (!filters.to || date <= filters.to)
        && (!filters.status || filters.status === attempt.state);
    });
    const panel = $('queue-list');
    panel.replaceChildren(...relevant.map(row => {
      const attempt = attempts.get(row.id);
      const card = entry(attempt.seller_name, `${dateTime.format(new Date(row.created_at))} · ${row.direction} · ${row.car_model} · ${row.difficulty}`,
        reviewStatus[attempt.state], attempt.state === 'confirmed');
      card.append(action('Открыть проверку', () => open(row.id)));
      return card;
    }));
    if (!relevant.length) panel.append(element('p', 'Нет тренировок по выбранным фильтрам.', 'empty'));
  }

  $('excel-result').addEventListener('submit', event => run(event, checkDialogue));
  $('send-dialogue').addEventListener('click', event => run(event, sendDialogue, event.currentTarget, $('dialogue-preview-error')));
  $('analysis-import').addEventListener('submit', event => run(event, importAnalysis, event.submitter, $('review-error')));
  $('analysis-import').addEventListener('change', clearAnalysisPreview);
  $('review-confirm').addEventListener('click', event => run(event, () => saveReview('confirm'), event.currentTarget, $('review-error')));
  $('review-save-draft').addEventListener('click', event => run(event, () => saveReview('draft'), event.currentTarget, $('review-error')));
  $('review-return').addEventListener('submit', event => run(event, returnForChanges, event.submitter, $('review-error')));
  $('review-download').addEventListener('click', event => run(event, () => download(), event.currentTarget, $('review-error')));
  $('review-copy').addEventListener('click', event => run(event, async () => {
    try {
      await navigator.clipboard.writeText($('review-prompt').value);
      notice('Промт проверки скопирован.');
    } catch {
      const prompt = $('review-prompt');
      prompt.closest('details').open = true;
      prompt.focus();
      prompt.select();
    }
  }, event.currentTarget, $('review-error')));

  return { register, reset, getSource, renderDialogue, renderGrade, open, renderQueue };
}

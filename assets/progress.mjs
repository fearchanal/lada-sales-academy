export const stages = [
  'Контакт', 'Выявление потребностей', 'Презентация', 'Конкурентная работа', 'Тест-драйв',
  'Trade-in', 'Кредит / финпродукты', 'Переговоры / торг', 'Закрытие', 'Общие компетенции'
];

const practice = {
  'Контакт': ['Разыграть три первых минуты встречи с разными покупателями.', 'Представиться, узнать имя и согласовать формат встречи во всех трёх попытках.'],
  'Выявление потребностей': ['Провести две короткие игры с покупателями с разным мотивом.', 'Выяснить причину покупки, условия эксплуатации, приоритеты, срок и способ оплаты. Подвести итог и сверить его с клиентом.'],
  'Презентация': ['Подготовить по три связки «характеристика — преимущество — выгода» для двух профилей покупателей.', 'Показать три адресные выгоды и дважды проверить реакцию клиента.'],
  'Конкурентная работа': ['Разыграть сравнение с сопоставимым конкурентом на двух проверяемых параметрах.', 'Уточнить, что важно клиенту, признать сильную сторону конкурента и проверить реакцию на аргумент.'],
  'Тест-драйв': ['Разыграть приглашение, начало поездки и разговор после неё.', 'Предложить маршрут по потребностям клиента, обозначить точки проверки и договориться о следующем шаге.'],
  'Trade-in': ['Дважды отработать «Вы слишком дёшево оценили мой автомобиль».', 'Выяснить ожидание и источник сравнения, свести варианты к общей доплате и согласовать следующий шаг.'],
  'Кредит / финпродукты': ['Подготовить два условных расчёта для одного учебного клиента.', 'Уточнить первоначальный взнос и комфортный платёж, объяснить разницу в итоговой стоимости и согласовать следующий шаг.'],
  'Переговоры / торг': ['Отработать «Это дорого» и запрос максимальной скидки.', 'Уточнить причину, защитить ценность и получить встречное обязательство за каждую уступку.'],
  'Закрытие': ['Разыграть финал встречи с возражением «Мне надо подумать».', 'Сделать прямое предложение, уточнить препятствие и согласовать конкретное действие, дату или время.'],
  'Общие компетенции': ['Провести короткую ролевую игру с меняющимся ходом разговора.', 'Подтверждать понимание ответов клиента, резюмировать договорённости и управлять переходами между этапами.']
};

export const additionalSkills = {
  'Коммерческое предложение': ['43', '41'],
  'Работа с возражениями': ['37', '42', '45', '46', '50']
};

export function competenceTotals(reviews, rubricVersions) {
  const totals = new Map();
  function add(name, score, max) {
    if (!Number.isFinite(score) || !Number.isFinite(max) || max <= 0) return;
    const value = totals.get(name) ?? { score: 0, max: 0, count: 0 };
    value.score += score;
    value.max += max;
    value.count++;
    totals.set(name, value);
  }
  for (const review of reviews) {
    for (const [name, totalsForStage] of Object.entries(review.stage_scores ?? {})) {
      add(name, Number(totalsForStage.score), Number(totalsForStage.max));
    }
    const rubric = rubricVersions.get(review.rubric_id);
    if (!rubric) continue;
    for (const [name, ids] of Object.entries(additionalSkills)) {
      const selected = rubric.criteria.filter(criterion => ids.includes(criterion.id) && review.criterion_marks?.[criterion.id]);
      if (!selected.length) continue;
      const max = selected.reduce((sum, criterion) => sum + criterion.max, 0);
      const points = selected.reduce((sum, criterion) => sum + criterion.max * review.criterion_marks[criterion.id].percent / 100, 0);
      add(name, points, max);
    }
  }
  return totals;
}

export function competenceLevel(percent) {
  if (percent >= 85) return 'Сильный навык';
  if (percent >= 75) return 'Требует развития';
  return 'Слабый навык';
}

export function planDraft(reviews, rubricVersions) {
  const totals = competenceTotals(reviews, rubricVersions);
  const candidates = stages.filter(stage => totals.has(stage)).map(stage => {
    const total = totals.get(stage);
    return { stage, percent: 100 * total.score / total.max };
  }).sort((a, b) => a.percent - b.percent);
  const repeated = new Map();
  for (const review of reviews.slice(0, 8)) {
    const rubric = rubricVersions.get(review.rubric_id);
    for (const criterion of rubric?.criteria ?? []) {
      const mark = review.criterion_marks?.[criterion.id];
      if (!mark || mark.percent > 50) continue;
      const issue = repeated.get(criterion.title) ?? { stage: criterion.stage, title: criterion.title, count: 0 };
      issue.count++;
      repeated.set(criterion.title, issue);
    }
  }
  const recurring = [...repeated.values()].filter(item => item.count >= 2).sort((a,b) => b.count - a.count);
  const priorityStages = [...new Set([...recurring.map(item => item.stage),
    ...candidates.filter(item => item.percent < 85).map(item => item.stage)])].slice(0, 2);
  if (!priorityStages.length) return null;
  let description = '';
  let success = '';
  for (const [index, stage] of priorityStages.entries()) {
    const issues = recurring.filter(item => item.stage === stage).slice(0, 2)
      .map(item => `«${item.title}» — ${item.count} игры с оценкой 0–50%.`);
    const [exercise, check] = practice[stage];
    description += `${index + 1}. ${stage}. ${exercise}\n${issues.length ? issues.join(' ') + '\n' : ''}\n`;
    success += `${index + 1}. ${check}\n`;
  }
  return { title: `План · ${priorityStages.join(' и ')}`, description: description.trim(), success: success.trim() };
}

export function compareStages(previous, current) {
  return stages.flatMap(stage => {
    const a = previous?.stage_scores?.[stage];
    const b = current?.stage_scores?.[stage];
    if (!a?.max || !b?.max) return [];
    return [{ stage, previous: 100 * Number(a.score) / Number(a.max), current: 100 * Number(b.score) / Number(b.max) }];
  });
}

export function spreadsheetCsv(rows) {
  const cell = value => {
    let text = String(value ?? '');
    if (typeof value !== 'number' && /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + rows.map(row => row.map(cell).join(';')).join('\r\n');
}

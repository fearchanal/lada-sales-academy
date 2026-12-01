import { options, workbookFields, workbookHeaders } from './training.mjs?v=knowledge-base';

const decoder = new TextDecoder('utf-8', { fatal: true });
const maxArchive = 2 * 1024 * 1024;
const maxXml = 4 * 1024 * 1024;
const workbookError = () => new Error('Не удалось прочитать книгу Excel. Загрузите исходный файл .xlsx из тренировки.');
export const trainingNumber = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function zipEntries(buffer) {
  const view = new DataView(buffer);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  let end = buffer.byteLength - 22;
  const earliest = Math.max(0, end - 65535);
  while (end >= earliest && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== buffer.byteLength)) end--;
  if (end < earliest || u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) throw workbookError();

  let cursor = u32(end + 16);
  if (cursor + u32(end + 12) !== end) throw workbookError();
  const entries = new Map();
  for (let index = 0; index < u16(end + 10); index++) {
    if (cursor + 46 > end || u32(cursor) !== 0x02014b50) throw workbookError();
    const nameSize = u16(cursor + 28);
    const next = cursor + 46 + nameSize + u16(cursor + 30) + u16(cursor + 32);
    if (!nameSize || next > end) throw workbookError();
    const name = decoder.decode(new Uint8Array(buffer, cursor + 46, nameSize));
    if (entries.has(name)) throw workbookError();
    entries.set(name, {
      method: u16(cursor + 10), compressed: u32(cursor + 20), size: u32(cursor + 24),
      offset: u32(cursor + 42), flags: u16(cursor + 8)
    });
    cursor = next;
  }
  if (cursor !== end) throw workbookError();

  return async name => {
    const file = entries.get(name);
    if (!file) return null;
    const { method, compressed, size, offset, flags } = file;
    if (size > maxXml || flags & 1 || offset + 30 > end || u32(offset) !== 0x04034b50) throw workbookError();
    const start = offset + 30 + u16(offset + 26) + u16(offset + 28);
    if (start + compressed > end) throw workbookError();
    const bytes = new Uint8Array(buffer, start, compressed);
    if (method === 0 && compressed === size) return decoder.decode(bytes);
    if (method !== 8 || typeof DecompressionStream !== 'function') throw workbookError();

    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const output = new Uint8Array(size);
    let used = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (used + value.length > size) throw workbookError();
        output.set(value, used);
        used += value.length;
      }
    } finally {
      await reader.cancel();
    }
    if (used !== size) throw workbookError();
    return decoder.decode(output);
  };
}

const tags = (node, name) => [...node.getElementsByTagNameNS('*', name)];

function parseXml(source) {
  if (!source || /<!DOCTYPE|<!ENTITY/i.test(source)) throw workbookError();
  const xml = new DOMParser().parseFromString(source, 'application/xml');
  if (tags(xml, 'parsererror').length) throw workbookError();
  return xml;
}

function xmlText(node) {
  return tags(node, 't').filter(part => part.parentElement.localName !== 'rPh')
    .map(part => part.textContent)
    .join('')
    .replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

async function openWorkbook(file) {
  if (!file?.name.toLowerCase().endsWith('.xlsx') || !file.size || file.size > maxArchive) {
    throw new Error('Для каждого файла нужен Excel .xlsx размером до 2 МБ.');
  }
  try {
    const entry = zipEntries(await file.arrayBuffer());
    const workbook = parseXml(await entry('xl/workbook.xml'));
    const relationships = parseXml(await entry('xl/_rels/workbook.xml.rels'));
    const strings = await entry('xl/sharedStrings.xml');
    const shared = strings ? tags(parseXml(strings), 'si').map(xmlText) : [];
    return async (name, columns) => {
      const sheet = tags(workbook, 'sheet').find(item => item.getAttribute('name') === name);
      if (!sheet) throw new Error(`В Excel не найден лист «${name}».`);
      const id = [...sheet.attributes].find(attribute => attribute.localName === 'id')?.value;
      const link = tags(relationships, 'Relationship').find(item => item.getAttribute('Id') === id);
      const target = link?.getAttribute('Target')?.replace(/^\//, '');
      const path = target?.startsWith('xl/') ? target : `xl/${target}`;
      if (!/^xl\/worksheets\/[\w.-]+\.xml$/.test(path) || link.getAttribute('TargetMode') === 'External') throw workbookError();
      const rows = new Map();
      const data = tags(parseXml(await entry(path)), 'sheetData')[0];
      if (!data) throw workbookError();
      for (const row of tags(data, 'row')) {
        const number = Number(row.getAttribute('r'));
        if (!Number.isInteger(number) || number < 1 || number > 300 || rows.has(number)) throw workbookError();
        const values = Array(columns).fill('');
        for (const cell of tags(row, 'c')) {
          const address = /^([A-Z]+)([1-9]\d*)$/.exec(cell.getAttribute('r'));
          if (!address || Number(address[2]) !== number) throw workbookError();
          const type = cell.getAttribute('t');
          if (tags(cell, 'f').length || type === 'e') throw new Error(`Уберите формулы и ошибки на листе «${name}».`);
          const value = tags(cell, 'v')[0]?.textContent ?? '';
          const text = type === 'inlineStr' ? xmlText(cell) : type === 's' ? shared[Number(value)] : value;
          if (typeof text !== 'string') throw workbookError();
          const column = address[1].length === 1 ? address[1].charCodeAt(0) - 65 : columns;
          if (column < columns) values[column] = text;
          else if (text.trim()) throw new Error(`На листе «${name}» есть лишние столбцы.`);
        }
        rows.set(number, values);
      }
      return rows;
    };
  } catch (error) {
    if (error instanceof Error && /[а-яё]/i.test(error.message)) throw error;
    throw workbookError();
  }
}

function checkHeader(rows, index, headers, name) {
  if (!headers.every((header, column) => rows.get(index)?.[column]?.trim() === header)) {
    throw new Error(`На листе «${name}» изменены заголовки. Используйте исходный файл из тренировки.`);
  }
}

function records(rows, first) {
  return [...rows].filter(([index, row]) => index >= first && row.some(cell => cell.trim()))
    .sort(([left], [right]) => left - right).map(([, row]) => row);
}

function checkId(id) {
  if (!trainingNumber.test(id)) throw new Error('В Excel не указан корректный номер тренировки.');
  return id.toLowerCase();
}

function checkSettings(text) {
  let settings;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new Error('В оценке повреждены параметры тренировки. Попросите ChatGPT повторить экспорт Excel.');
  }
  const parameters = settings?.params;
  if (!trainingNumber.test(settings?.sellerId) || settings.taskId !== null && !trainingNumber.test(settings.taskId)
    || settings.knowledgeMaterialId != null && !trainingNumber.test(settings.knowledgeMaterialId)
    || settings.rubricId !== null && (typeof settings.rubricId !== 'string' || settings.rubricId.length > 100)
    || !parameters || !Object.keys(options).every(key => Object.hasOwn(parameters, key)
      && options[key].includes(String(parameters[key] ?? '')))) {
    throw new Error('В оценке указаны некорректные параметры тренировки.');
  }
  const params = Object.fromEntries(Object.keys(options).map(key => [key, key === 'reply_limit'
    ? Number(parameters[key]) || null : parameters[key]]));
  return {
    sellerId: settings.sellerId.toLowerCase(), taskId: settings.taskId?.toLowerCase() ?? null,
    knowledgeMaterialId: settings.knowledgeMaterialId?.toLowerCase() ?? null, rubricId: settings.rubricId, params
  };
}

function checkReferences(text, count) {
  const refs = text.trim().split(/[,;\s]+/).map(Number);
  if (!refs.every(number => Number.isInteger(number) && number >= 1 && number <= count)) {
    throw new Error('В оценке есть ссылка на реплику, которой нет в файле диалога.');
  }
  return [...new Set(refs)];
}

function collectMarks(rows, count, graded) {
  const marks = Object.create(null);
  for (const [rawId, title, ...fields] of rows) {
    const id = rawId.trim();
    const [percent, evidence, numbers] = graded ? fields : ['', ...fields];
    if (!/^[1-9]\d{0,2}$/.test(id) || Object.hasOwn(marks, id) || !title.trim() || !evidence.trim()
      || evidence.length > 180 || graded && !['0', '50', '100'].includes(percent.trim())) {
      throw new Error('Проверьте номера, баллы и факты на листах «Критерии» и «Штрафы».');
    }
    const refs = checkReferences(numbers, count).map(number => `[#${number}]`).join(' ');
    const fact = `${evidence.trim()} ${refs}`;
    marks[id] = graded ? { percent: Number(percent), evidence: fact } : fact;
  }
  return marks;
}

export async function readResultWorkbooks(dialogueFile, reportFile) {
  const [dialogueBook, reportBook] = await Promise.all([openWorkbook(dialogueFile), openWorkbook(reportFile)]);
  const [dialogueRows, summaryRows, criteriaRows, penaltyRows] = await Promise.all([
    dialogueBook('Диалог', 3), reportBook('Оценка', 2),
    reportBook('Критерии', 5), reportBook('Штрафы', 4)
  ]);
  if (dialogueRows.get(1)?.[0].trim() !== 'Номер тренировки') throw workbookError();
  const id = checkId(dialogueRows.get(1)[1].trim());
  checkHeader(dialogueRows, 3, workbookHeaders.dialogue, 'Диалог');
  checkHeader(summaryRows, 1, workbookHeaders.review, 'Оценка');
  checkHeader(criteriaRows, 1, workbookHeaders.criteria, 'Критерии');
  checkHeader(penaltyRows, 1, workbookHeaders.penalties, 'Штрафы');

  const summary = new Map();
  for (const [key, value] of records(summaryRows, 2)) {
    if (!['Номер тренировки', 'Параметры', ...Object.keys(workbookFields)].includes(key.trim()) || summary.has(key.trim())) {
      throw new Error('На листе «Оценка» есть лишние или повторяющиеся поля.');
    }
    summary.set(key.trim(), value.trim());
  }
  if (id !== checkId(summary.get('Номер тренировки') ?? '')) throw new Error('Файлы относятся к разным тренировкам.');

  const rows = records(dialogueRows, 4);
  const roles = new Set();
  const turns = rows.map(([rawNumber, rawRole, text], index) => {
    const role = rawRole.trim();
    if (rawNumber.trim() !== String(index + 1) || !['Клиент', 'Продавец'].includes(role) || !text.trim()) {
      throw new Error('В диалоге нужны последовательные номера, роли «Клиент» и «Продавец» и текст каждой реплики.');
    }
    roles.add(role);
    return `[#${index + 1}] ${role}: ${text}`;
  });
  const dialogue = turns.join('\n\n');
  if (roles.size !== 2 || dialogue.length > 250000) throw new Error('Проверьте полноту и длину диалога.');

  const settings = checkSettings(summary.get('Параметры'));
  let offset = 0;
  const turnOffsets = turns.map(turn => {
    const start = offset;
    offset += turn.length + 2;
    return start;
  });
  const report = { format: 'lada-review-v1', turn_offsets: turnOffsets };
  for (const [label, key] of Object.entries(workbookFields)) {
    const value = summary.get(label) ?? '';
    if (key !== 'rubric_id' && (!value || value.length > (key === 'outcome' ? 2000 : 4000))) {
      throw new Error(`Проверьте поле «${label}» в оценке. Оно пропущено или слишком длинное.`);
    }
    for (const match of value.matchAll(/\[#(\d+)\]/g)) checkReferences(match[1], turns.length);
    report[key] = value || null;
  }
  report.criterion_marks = collectMarks(records(criteriaRows, 2), turns.length, true);
  report.penalty_marks = collectMarks(records(penaltyRows, 2), turns.length, false);
  if ((report.rubric_id && report.rubric_id !== settings.rubricId)
    || Boolean(report.rubric_id) !== Boolean(Object.keys(report.criterion_marks).length)
    || !report.rubric_id && Object.keys(report.penalty_marks).length) {
    throw new Error('Версия чек-листа и строки оценивания не совпадают.');
  }
  const text = JSON.stringify(report);
  if (text.length > 25000) throw new Error('Разбор слишком длинный. Попросите ChatGPT сократить комментарии и повторить экспорт.');
  return { id, settings, dialogue, report: { text, structured: true, outcome: report.outcome } };
}

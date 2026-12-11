import { version, dialogueKeys, legendKeys, dialogueSheets, analysisKeys, overallKeys, analysisSheets } from './protocol.mjs?v=central-review';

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
  if ([...entries.keys()].some(name => /(^|\/)(?:vba[^/]*\.bin|externalLinks|embeddings|activeX|macrosheets|queryTables|connections\.xml)(\/|$)/i.test(name))) {
    throw new Error('В Excel обнаружены макросы, внешние подключения или встроенные объекты.');
  }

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

async function openWorkbook(file, rowLimit) {
  if (!file?.name.toLowerCase().endsWith('.xlsx') || !file.size || file.size > maxArchive) {
    throw new Error('Для каждого файла нужен Excel .xlsx размером до 2 МБ.');
  }
  try {
    const entry = zipEntries(await file.arrayBuffer());
    const workbook = parseXml(await entry('xl/workbook.xml'));
    const relationships = parseXml(await entry('xl/_rels/workbook.xml.rels'));
    const strings = await entry('xl/sharedStrings.xml');
    const shared = strings ? tags(parseXml(strings), 'si').map(xmlText) : [];
    const sheetNames = tags(workbook, 'sheet').map(sheet => sheet.getAttribute('name'));
    const readSheet = async (name, columns) => {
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
        if (!Number.isInteger(number) || number < 1 || number > rowLimit || rows.has(number)) throw workbookError();
        const values = Array(columns).fill('');
        for (const cell of tags(row, 'c')) {
          const address = /^([A-Z]+)([1-9]\d*)$/.exec(cell.getAttribute('r'));
          if (!address || Number(address[2]) !== number) throw workbookError();
          const type = cell.getAttribute('t');
          if (tags(cell, 'f').length || (type && !['n','s','str','inlineStr','d'].includes(type))) {
            throw new Error(`На листе «${name}» допускаются только текст и числа без формул.`);
          }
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
    return { sheetNames, readSheet };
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

export function records(rows, first) {
  return [...rows].filter(([index, row]) => index >= first && row.some(cell => cell.trim()))
    .sort(([left], [right]) => left - right).map(([, row]) => row);
}


export function fields(rows, keys, sheet, optional = []) {
  const values = Object.create(null);
  for (const [label, raw] of records(rows, 2)) {
    const key = label.trim();
    if (!keys.includes(key) || Object.hasOwn(values, key)) {
      throw new Error(`Лист «${sheet}» содержит неизвестный или повторяющийся ключ.`);
    }
    values[key] = raw.trim();
  }
  if (keys.some(key => !optional.includes(key) && !Object.hasOwn(values, key))) throw new Error(`На листе «${sheet}» пропущены обязательные ключи.`);
  return values;
}

export async function sheetsFrom(file, schema, rowLimit = 501, optional = []) {
  try {
    const { sheetNames, readSheet } = await openWorkbook(file, rowLimit);
    if (new Set(sheetNames).size !== sheetNames.length ||
      sheetNames.some(name => !schema.some(([known]) => known === name)) ||
      schema.some(([name]) => !optional.includes(name) && !sheetNames.includes(name))) {
      throw new Error(`Нужны листы ${schema.map(([name]) => '«' + name + '»').join(', ')}.`);
    }
    return await Promise.all(schema.map(async ([name, headers]) => {
      if (!sheetNames.includes(name)) return null;
      const rows = await readSheet(name, headers.length);
      checkHeader(rows, 1, headers, name);
      return rows;
    }));
  } catch (error) {
    if (error instanceof Error && /[а-яё]/i.test(error.message)) throw error;
    throw workbookError();
  }
}

function checkMetadata(parameters) {
  if (parameters.schema_version !== version || !trainingNumber.test(parameters.training_id)
    || !trainingNumber.test(parameters.seller_id)) throw new Error('В файле неверный номер тренировки, сотрудника или версия формата.');
}

export async function readDialogueWorkbook(file) {
  const [meta, portrait, dialogue] = await sheetsFrom(file, dialogueSheets);
  const parameters = fields(meta, dialogueKeys, 'Параметры');
  checkMetadata(parameters);
  if (!['завершена','прервана'].includes(parameters.status) || !parameters.outcome || !parameters.seller_name) {
    throw new Error('Заполните фамилию продавца, статус и фактический итог игры.');
  }
  const legend = records(portrait, 2).map(([parameter, value]) => ({ parameter: parameter.trim(), value: value.trim() }));
  if (legend.some(row => !row.parameter || !row.value) || new Set(legend.map(row => row.parameter)).size !== legend.length
    || legendKeys.some(key => !legend.some(row => row.parameter === key))) throw new Error('На листе «Легенда» пропущены параметры покупателя.');
  const turns = records(dialogue, 2).map(([id, role, text], index) => {
    if (id.trim() !== String(index + 1) || !['seller','customer'].includes(role.trim()) || !text.trim()) {
      throw new Error('Проверьте последовательную нумерацию, роли seller и customer и текст каждой реплики.');
    }
    return { turn_id: index + 1, role: role.trim(), text };
  });
  if (!turns.some(turn => turn.role === 'customer') || (parameters.status === 'завершена' && !turns.some(turn => turn.role === 'seller'))
    || turns.reduce((length, turn) => length + turn.text.length, 0) > 245000) throw new Error('Проверьте полноту и длину диалога.');
  return { parameters, legend, turns };
}

export function points(text) {
  if (!text) return null;
  if (!/^-?\d+(?:[.,]\d+)?$/.test(text)) throw new Error('В столбцах баллов допустимы только числа или пустые ячейки.');
  const value = Number(text.replace(',', '.'));
  if (!Number.isFinite(value) || Math.abs(value) > 10000) throw new Error('Проверьте допустимый диапазон баллов.');
  return value;
}

export function analysisCell(key, raw) {
  const value = raw.trim();
  if (['score','max_score'].includes(key)) return points(value);
  if (key !== 'turn_ids') return value;
  if (!value) return [];
  const tokens = value.split(/[,;\s]+/);
  if (tokens.some(token => !/^[1-9]\d{0,4}$/.test(token))) throw new Error('Номера реплик в анализе укажите числами через запятую.');
  return [...new Set(tokens.map(Number))];
}

export async function readAnalysisWorkbook(file) {
  const sheets = await sheetsFrom(file, analysisSheets);
  const parameters = fields(sheets[0], analysisKeys, 'Параметры');
  checkMetadata(parameters);
  if (!['ready','requires_clarification'].includes(parameters.analysis_status)) throw new Error('Укажите допустимый статус analysis_status.');
  const totals = fields(sheets[1], overallKeys, 'Общий результат');
  const overall = Object.fromEntries(Object.entries(totals).map(([key, text]) => [key, analysisCell(key, text)]));
  const result = { parameters, overall };
  for (const [index, [, headers, key]] of analysisSheets.entries()) {
    if (index < 2) continue;
    result[key] = records(sheets[index], 2).map(row =>
      Object.fromEntries(headers.map((header, column) => [header, analysisCell(header, row[column])])));
  }
  if (JSON.stringify(result).length > 235000) throw new Error('Сократите текст анализа и повторите выгрузку Excel.');
  return result;
}

export async function workbookBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let raw = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    raw += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(raw);
}

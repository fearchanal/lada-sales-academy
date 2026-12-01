import { sheetsFrom, fields, records, points, analysisCell } from './excel.mjs?v=call-control';
import { callSchema, callKeys, diagnosticsValues, redactContact } from './call-protocol.mjs?v=call-control';

const invalid = message => { throw new Error(message); };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const iso = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i;

function callDate(value) {
  if (!iso.test(value)) invalid('Дата звонка должна быть указана в формате YYYY-MM-DD или ISO 8601.');
  const date = value.slice(0,10);
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date) invalid('Дата звонка недействительна.');
  if (value.length === 10) return date + 'T00:00:00+03:00';
  const dateTime = value.replace(' ','T');
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(dateTime) ? dateTime : dateTime + '+03:00';
}

export async function readCallAnalysis(file) {
  const sheets = await sheetsFrom(file, callSchema, 3001);
  const output = {};
  for (const [index,[sheet,headers,key]] of callSchema.entries()) {
    if (callKeys[key]) {
      const row = fields(sheets[index],callKeys[key],sheet);
      output[key] = Object.fromEntries(Object.entries(row).map(([name,value]) => [
        name, ['score','max_score'].includes(name) ? points(value) : name.endsWith('_id') || name === 'checklist_version'
          ? value : redactContact(value)
      ]));
    } else {
      const rows = records(sheets[index],2);
      output[key] = rows.map((row,rowIndex) => Object.fromEntries(headers.map((field,column)=>{
        const value = row[column];
        if (field==='turn_id') {
          if (value.trim()!==String(rowIndex+1)) invalid('Реплики должны быть пронумерованы последовательно, начиная с 1.');
          return [field,rowIndex+1];
        }
        if (['score','max_score','turn_ids'].includes(field)) return [field,analysisCell(field,value)];
        return [field,redactContact(field==='text' ? value : value.trim())];
      })));
    }
  }
  const p = output.parameters;
  if (p.schema_version!=='1.0' || !['ready','requires_clarification'].includes(p.analysis_status)) invalid('Проверьте версию формата и статус анализа.');
  p.call_id ||= crypto.randomUUID();
  if (!uuid.test(p.seller_id) || !p.seller_name) invalid('Сверьте продавца. Фамилия и seller_id должны быть указаны явно.');
  p.call_date = callDate(p.call_date);
  if (!p.call_type) invalid('На листе «Параметры» укажите направление звонка.');
  if (!output.turns.length || output.turns.some(t=>!['seller','customer','unknown'].includes(t.role)||!t.text.trim())) invalid('Проверьте роли и полный текст реплик.');
  for (const [key,allowed] of Object.entries(diagnosticsValues)) {
    const value = output.diagnostics[key].toLocaleLowerCase('ru').replaceAll('ё','е');
    const exact = allowed.find(item=>item.replaceAll('ё','е')===value);
    if (value && !exact) invalid(`На листе «Диагностика» недопустимое значение ${key}: ${output.diagnostics[key]}.`);
    output.diagnostics[key] = exact ?? '';
  }
  for(const key of ['checklist','regulations','agreements','errors']) {
    for(const row of output[key]) {
      if(row.turn_ids.some(id=>id>output.turns.length)) invalid('В анализе указан номер отсутствующей реплики.');
      if(row.quote && !row.turn_ids.some(id=>output.turns[id-1].text.includes(row.quote))) invalid('Цитата не совпадает с дословной репликой.');
    }
  }
  if(JSON.stringify(output).length>500000) invalid('Файл анализа слишком большой. Проверьте, что он содержит только один звонок.');
  return output;
}

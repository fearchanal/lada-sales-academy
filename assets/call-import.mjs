import { sheetsFrom, fields, records, points, analysisCell } from './excel.mjs?v=call-article';
import { callSchema, callKeys, diagnosticsValues, normalizePhone, redactContact, reportVersion, reportChunkLimit, reportLimit } from './call-protocol.mjs?v=call-article';

const invalid = message => { throw new Error(message); };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const iso = /^\d{4}-\d{2}-\d{2}(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i;

function callDate(value) {
  if (!value) return '';
  if (!iso.test(value)) invalid('Дата звонка должна быть указана в формате YYYY-MM-DD или ISO 8601.');
  const date = value.slice(0,10);
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date) invalid('Дата звонка недействительна.');
  if (value.length === 10) return date;
  const dateTime = value.replace(' ','T');
  const withZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(dateTime) ? dateTime : dateTime + '+03:00';
  if (!Number.isFinite(Date.parse(withZone))) invalid('Время звонка недействительно.');
  return withZone;
}

export async function readCallAnalysis(file) {
  const sheets = await sheetsFrom(file, callSchema, 3001, ['Полный анализ']);
  const parameters = fields(sheets[0],callKeys.parameters,'Параметры',['call_date','customer_phone']);
  const phone = normalizePhone(parameters.customer_phone);
  if (!phone) invalid('В «Параметрах» укажите российский номер клиента в строке customer_phone.');
  const redact = text => redactContact(text,phone);
  const output = {};
  for (const [index,[sheet,headers,key]] of callSchema.entries()) {
    if (key==='full_analysis') {
      if (!sheets[index]) continue;
      const rows=[...sheets[index]].filter(([n,row])=>n>=2&&row[0]!=='').sort(([a],[b])=>a-b);
      if (!rows.length||rows.some(([n,[part]],i)=>n!==i+2 || !part.length || part.length>reportChunkLimit))
        invalid('Запишите полный Markdown на листе «Полный анализ» подряд по ячейкам A2, A3 и далее (до 30 000 символов на ячейку).');
      const report=rows.map(([,row])=>row[0]).join('');
      if (!report.trim()||report.length>reportLimit) invalid('Полный анализ пуст или превышает допустимый объём. Текст не был обрезан.');
      if (redact(report)!==report) invalid('В полном анализе обнаружены телефон или email. Обезличьте статью в ChatGPT и повторите выгрузку.');
      output.full_analysis=report;
    } else if (callKeys[key]) {
      const row = key==='parameters' ? parameters : fields(sheets[index],callKeys[key],sheet);
      output[key] = Object.fromEntries(Object.entries(row).map(([name,value]) => [
        name, ['score','max_score'].includes(name) ? points(value) : name==='customer_phone' ? phone :
          (name.endsWith('_id') && name!=='customer_id') || name==='checklist_version' ? value : redact(value)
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
        return [field,redact(field==='text' ? value : value.trim())];
      })));
    }
  }
  const p = output.parameters;
  if (!['1.0','1.1',reportVersion].includes(p.schema_version) || !['ready','requires_clarification'].includes(p.analysis_status)) invalid('Проверьте версию формата и статус анализа.');
  if (p.schema_version===reportVersion && !output.full_analysis) invalid('Для формата 1.2 нужен лист «Полный анализ» с Markdown-отчётом.');
  p.call_id ||= crypto.randomUUID();
  if (redact(p.call_id)!==p.call_id) invalid('Укажите call_id без номера телефона или email.');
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
  const {full_analysis,...structured}=output;
  if(JSON.stringify(structured).length>500000) invalid('Файл анализа слишком большой. Проверьте, что он содержит только один звонок.');
  return output;
}

import { warmth } from './call-protocol.mjs?v=call-phone';

const format = new Intl.DateTimeFormat('sv-SE', { timeZone:'Europe/Moscow' });
export const moscowDay = (date = new Date()) => format.format(date);
export const actionStatus = (row, today = moscowDay()) =>
  ['assigned','working'].includes(row.status) && row.due_date && row.due_date < today ? 'overdue' : row.status;

function proportion(items, select, success) {
  const values = items.map(select).filter(value=>value!==null);
  return { numerator:values.filter(success).length, denominator:values.length };
}
const ratio = (items, select, yes) => proportion(items,select,value=>value===yes);
const truth = value => String(value??'').trim().toLocaleLowerCase('ru').replaceAll('ё','е');
const misses = new Set(['не выяснено','не выяснен','не выявлено','не уточнено','не спросил']);
const unknown = new Set(['','нет данных','не определен','не проверено','недостаточно данных','не применимо','неприменимо','неизвестно']);
function identified(value) {
  const text = truth(value);
  if (unknown.has(text)) return null;
  return !misses.has(text);
}
const dx = (call,key) => call.payload.diagnostics[key] || null;
const knownWarmth = (call,key) => {
  const i = warmth.indexOf(dx(call,key));
  return i>=0 && i<3 ? i : null;
};
function distribution(values) {
  const counts = new Map();
  for(const value of values) if (value) counts.set(value,(counts.get(value)??0)+1);
  return { counts, denominator:values.filter(Boolean).length };
}
export function callStatistics(calls, actions, today = moscowDay()) {
  const checked = calls.filter(row=>row.status==='published');
  const ratings = new Map();
  for (const call of checked) {
    if (call.score==null || call.max_score==null) continue;
    const label = `${call.checklist_id} · ${call.checklist_version} · до ${call.max_score}`;
    const group = ratings.get(label) ?? { observations:[], undated:0, sum:0 };
    if (call.call_day) group.observations.push({ date:call.call_day, time:call.call_at, score:Number(call.score) });
    else group.undated++;
    group.sum += Number(call.score);
    ratings.set(label,group);
  }
  for(const value of ratings.values()) value.observations.sort((a,b)=>a.date.localeCompare(b.date) ||
    (a.time??'').localeCompare(b.time??''));
  const outcomes = checked.map(row=>{
    const a=knownWarmth(row,'customer_warmth_start'), b=knownWarmth(row,'customer_warmth_end');
    return a===null||b===null ? null : b>a?'Выше':b<a?'Ниже':'Без изменений';
  });
  const opportunities = call=>{
    const result=dx(call,'invitation_quality');
    return result==='приглашение в данной ситуации нецелесообразно' ? null : result;
  };
  const relevantActions=actions.filter(a=>a.assigned_at && a.status!=='cancelled' && a.status!=='proposed');
  return {
    count:checked.length, ratings,
    undated:checked.filter(row=>!row.call_day).length,
    customers:new Set(checked.map(row=>row.customer_phone).filter(Boolean)).size,
    warmthStart:distribution(checked.map(row=>dx(row,'customer_warmth_start'))),
    warmthEnd:distribution(checked.map(row=>dx(row,'customer_warmth_end'))),
    warmthChange:distribution(outcomes),
    interest:distribution(checked.map(row=>dx(row,'seller_interest'))),
    control:distribution(checked.map(row=>dx(row,'dialogue_control'))),
    needs:ratio(checked,row=>identified(row.payload.overall.customer_needs),true),
    trade:ratio(checked,row=>identified(row.payload.overall.trade_in),true),
    payment:ratio(checked,row=>identified(row.payload.overall.payment_method),true),
    personalized:ratio(checked,opportunities,'персонализированное приглашение'),
    appointment:ratio(checked,row=>dx(row,'invitation_quality')==='приглашение в данной ситуации нецелесообразно'
      ? null : dx(row,'appointment_status'),'визит согласован'),
    nextContact:ratio(checked,row=>dx(row,'next_contact_status')==='не определён' ? null : dx(row,'next_contact_status'),'следующий контакт согласован'),
    visits:ratio(checked,row=>row.actual_visit??null,true),
    sales:ratio(checked,row=>row.actual_sale??null,true),
    done:ratio(relevantActions,row=>actionStatus(row,today),'done'),
    overdue:ratio(relevantActions,row=>actionStatus(row,today),'overdue')
  };
}

export function errorMatrix(calls) {
  const skills = new Map();
  for (const call of calls.filter(row=>row.status==='published')) {
    for (const mistake of call.payload.errors) {
      const key = truth(mistake.skill);
      if (!key || !mistake.mistake) continue;
      const item = skills.get(key) ?? { label:mistake.skill, calls:new Map(), sellers:new Map() };
      item.calls.set(call.id,{call,mistake});
      const seller = item.sellers.get(call.seller_id) ?? new Map();
      seller.set(call.id,{call,mistake});
      item.sellers.set(call.seller_id,seller);
      skills.set(key,item);
    }
  }
  return [...skills.values()].sort((a,b)=>b.calls.size-a.calls.size||a.label.localeCompare(b.label,'ru'));
}

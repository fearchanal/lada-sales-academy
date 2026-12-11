import { readCallAnalysis } from './call-import.mjs?v=call-article';
import { actionLabels, buildCallPrompt, normalizePhone, redactContact, warmth } from './call-protocol.mjs?v=call-article';
import { actionStatus, callStatistics, errorMatrix } from './call-metrics.mjs?v=call-phone';

import { renderCallMarkdown } from './call-markdown.mjs?v=call-article';

const $ = id=>document.getElementById(id);
const formValues = form=>Object.fromEntries(new FormData(form));
const field=(form,name)=>form.elements.namedItem(name);
const matches=(list, value)=>list.some(item=>item===value);
const bare = value=>value==null||value==='' ? 'Нет данных' : String(value);
const plain = value=>String(value??'').trim();
const rubricStates={draft:'Черновик',active:'Утверждён',archived:'Архив'};
const kindTitle={client:'По клиенту',coaching:'По обучению',manager:'Задание РОПу'};
const models = key => ['Granta','Vesta','Iskra','Largus','Niva Legend','Niva Travel','Aura'].find(m=>key.toLowerCase()===m.toLowerCase()) ?? 'Случайная';
const calendarDate=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeZone:'UTC'});
const dayLabel=day=>day ? calendarDate.format(new Date(day)) : 'Неизвестна';
const customerKey=row=>row.customer_phone || (row.customer_id ? 'crm:'+row.customer_id : null);

const callFields = [
  'id','seller_id','customer_id','customer_phone','call_at','call_day','created_at','call_type','car_model','status','score','max_score','checklist_id',
  'checklist_version','actual_visit','actual_sale','outcome_source','outcome_evidence','confirmed_at',
  'overall:payload->overall','diagnostics:payload->diagnostics','errors:payload->errors','agreements:payload->agreements','visit:payload->visit'
].join(',');
const concern = {
  customer_needs:'Потребности',purchase_motive:'Мотив покупки',budget:'Бюджет',purchase_period:'Срок покупки',
  current_car:'Текущий автомобиль',trade_in:'Trade-in',payment_method:'Способ оплаты',
  competitors:'Конкуренты',objections:'Возражения',barriers:'Препятствие'
};

const learning = [
  [/трейд|trade|оценк/u,'Trade-in','Трейд-ин'],
  [/плат[её]ж|кредит|оплат/u,'Кредитование','Кредит'],
  [/потреб|выяв/u,'Выявление потребностей','Выявление потребностей'],
  [/презент/u,'Презентация автомобиля','Презентация'],
  [/возраж|дорого|сомнен/u,'Работа с возражениями','Возражения'],
  [/конкурент/u,'Сравнение с конкурентами','Конкуренты'],
  [/торг|скидк/u,'Переговоры и торг','Переговоры и торг'],
  [/закрыт|договор[её]н|следующ/u,'Закрытие сделки','Закрытие сделки'],
  [/контакт|привет/u,'Установление контакта','Контакт']
];

export function createCalls({ db, admin, sellers, sellerName, pageRows, element, action, run, read, notice,
  addTurnLinks, dateTime, numeric, replaceOptions, show, openTask, openKnowledge }) {
  let tab='list';
  let calls=[];
  let actions=[];
  let rubrics=[];
  let importRows=[];
  let selectedAction;
  let outcomeCall;
  let epoch=0;
  let loadCounter=0;
  const rpc=(name,args)=>db.rpc('academy_call_'+name,args).then(read);
  const published=()=>calls.filter(row=>row.status==='published');
  const currentSeller=()=>sellers()[0];
  const callById=id=>calls.find(row=>row.id===id);
  const all=()=>[...calls];
  const byVersion=(row)=>row.checklist_id+'|'+row.version;

  function localAction(label, handler, target = 'calls-detail-error', style = 'quiet') {
    const button=element('button',label,style);
    button.type='button';
    button.addEventListener('click',event=>run(event,handler,button,$(target)));
    return button;
  }
  function brief(label,value) {
    const row=element('p',undefined,'preserve');
    row.append(element('strong',label+' — '),bare(value));
    return row;
  }
  function group(parent,label,child,open=false) {
    const details=element('details');
    details.open=open;
    details.append(element('summary',label),child);
    parent.append(details);
  }
  function grid(map) {
    const output=element('dl',undefined,'review-grid');
    for(const [key,value] of Object.entries(map)) {
      const row=element('div');
      row.append(element('dt',key),element('dd',bare(value),'preserve'));
      output.append(row);
    }
    return output;
  }
  const scoreText=row=>row.score==null?'Без баллов':`${numeric.format(row.score)} / ${numeric.format(row.max_score)}`;
  const formatDate=value=>value?dateTime.format(new Date(value)):'Нет данных';
  const callDate=row=>row.call_at ? formatDate(row.call_at) : dayLabel(row.call_day);
  const callDateLabel=row=>row.call_day ? callDate(row) : 'Дата звонка неизвестна';
  const dateLabel=value=>value?String(value).split('-').reverse().join('.'):'Срок не указан';

  async function load() {
    const version=++loadCounter;
    const [results,assigned,lists]=await Promise.all([
      pageRows('academy_calls',callFields,['call_day','call_at','created_at','id']),
      pageRows('academy_call_actions','*',['updated_at','id']),
      admin() ? pageRows('academy_call_checklists','*',['created_at','checklist_id','version']) : []
    ]);
    if(version!==loadCounter) return;
    calls=results.map(row=>{
      const { overall,diagnostics,errors,agreements,visit,...record }=row;
      return {...record,payload:{overall,diagnostics,errors,agreements,visit}};
    });
    actions=assigned;
    rubrics=lists;
    updateFilters();
    render();
  }

  function reset() {
    ++epoch;
    ++loadCounter;
    tab='list';
    calls=[];actions=[];rubrics=[];importRows=[];selectedAction=outcomeCall=null;
    for(const id of ['calls-filters','calls-import-form','calls-action-form','calls-rubric-form','calls-outcome-form']) $(id).reset();
    for(const id of ['calls-content','calls-detail-content','calls-extra-content','calls-import-results','calls-rubric-list','calls-rubric-criteria']) $(id).replaceChildren();
    $('calls-prompt-text').value='';
    for(const id of ['calls-import-error','calls-action-error','calls-detail-error','calls-outcome-error','calls-rubric-error']) notice('','ok',$(id));
  }

  function updateFilters() {
    const form=$('calls-filters');
    const distinct=name=>[...new Set(calls.map(row=>row[name]).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ru'));
    replaceOptions(field(form,'seller_id'),[['','Все'],...sellers().map(p=>[p.id,p.full_name])]);
    for(const key of ['call_type','car_model']) replaceOptions(field(form,key),[['','Все'],...distinct(key).map(value=>[value,value])]);
    replaceOptions(field(form,'warmth'),[['','Все'],...warmth.map(value=>[value,value])]);
    replaceOptions(field(form,'action_status'),[['','Все'],...Object.entries(actionLabels)
      .filter(([status])=>admin()||status!=='proposed')]);
  }

  function filtered() {
    const search=formValues($('calls-filters'));
    const phone=normalizePhone(search.phone)?.slice(1) ?? search.phone.replace(/\D/g,'');
    const rows=all().filter(row=>{
      const diag=row.payload.diagnostics;
      const agreement=row.payload.agreements.some(a=>a.status.toLocaleLowerCase('ru')==='согласовано');
      const action=actions.some(item=>item.call_id===row.id && actionStatus(item)===search.action_status);
      return (!search.phone.trim()||(phone && row.customer_phone?.includes(phone)))
        && (!search.seller_id||row.seller_id===search.seller_id)
        && (!search.date_known || Boolean(row.call_day)===(search.date_known==='yes'))
        && (!search.from||(row.call_day && row.call_day>=search.from))
        && (!search.until||(row.call_day && row.call_day<=search.until))
        && (!search.call_type||search.call_type===row.call_type)
        && (!search.car_model||search.car_model===row.car_model) && (!search.warmth||search.warmth===diag.customer_warmth_end)
        && (!search.score || (row.score!=null)===(search.score==='scored'))
        && (!search.min || (row.score!=null && Number(row.score)>=Number(search.min)))
        && (!search.max || (row.score!=null && Number(row.score)<=Number(search.max)))
        && (!search.agreement || (search.agreement==='any'&&agreement) || (search.agreement==='none'&&!agreement)
          || (search.agreement==='visit'&&diag.appointment_status==='визит согласован')
          || (search.agreement==='contact'&&diag.next_contact_status==='следующий контакт согласован'))
        && (!search.action_status||action);
    });
    const set=new Set(rows.map(row=>row.id));
    return { rows, actions:actions.filter(item=>set.has(item.call_id) && (!search.action_status||actionStatus(item)===search.action_status)) };
  }

  function render() {
    $('calls-manager').hidden=!admin();
    $('calls-filter-owner').hidden=!admin();
    document.querySelectorAll('[data-call-tab]').forEach(button=>{
      if(button.dataset.callTab==='department') button.hidden=!admin();
      if(button.dataset.callTab==='people') button.textContent=admin()?'Статистика продавцов':'Моя статистика';
      button.setAttribute('aria-pressed',String(tab===button.dataset.callTab));
    });
    const target=$('calls-content');
    target.replaceChildren();
    const selected=filtered();
    if(tab==='list') renderList(target,selected.rows);
    else if(tab==='customers') renderCustomers(target,selected.rows);
    else if(tab==='actions') renderActions(target,selected.actions.filter(row=>row.status!=='proposed'));
    else if(tab==='attention') renderAttention(target,selected.actions);
    else if(tab==='matrix') renderMatrix(target,selected.rows);
    else {
      target.append(element('h2',tab==='department'?'Статистика отдела':admin()?'Статистика продавцов':'Моя статистика'));
      if (tab==='department') target.append(statisticsBlock(selected.rows,selected.actions));
      else {
        const people=admin()?sellers():[currentSeller()].filter(Boolean);
        for (const person of people) {
          if (field($('calls-filters'),'seller_id').value && field($('calls-filters'),'seller_id').value!==person.id) continue;
          const rows=selected.rows.filter(row=>row.seller_id===person.id);
          group(target,person.full_name,statisticsBlock(rows,selected.actions.filter(item=>item.seller_id===person.id)),!admin()||rows.length>0);
        }
      }
    }
  }

  function renderList(target, rows) {
    target.append(element('h2','Все звонки'));
    if(!rows.length) target.append(element('p','Звонков по выбранным фильтрам нет.','empty'));
    rows.forEach(row=>target.append(callCard(row)));
  }

  function callCard(row, showPhone=true, currentId=null) {
    const card=element('article',undefined,'item');
    const title=[sellerName(row.seller_id),row.car_model,row.call_type].filter(Boolean).join(' · ');
    const meta=[callDateLabel(row),row.status==='draft'?'Черновик':scoreText(row),
      row.payload.diagnostics.customer_warmth_end,showPhone?row.customer_phone:null].filter(Boolean);
    card.append(element('h3',title),element('p',meta.join(' · '),'muted'));
    if(!row.call_day) card.append(brief('Анализ загружен',formatDate(row.created_at)));
    if(row.payload.overall.summary) card.append(element('p',row.payload.overall.summary,'preserve'));
    if(row.id===currentId) card.append(element('p','Текущий звонок','muted'));
    else card.append(action(row.status==='draft'?'Открыть черновик':'Открыть звонок',()=>openCall(row.id)));
    return card;
  }

  function clientHistory(rows,currentId=null) {
    const list=element('div',undefined,'stack');
    for(const [withDate,heading] of [[true,'Звонки с известной датой'],[false,'Звонки без даты']]) {
      const entries=rows.filter(row=>Boolean(row.call_day)===withDate);
      if(entries.length) list.append(element('h3',heading),...entries.map(row=>callCard(row,false,currentId)));
    }
    return list;
  }

  function renderCustomers(target,rows) {
    target.append(element('h2','История клиентов'));
    const clients=new Map();
    for(const row of rows) {
      const key=customerKey(row);
      if(!key) continue;
      if(!clients.has(key)) clients.set(key,[]);
      clients.get(key).push(row);
    }
    if(!clients.size) target.append(element('p','По выбранным фильтрам нет звонков с телефоном или CRM ID.','empty'));
    for(const entries of clients.values()) {
      const first=entries[0];
      group(target,`${first.customer_phone??first.customer_id} · звонков: ${entries.length}`,clientHistory(entries),clients.size===1);
    }
  }

  function totals(pair) {
    return pair.denominator?`${numeric.format(100*pair.numerator/pair.denominator)}% · ${pair.numerator} из ${pair.denominator}`:'Нет данных';
  }
  function countDistribution(dist) {
    return dist.denominator?[...dist.counts].map(([label,count])=>
      `${label}: ${numeric.format(100*count/dist.denominator)}% · ${count} из ${dist.denominator}`).join('\n'):'Нет данных';
  }

  function statisticsBlock(rows, assigned) {
    const totalsFor=callStatistics(rows,assigned);
    const panel=element('div',undefined,'stack');
    panel.append(grid({
      'Проверено звонков':totalsFor.count,
      'Клиентов с телефоном':totalsFor.customers,
      'Звонков без даты':totalsFor.undated,
      'Теплота в начале':countDistribution(totalsFor.warmthStart),
      'Теплота в конце':countDistribution(totalsFor.warmthEnd),
      'Изменение теплоты':countDistribution(totalsFor.warmthChange),
      'Заинтересованность продавца':countDistribution(totalsFor.interest),
      'Инициатива в диалоге':countDistribution(totalsFor.control),
      'Выявлены потребности':totals(totalsFor.needs),'Выяснен Trade-in':totals(totalsFor.trade),'Выяснен способ оплаты':totals(totalsFor.payment),
      'Персонализированные приглашения':totals(totalsFor.personalized),
      'Согласованы визиты':totals(totalsFor.appointment),'Согласованы следующие контакты':totals(totalsFor.nextContact),
      'Подтверждённый фактический доезд':totals(totalsFor.visits),'Подтверждённые продажи':totals(totalsFor.sales),
      'Выполнены назначенные действия':totals(totalsFor.done),'Просрочены назначенные действия':totals(totalsFor.overdue)
    }));
    const periods=element('div',undefined,'stack');
    if(!totalsFor.ratings.size) periods.append(element('p','Нет данных','empty'));
    for(const [label,grouped] of totalsFor.ratings) {
      const points=grouped.observations;
      const card=element('article',undefined,'item');
      const count=points.length+grouped.undated;
      card.append(element('h3',label),brief('Средний балл',`${numeric.format(grouped.sum/count)} · наблюдений ${count}`),
        brief('Последние оценки по дате звонка',points.slice(-10).map(p=>`${callDate({call_at:p.time,call_day:p.date})} — ${numeric.format(p.score)}`).join('\n')));
      if(grouped.undated) card.append(brief('Оценок без даты звонка',grouped.undated));
      periods.append(card);
    }
    group(panel,'Средняя оценка и динамика по версиям',periods,true);
    const repeated=errorMatrix(rows).filter(row=>row.calls.size>=2);
    const body=element('div',undefined,'stack');
    if(!repeated.length) body.append(element('p','Нет данных','empty'));
    repeated.forEach(item=>body.append(brief(item.label,`${item.calls.size} из ${totalsFor.count} проверенных звонков`)));
    group(panel,'Частые ошибки',body);
    return panel;
  }

  function renderActions(target, rows) {
    target.append(element('h2','Назначенные действия'));
    if(!rows.length) target.append(element('p','Назначенных действий по выбранным фильтрам нет.','empty'));
    rows.forEach(row=>target.append(actionCard(row)));
  }
  function actionCard(row) {
    const card=element('article',undefined,'item');
    const call=callById(row.call_id);
    card.append(element('h3',row.action),element('p', [kindTitle[row.kind],sellerName(row.seller_id),actionLabels[actionStatus(row)],row.priority,dateLabel(row.due_date)]
      .filter(Boolean).join(' · '),'muted'));
    if(row.reason) card.append(brief('Причина',row.reason));
    if(row.example_phrase) card.append(brief('Пример фразы',row.example_phrase));
    if(row.expected_result) card.append(brief('Ожидаемый результат',row.expected_result));
    if(row.result_comment) card.append(brief('Фактический результат',row.result_comment));
    const controls=element('div',undefined,'actions');
    if(call) controls.append(action('Открыть звонок',()=>openCall(call.id)));
    if(admin()) controls.append(action(row.status==='proposed'?'Проверить предложение':'Редактировать действие',()=>openAction(row)));
    if(['assigned','working'].includes(row.status)) {
      if(row.status==='assigned') controls.append(action('В работу',()=>updateAction(row,'start',{updated_at:row.updated_at})));
      controls.append(action('Отметить выполненным',()=>openAction(row,null,'finish')));
    }
    card.append(controls);
    return card;
  }
  function renderAttention(target, rows) {
    target.append(element('h2','Клиенты, требующие внимания'));
    const grouped=new Map();
    for(const row of rows.filter(item=>item.kind==='client'&&['proposed','assigned','working','overdue'].includes(actionStatus(item)))) {
      const call=callById(row.call_id);
      if(!call) continue;
      const key=customerKey(call)??'call:'+call.id;
      const item=grouped.get(key)??{call,actions:[]};
      item.actions.push(row);
      if(calls.indexOf(call)<calls.indexOf(item.call)) item.call=call;
      grouped.set(key,item);
    }
    if(!grouped.size) target.append(element('p','Открытых действий по клиентам пока нет.','empty'));
    for(const {call,actions:items} of grouped.values()) {
      const card=element('div',undefined,'stack');
      card.append(grid({'Продавцы':[...new Set(items.map(item=>sellerName(item.seller_id)))].join(', '),
        'Телефон клиента':call.customer_phone,'Клиент или CRM':call.customer_id,'Модель':call.car_model,
        'Теплота':call.payload.diagnostics.customer_warmth_end,'Препятствие':call.payload.overall.barriers,
        'Последние договорённости':call.payload.agreements.filter(a=>a.status.toLowerCase()==='согласовано').map(a=>a.agreement).join('\n'),
        'Причина визита':call.payload.visit.map(row=>row.visit_reason).filter(Boolean).join('\n')}));
      items.forEach(item=>card.append(actionCard(item)));
      group(target,customerKey(call)?`Клиент ${call.customer_phone??call.customer_id}`:`Звонок ${call.id}`,card,true);
    }
  }

  function renderMatrix(target, rows) {
    target.append(element('h2','Матрица ошибок'));
    const personsField=field($('calls-filters'),'seller_id');
    const people=sellers().filter(p=>!personsField.value||p.id===personsField.value);
    const verified=rows.filter(row=>row.status==='published');
    const matrix=errorMatrix(verified);
    if(!matrix.length) {
      target.append(element('p','Нет данных','empty'));
      return;
    }
    const wrapper=element('div',undefined,'table-wrap');
    const table=element('table');
    const header=table.createTHead().insertRow();
    header.append(...['Навык',...people.map(p=>p.full_name),'Всего звонков с ошибкой'].map(label=>element('th',label)));
    const tbody=table.createTBody();
    for(const error of matrix) {
      const row=tbody.insertRow();
      row.append(element('th',error.label));
      for(const person of people) {
        const count=error.sellers.get(person.id)?.size??0;
        const denominator=verified.filter(call=>call.seller_id===person.id).length;
        const cell=element('td',denominator?`${count} из ${denominator}`:'Нет данных');
        if(admin()&&count>=2) {
          const examples=[...error.sellers.get(person.id).values()];
          cell.append(action('Подобрать обучение',()=>showLearning(target,person,error.label,examples)));
        }
        row.append(cell);
      }
      row.append(element('td',`${error.calls.size} из ${verified.length}`));
    }
    wrapper.append(table);
    target.append(wrapper);
  }

  function showLearning(target, person, skill, examples) {
    target.querySelector('#calls-learning')?.remove();
    const card=element('article',undefined,'item stack');
    card.id='calls-learning';
    const match=learning.find(([pattern])=>pattern.test(skill.toLocaleLowerCase('ru')))??[null,'Телефонные переговоры','Телефонный звонок'];
    const { call,mistake }=examples[0];
    const correction=mistake.correct_action||mistake.mistake;
    card.append(element('h3',`${person.full_name} · ${skill}`),brief('Повторяется',`${examples.length} звонка`),
      brief('Что отработать',correction));
    const controls=element('div',undefined,'actions');
    controls.append(
      action('Открыть подходящие материалы',()=>openKnowledge(match[1])),
      action('Назначить ролевую игру',()=>openTask({game:{sellerId:person.id,params:{
        direction:match[2],car_model:models(call.car_model??''),difficulty:'Средняя',customer_type:'Случайный',reply_limit:25,game_format:'Текст'
      }}})),
      action('Подготовить задание продавцу',()=>openTask({sellerId:person.id,suggestion:{
        skill,task:correction,success_criteria:'Проверить, применено ли действие в двух последующих звонках.'
      }})),
      action('Подготовить повторную проверку',()=>openAction(null,{
        call_id:call.id,kind:'manager',action:`Повторно проверить реальные звонки — ${skill}`,
        reason:`Ошибка отмечена в ${examples.length} проверенных звонках ${person.full_name}.`,priority:'Средний',
        expected_result:'Выбрать два звонка после обучения и проверить, повторяется ли ошибка.'
      }))
    );
    card.append(controls);
    target.append(card);
    card.scrollIntoView({block:'nearest'});
  }

  function renderRows(rows,fields) {
    const out=element('div',undefined,'stack');
    if(!rows.length) out.append(element('p','Нет данных','empty'));
    for(const row of rows) {
      const card=element('article',undefined,'item');
      for(const [key,title] of Object.entries(fields)) if(row[key]!=null&&row[key]!=='') card.append(brief(title,row[key]));
      if(row.turn_ids?.length) {
        const links=element('p');
        addTurnLinks(links,row.turn_ids.map(id=>`[#${id}]`).join(' '));
        card.append(links);
      }
      out.append(card);
    }
    return out;
  }

  function renderTurns(payload) {
    const turns=element('div',undefined,'turn-list');
    for(const turn of payload.turns) {
      const row=element('article',undefined,'turn');
      row.dataset.turn=turn.turn_id;
      row.tabIndex=-1;
      const role={seller:'Продавец',customer:'Клиент',unknown:'Роль не определена'}[turn.role];
      row.append(element('strong',[`№${turn.turn_id}`,role,turn.timecode].filter(Boolean).join(' · ')),element('p',turn.text,'preserve'));
      turns.append(row);
    }
    return turns;
  }

  function renderOperations(view,record,isPreview=false) {
    const {payload}=record;
    const next=renderRows(payload.next_call,{skill:'Навык',correction:'Что исправить',example_phrase:'Следующая фраза',success_criteria:'Критерий выполнения'});
    if(admin()&&!isPreview&&record.status==='published') {
      [...next.querySelectorAll('article')].forEach((item,index)=>{
        const lesson=payload.next_call[index];
        item.append(action('Подготовить задание продавцу',()=>{
          if($('calls-extra').open) $('calls-extra').close();
          if($('calls-detail').open) $('calls-detail').close();
          openTask({sellerId:record.seller_id,suggestion:{skill:lesson.skill,task:lesson.correction,success_criteria:lesson.success_criteria}});
        }));
      });
    }
    group(view,'Следующий звонок и упражнения продавца',next);
    if(admin()) {
      const tasks=renderRows(payload.manager_tasks,{task:'Задание РОПу',reason:'Причина',priority:'Приоритет',success_criteria:'Критерий выполнения'});
      if(!isPreview&&record.status==='published') [...tasks.querySelectorAll('article')].forEach((item,index)=>{
        const suggestion=payload.manager_tasks[index];
        item.append(action('Подготовить назначение',()=>openAction(null,{call_id:record.id,kind:'manager',action:suggestion.task,
          reason:suggestion.reason,priority:suggestion.priority,expected_result:suggestion.success_criteria})));
      });
      group(view,'Рекомендации и задания РОПу',tasks);
    }
    group(view,'Использованные источники',renderRows(payload.sources,{
      source_type:'Тип',source_name:'Источник',section:'Раздел',applied_recommendation:'Что применено'}));
    if(!isPreview&&record.status==='published') {
      const known=value=>value==null?'Нет данных':value?'Подтверждено':'Не состоялось';
      const outcomes=element('div',undefined,'stack');
      outcomes.append(grid({'Реальный визит':known(record.actual_visit),'Продажа':known(record.actual_sale),
        'Источник':record.outcome_source,'Подтверждение':record.outcome_evidence}));
      if(admin()) outcomes.append(action('Указать фактический итог',()=>openOutcome(record)));
      group(view,'Фактический доезд и продажа',outcomes);
      const assigned=element('div',undefined,'stack');
      const related=actions.filter(item=>item.call_id===record.id);
      if(!related.length) assigned.append(element('p','Действий пока нет.','empty'));
      related.forEach(item=>assigned.append(actionCard(item)));
      if(admin()) assigned.append(action('Добавить действие по клиенту',()=>openAction(null,{call_id:record.id,kind:'client'})));
      group(view,'Действия по клиенту и обучению',assigned,true);
    }
  }

  function openExtra(record, kind, isPreview) {
    const {payload}=record;
    const dialog=$('calls-extra');
    const target=$('calls-extra-content');
    target.replaceChildren();
    const view=element('div',undefined,'call-blocks');
    const titles={turns:'Полная расшифровка',checklist:'Чек-лист и регламенты',operations:'Действия и история клиента'};
    $('calls-extra-title').textContent=titles[kind];
    if(kind==='turns') {
      group(view,`Диалог · ${payload.turns.length} реплик`,renderTurns(payload),true);
    } else if(kind==='checklist') {
      group(view,'Внутренний чек-лист',renderRows(payload.checklist,{criterion:'Критерий',status:'Статус',score:'Баллы',max_score:'Максимум',quote:'Цитата',justification:'Обоснование'}),true);
      group(view,'Соблюдение регламентов',renderRows(payload.regulations,{rule:'Правило',source:'Источник',status:'Статус',quote:'Цитата',justification:'Обоснование'}),true);
      group(view,`Диалог · ${payload.turns.length} реплик`,renderTurns(payload));
    } else {
      view.append(grid({'Телефон клиента':record.customer_phone,'Клиент или CRM':payload.parameters.customer_id,
        'Дата звонка':callDate(record),'Анализ загружен':record.created_at?formatDate(record.created_at):'Ожидает сохранения',
        'Официальный балл':scoreText(record)}));
      const key=customerKey(record);
      if(!isPreview&&key) {
        const history=calls.filter(row=>customerKey(row)===key);
        group(view,`История клиента · звонков: ${history.length}`,clientHistory(history,record.id));
      }
      group(view,'Фактические договорённости',renderRows(payload.agreements,{
        agreement:'Договорённость',responsible:'Ответственный',agreed_date:'Дата',agreed_time:'Время',status:'Статус',quote:'Цитата'}));
      group(view,'Расшифровка для проверки цитат',renderTurns(payload));
      renderOperations(view,record,isPreview);
    }
    target.append(view);
    if(!dialog.open) dialog.showModal();
  }

  function renderCall(target,record,isPreview=false) {
    const report=record.report_markdown??record.payload.full_analysis;
    if(!report) {
      renderLegacyCall(target,record,isPreview);
      return;
    }
    const layout=element('div',undefined,'call-report-layout');
    const tools=element('div',undefined,'actions call-report-tools');
    tools.append(action('Полная расшифровка',()=>openExtra(record,'turns',isPreview)),
      action('Подробный чек-лист',()=>openExtra(record,'checklist',isPreview)),
      action('Действия и история',()=>openExtra(record,'operations',isPreview)));
    // The contact remains available to authorized readers and outside the imported article.
    if(record.customer_phone) tools.append(element('span',record.customer_phone,'muted call-report-phone'));
    layout.append(tools,renderCallMarkdown(report));
    target.append(layout);
  }

  function renderLegacyCall(target, record, isPreview=false) {
    const {payload}=record;
    const {parameters:p,overall:o,diagnostics:d}=payload;
    const view=element('div',undefined,'call-blocks');
    view.append(grid({'Продавец':record.seller_name??sellerName(record.seller_id??p.seller_id),
      'Номер звонка':p.call_id,'Телефон клиента':record.customer_phone,'Клиент или CRM':p.customer_id,'Дата звонка':callDate(record),
      'Анализ загружен':record.created_at ? formatDate(record.created_at) : 'Ожидает сохранения',
      'Направление':p.call_type,'Модель':p.car_model,'Оценка':scoreText(record),
      'Чек-лист':p.checklist_id?[p.checklist_id,p.checklist_version].join(' · '):'Качественный разбор'}));
    if(p.analysis_status==='requires_clarification') view.append(element('p','Для подтверждения нужно уточнить исходные данные.','info'));
    const key=customerKey(record);
    if(!isPreview&&key) {
      const history=calls.filter(row=>customerKey(row)===key);
      group(view,`История клиента · звонков: ${history.length}`,clientHistory(history,record.id));
    }
    group(view,'Краткое резюме',element('p',bare(o.summary),'preserve'),true);
    group(view,`Диалог · ${payload.turns.length} реплик`,renderTurns(payload));
    group(view,'Потребности и ситуация клиента',grid(Object.fromEntries(Object.entries(concern).map(([key,title])=>[title,o[key]]))));
    group(view,'Внутренний чек-лист',renderRows(payload.checklist,{criterion:'Критерий',status:'Статус',score:'Баллы',max_score:'Максимум',quote:'Цитата',justification:'Обоснование'}));
    group(view,'Соблюдение регламентов',renderRows(payload.regulations,{rule:'Правило',source:'Источник',status:'Статус',quote:'Цитата',justification:'Обоснование'}));
    group(view,'Диагностика переговоров',grid({'Интерес продавца':d.seller_interest,'Основание оценки':d.seller_interest_reason,
      'Теплота в начале':d.customer_warmth_start,'Теплота в конце':d.customer_warmth_end,'Изменение теплоты':d.customer_warmth_change,
      'Причина изменения':d.customer_warmth_reason,'Кто управляет диалогом':d.dialogue_control,'Основание':d.dialogue_control_reason,
      'Потеря инициативы':d.initiative_loss,'Качество приглашения':d.invitation_quality,'Приглашение и визит':d.appointment_status,
      'Следующий контакт':d.next_contact_status}),true);
    group(view,'Фактические договорённости',renderRows(payload.agreements,{
      agreement:'Договорённость',responsible:'Ответственный',agreed_date:'Дата',agreed_time:'Время',status:'Статус',quote:'Цитата'}),true);
    group(view,'Сильные стороны и вывод',grid({'Сильные стороны':o.strengths,'Вывод':o.conclusion}));
    group(view,'Ошибки и упущенные возможности',renderRows(payload.errors,{
      skill:'Навык',quote:'Цитата',mistake:'Ошибка',consequence:'Последствие',correct_action:'Как исправить',priority:'Приоритет'}));
    group(view,'Индивидуальная причина визита',renderRows(payload.visit,{
      customer_need:'Потребность',visit_reason:'Причина визита',dealer_advantage:'Преимущество дилера',urgency_reason:'Зачем ехать сейчас',
      example_phrase:'Пример фразы',expected_result:'Ожидаемый результат'}));
    if(admin()) group(view,'Рекомендации ИИ по клиенту',renderRows(payload.actions,{
      action:'Предложено ИИ',reason:'Причина',priority:'Приоритет',suggested_deadline:'Рекомендуемый срок',
      example_phrase:'Фраза',expected_result:'Ожидаемый результат'}));
    renderOperations(view,record,isPreview);
    target.append(view);
  }

  async function openCall(id) {
    if($('calls-extra').open) $('calls-extra').close();
    const session=epoch;
    const record=read(await db.from('academy_calls').select('*').eq('id',id).single());
    if(epoch!==session) return;
    const dialog=$('calls-detail');
    const target=$('calls-detail-content');
    target.replaceChildren();
    notice('','ok',$('calls-detail-error'));
    $('calls-detail-title').textContent=record.status==='draft'?'Черновик разбора звонка':'Разбор звонка';
    $('calls-detail-title').classList.toggle('call-report-modal-label',Boolean(record.report_markdown));
    if(admin()&&record.status==='draft'&&record.payload.parameters.analysis_status==='ready') {
      target.append(localAction('Подтвердить анализ',async()=>{
        const parameters=record.customer_phone ? {...record.payload.parameters,customer_phone:record.customer_phone} : record.payload.parameters;
        const document={...record.payload,parameters,...(record.report_markdown?{full_analysis:record.report_markdown}:{})};
        await rpc('import',{p_document:document,p_operation:'confirm'});
        await load();
        await openCall(id);
      },'calls-detail-error',''));
    }
    renderCall(target,record);
    if(!dialog.open) dialog.showModal();
  }

  function openImport() {
    if(!admin()) return;
    importRows=[];
    $('calls-import-form').reset();
    $('calls-import-results').replaceChildren();
    notice('','ok',$('calls-import-error'));
    $('calls-import').showModal();
  }

  async function previewFiles() {
    if(!admin()) return;
    const session=epoch;
    const files=[...field($('calls-import-form'),'workbooks').files];
    importRows=[];
    for(const file of files) {
      let row={ filename:file.name };
      try {
        const data=await readCallAnalysis(file);
        const checked=await rpc('import',{p_document:data,p_operation:'preview'});
        row={...row, data, checked};
      } catch(error) {
        row.error=error.message||'Не удалось проверить файл.';
      }
      if(session!==epoch) return;
      importRows.push(row);
    }
    renderImport();
  }
  function renderImport() {
    const body=$('calls-import-results');
    body.replaceChildren(...importRows.map(row=>{
      const card=element('article',undefined,'item');
      card.append(element('h3',row.filename));
      if(row.error) card.append(element('p',row.error,'form-error'));
      else {
        card.append(element('p', [row.checked.seller_name,row.data.parameters.call_type,scoreText(row.checked),
          row.result==='published'||row.checked.existing_status==='published'?'Подтверждён':row.result==='draft'?'Черновик сохранён':
            row.data.parameters.analysis_status==='ready'?'Готов к подтверждению':'Требуется уточнение'].join(' · '),'muted'));
        const details=element('details');
        details.append(element('summary','Предпросмотр анализа'));
        renderCall(details,{...row.checked,payload:row.data},true);
        card.append(details);
        if(row.result!=='published'&&row.checked.can_add_report) {
          card.append(localAction('Добавить полный отчёт',()=>saveImport(row,'confirm'),'calls-import-error',''));
        } else if(row.result!=='published'&&row.checked.existing_status!=='published') {
          const controls=element('div',undefined,'actions');
          if(row.data.parameters.analysis_status==='ready') controls.append(localAction('Подтвердить анализ',()=>saveImport(row,'confirm'),'calls-import-error',''));
          if(row.result!=='draft') controls.append(localAction('Сохранить черновик',()=>saveImport(row,'draft'),'calls-import-error'));
          card.append(controls);
        }
      }
      return card;
    }));
  }
  async function saveImport(row,operation) {
    const saved=await rpc('import',{p_document:row.data,p_operation:operation});
    row.result=saved.status;
    await load();
    row.checked.created_at=callById(saved.id)?.created_at;
    renderImport();
  }

  function openAction(row,manual=null,operation='edit') {
    if($('calls-extra').open) $('calls-extra').close();
    const form=$('calls-action-form');
    form.reset();
    selectedAction={row,manual,operation,id:row?.id??crypto.randomUUID()};
    const source=row??manual;
    const edit=operation!=='finish';
    $('calls-action-title').textContent=edit?'Назначение действия':'Фактический результат';
    $('calls-action-edit').disabled=!edit;
    $('calls-action-edit').hidden=!edit;
    $('calls-action-result').hidden=edit;
    field(form,'result_comment').required=!edit;
    for(const key of ['action','reason','priority','due_date','example_phrase','expected_result','result_comment']) field(form,key).value=source[key]??'';
    $('calls-action-save').hidden=edit&&!row;
    $('calls-action-save').textContent=edit?'Сохранить изменения':'Отметить выполненным';
    $('calls-action-assign').hidden=!edit||Boolean(row&&row.status!=='proposed');
    $('calls-action-cancel').hidden=!edit||!row||row.status==='cancelled';
    notice('','ok',$('calls-action-error'));
    $('calls-action').showModal();
  }
  async function updateAction(row,operation,data) {
    await rpc('manage_action',{p_id:row.id,p_call:row.call_id,p_operation:operation,p_data:data});
    await load();
    if($('calls-extra').open && operation==='start') {
      const record=read(await db.from('academy_calls').select('*').eq('id',row.call_id).single());
      openExtra(record,'operations',false);
    }
  }
  async function saveAction(submitter,cancel=false) {
    const {row,manual,operation,id}=selectedAction;
    const data=formValues($('calls-action-form'));
    const phone=callById(row?.call_id??manual?.call_id)?.customer_phone;
    for(const key of ['action','reason','example_phrase','expected_result','result_comment']) if(data[key]) data[key]=redactContact(data[key],phone);
    if(operation==='finish') await updateAction(row,'finish',{...data,updated_at:row.updated_at});
    else if(row) {
      const assigning=submitter?.value==='assign';
      await updateAction(row,'edit',{...data,updated_at:row.updated_at,status:cancel?'cancelled':assigning?'assigned':row.status});
    } else {
      await rpc('manage_action',{p_id:id,p_call:manual.call_id,p_operation:'create',p_data:{...data,kind:manual.kind}});
      await load();
    }
    $('calls-action').close();
    if($('calls-detail').open) await openCall(row?.call_id??manual.call_id);
  }

  function openOutcome(record) {
    if($('calls-extra').open) $('calls-extra').close();
    const form=$('calls-outcome-form');
    outcomeCall=record;
    form.reset();
    const boolean=value=>value==null?'':value?'yes':'no';
    field(form,'visit').value=boolean(record.actual_visit);
    field(form,'sale').value=boolean(record.actual_sale);
    field(form,'source').value=record.outcome_source??'';
    field(form,'evidence').value=record.outcome_evidence??'';
    notice('','ok',$('calls-outcome-error'));
    $('calls-outcome').showModal();
  }
  async function saveOutcome() {
    const data=formValues($('calls-outcome-form'));
    const value=key=>data[key]===''?null:data[key]==='yes';
    const id=outcomeCall.id;
    await rpc('record_outcome',{p_id:id,p_visit:value('visit'),p_sale:value('sale'),p_source:data.source,p_evidence:data.evidence});
    $('calls-outcome').close();
    await load();
    await openCall(id);
  }

  function updatePrompt() {
    const selected=$('calls-prompt-rubric').value;
    $('calls-prompt-text').value=buildCallPrompt(sellers(),rubrics.find(row=>byVersion(row)===selected&&row.approved_at));
  }
  function openPrompt() {
    const active=rubrics.filter(row=>row.state==='active');
    replaceOptions($('calls-prompt-rubric'),[['','Качественный разбор без баллов'],...active.map(row=>[byVersion(row),`${row.title} · ${row.version}`])],
      active.length===1?byVersion(active[0]):'');
    updatePrompt();
    $('calls-prompt').showModal();
  }

  function criterionField(item={}) {
    const row=element('fieldset',undefined,'stack call-criterion');
    row.append(element('legend','Критерий'));
    for(const [key,label,value] of [
      ['id','Код критерия',item.id],['title','Название',item.title],['max','Максимум, пусто для штрафа',item.max],
      ['awards','Допустимые статусы и баллы. Одна строка в формате «Статус | балл»',item.awards?.map(a=>`${a.status} | ${a.score}`).join('\n')],
      ['description','Правило начисления и доказательство',item.description]
    ]) {
      const field=element('label',label);
      const input=element(['awards','description'].includes(key)?'textarea':'input');
      input.dataset.criterion=key;
      input.value=value??'';
      if(key!=='description'&&key!=='max') input.required=true;
      if(key==='max') {input.type='number';input.step='any';input.min='0.01';}
      field.append(input);
      row.append(field);
    }
    row.append(action('Убрать критерий',()=>row.remove()));
    $('calls-rubric-criteria').append(row);
  }
  function editRubric(item=null) {
    const form=$('calls-rubric-form');
    form.reset();
    $('calls-rubric-criteria').replaceChildren();
    for(const key of ['checklist_id','version','title','method']) field(form,key).value=item?.[key]??'';
    if(item) item.criteria.forEach(criterionField);
    else criterionField();
    notice('','ok',$('calls-rubric-error'));
  }
  function renderRubrics() {
    const panel=$('calls-rubric-list');
    panel.replaceChildren();
    if(!rubrics.length) panel.append(element('p','Создайте версию по утверждённой методике. До утверждения доступен качественный разбор.','info'));
    for(const item of rubrics) {
      const card=element('article',undefined,'item');
      card.append(element('h3',item.title),element('p',`${item.checklist_id} · ${item.version} · ${rubricStates[item.state]}`,'muted'));
      if(item.state==='draft') card.append(action('Редактировать черновик',()=>editRubric(item)));
      else {
        const copy=()=>editRubric({...item,version:''});
        card.append(action('На основе этой версии',copy));
        if(item.state==='active') card.append(localAction('Вывести из действия',async()=>{
          await rpc('manage_checklist',{p_document:{checklist_id:item.checklist_id,version:item.version},p_operation:'archive'});
          await load();renderRubrics();
        },'calls-rubric-error'));
      }
      panel.append(card);
    }
  }
  async function saveRubric(submitter) {
    const doc=formValues($('calls-rubric-form'));
    doc.criteria=[...$('calls-rubric-criteria').querySelectorAll('fieldset')].map(row=>{
      const value=key=>row.querySelector(`[data-criterion="${key}"]`).value.trim();
      const bounds=value('max');
      const awards=value('awards').split('\n').map(line=>{
        const parts=line.split('|').map(plain);
        const score=Number(parts[1]?.replace(',','.'));
        if(parts.length!==2||!parts[0]||!parts[1]||!Number.isFinite(score)) throw new Error('В допустимых баллах укажите одну пару «Статус | балл» на строку.');
        return {status:parts[0],score};
      });
      return {id:value('id'),title:value('title'),max:bounds===''?null:Number(bounds),description:value('description'),awards};
    });
    await rpc('manage_checklist',{p_document:doc,p_operation:submitter.value});
    await load();
    renderRubrics();
    editRubric();
  }

  $('calls').addEventListener('click',event=>{
    const button=event.target.closest('[data-call-tab]');
    if(!button) return;
    tab=button.dataset.callTab;
    render();
  });
  $('calls-filters').addEventListener('input',render);
  $('calls-phone-search').addEventListener('input',render);
  $('calls-filters').addEventListener('reset',()=>setTimeout(render,0));
  $('calls-open-import').addEventListener('click',openImport);
  $('calls-open-prompt').addEventListener('click',openPrompt);
  $('calls-prompt-rubric').addEventListener('change',updatePrompt);
  $('calls-copy-prompt').addEventListener('click',event=>run(event,async()=>{
    const input=$('calls-prompt-text');
    try{await navigator.clipboard.writeText(input.value);event.target.textContent='Промт скопирован';}
    catch {input.focus();input.select();}
  },event.currentTarget));
  $('calls-import-form').addEventListener('submit',event=>run(event,previewFiles,event.submitter,$('calls-import-error')));
  $('calls-action-form').addEventListener('submit',event=>run(event,()=>saveAction(event.submitter),event.submitter,$('calls-action-error')));
  $('calls-action-cancel').addEventListener('click',event=>run(event,()=>saveAction(null,true),event.currentTarget,$('calls-action-error')));
  $('calls-outcome-form').addEventListener('submit',event=>run(event,saveOutcome,event.submitter,$('calls-outcome-error')));
  $('calls-open-rubrics').addEventListener('click',()=>{renderRubrics();editRubric();$('calls-rubrics').showModal();});
  $('calls-rubric-add').addEventListener('click',()=>criterionField());
  $('calls-rubric-new').addEventListener('click',()=>editRubric());
  $('calls-rubric-form').addEventListener('submit',event=>run(event,()=>saveRubric(event.submitter),event.submitter,$('calls-rubric-error')));

  return { load, reset };
}

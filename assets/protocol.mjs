export const version = '1.0';

export const dialogueKeys = [
  'schema_version','training_id','seller_id','seller_name','mode','car_model','difficulty','customer_type','game_format','status','outcome'
];
export const legendKeys = [
  'Портрет покупателя','Текущий автомобиль','Потребности','Бюджет','Способ оплаты',
  'Конкуренты','Сроки покупки','Возражения','Скрытые мотивы','Условия принятия решения'
];
export const dialogueSheets = [
  ['Параметры', ['key','value']],
  ['Легенда', ['parameter','value']],
  ['Диалог', ['turn_id','role','text']]
];

export const analysisKeys = ['schema_version','training_id','seller_id','seller_name','mode','checklist_id','checklist_version','analysis_status'];
export const overallKeys = ['score','max_score','outcome','strengths','conclusion'];
export const analysisSheets = [
  ['Параметры', ['key','value'], 'parameters'],
  ['Общий результат', ['key','value'], 'overall'],
  ['Чек-лист', ['criterion_id','criterion','max_score','score','status','turn_ids','quote','justification'], 'checklist'],
  ['Ошибки', ['skill','turn_ids','quote','mistake','consequence','correct_action','priority'], 'errors'],
  ['Рекомендации', ['skill','situation','recommended_action','example_phrase','purpose'], 'recommendations'],
  ['Компетенции', ['skill','score','max_score','status','justification'], 'competencies'],
  ['Задания продавцу', ['skill','task','success_criteria','priority'], 'seller_tasks'],
  ['Задания РОПу', ['skill','task','success_criteria','priority'], 'manager_tasks']
];

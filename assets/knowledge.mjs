const sections = { sales: 'Продажи', product: 'Продукт' };
const statusLabels = { draft: 'Черновик', hidden: 'Скрыт', published: 'Опубликован' };
const tags = new Set('A B BLOCKQUOTE BR CAPTION DIV EM H2 H3 H4 I LI OL P S STRONG TABLE TBODY TD TH THEAD TR U UL'.split(' '));
const blocked = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'SVG', 'MATH', 'TEMPLATE']);
const callouts = ['kb-task', 'kb-example', 'kb-error', 'kb-goal'];
const fileTypes = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};
const $ = id => document.getElementById(id);
const field = (form, name) => form.elements.namedItem(name);
const normalize = text => text.toLocaleLowerCase('ru').replaceAll('ё', 'е');
const excerpt = (text, size) => text.length > size ? text.slice(0, size).trimEnd() + '…' : text;

function safeLink(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function safeContent(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const output = document.createElement('div');
  function append(children, parent) {
    for (const child of children) {
      if (child.nodeType === Node.TEXT_NODE) {
        parent.append(child.textContent);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE || blocked.has(child.tagName)) continue;
      if (!tags.has(child.tagName)) {
        append(child.childNodes, parent);
        continue;
      }
      const node = document.createElement(child.tagName);
      if (child.tagName === 'A') {
        const href = safeLink(child.getAttribute('href'));
        if (href) {
          node.href = href;
          node.target = '_blank';
          node.rel = 'noopener noreferrer';
        }
      }
      for (const name of callouts) {
        if (child.classList.contains(name)) node.classList.add(name);
      }
      append(child.childNodes, node);
      parent.append(node);
    }
  }
  append(template.content.childNodes, output);
  return output;
}

export function knowledgeText(material) {
  const safe = safeContent(material.body);
  safe.querySelectorAll('p, h2, h3, h4, li, td, th, br, blockquote, div').forEach(node => node.append('\n'));
  return safe.textContent.split('\n').map(line => line.trim()).filter(Boolean).join('\n');
}

function editContent(command, editor) {
  const selection = document.getSelection();
  if (!editor.contains(selection.anchorNode)) editor.focus();
  if (command === 'link') {
    const value = window.prompt('Адрес ссылки (https://…)');
    if (!value) return;
    const url = safeLink(value.trim());
    if (!url) throw new Error('Вставьте полный адрес ссылки, начинающийся с https:// или http://.');
    if (selection.isCollapsed) {
      const link = document.createElement('a');
      link.href = url;
      link.textContent = url;
      document.execCommand('insertHTML', false, link.outerHTML);
    } else document.execCommand('createLink', false, url);
  } else if (command === 'table') {
    const rows = window.prompt('Сколько строк данных добавить в таблицу? Заголовок создаётся автоматически.', '2');
    if (rows === null) return;
    const columns = window.prompt('Сколько столбцов добавить в таблицу?', '2');
    if (columns === null) return;
    const height = Number(rows);
    const width = Number(columns);
    if (!Number.isInteger(height) || height < 1 || height > 30 || !Number.isInteger(width) || width < 1 || width > 10) {
      throw new Error('Укажите от 1 до 30 строк и от 1 до 10 столбцов.');
    }
    const table = document.createElement('table');
    const header = table.createTHead();
    const body = table.createTBody();
    for (let index = 0; index <= height; index++) {
      const row = (index ? body : header).insertRow();
      for (let column = 0; column < width; column++) {
        const cell = document.createElement(index ? 'td' : 'th');
        cell.textContent = index ? 'Текст' : 'Заголовок';
        row.append(cell);
      }
    }
    document.execCommand('insertHTML', false, table.outerHTML + '<p><br></p>');
  } else if (['example','error','goal'].includes(command)) {
    const paragraph = document.createElement('p');
    paragraph.className = 'kb-' + command;
    paragraph.textContent = selection.toString() || ({ example: 'Пример фразы', error: 'Ошибка', goal: 'Цель' })[command];
    document.execCommand('insertHTML', false, paragraph.outerHTML + '<p><br></p>');
  } else {
    document.execCommand(command === 'heading' ? 'formatBlock' : command, false, command === 'heading' ? 'h3' : null);
  }
}

const nextPosition = rows => Math.min(2147483647, Math.max(0, ...rows.map(row => row.position)) + 10);
const sortRows = (a, b) => a.position - b.position || a.title.localeCompare(b.title, 'ru') || a.id.localeCompare(b.id);

export function createKnowledge({ db, admin, sellers, defaults, read, pageRows, element, action, run, notice, show, refresh, practice }) {
  const categoryTable = 'academy_knowledge_categories';
  const materialTable = 'academy_knowledge_materials';
  const bucket = db?.storage?.from('academy-knowledge');
  let categories = [];
  let materials = [];
  let section = 'sales';
  let categoryId;
  let categoryDraft;
  let editorDraft;
  let assignment;
  let loadVersion = 0;
  let readerVersion = 0;
  const photoUrls = new Set();
  const activeCategory = () => categories.find(item => item.id === categoryId);
  const categoryMaterials = id => materials.filter(item => item.category_id === id);
  const currentCategories = () => categories.filter(item => item.section === section);

  function render() {
    const query = normalize($('kb-search').value.trim());
    if (!currentCategories().some(item => item.id === categoryId)) categoryId = currentCategories()[0]?.id;
    const category = activeCategory();
    document.querySelectorAll('[data-kb-section]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.kbSection === section)));
    $('kb-add-category').hidden = !admin();
    $('kb-manage-category').hidden = !admin() || !category || Boolean(query);
    $('kb-list-title').textContent = query ? 'Результаты поиска' : category?.title ?? 'Материалы';
    $('kb-categories').replaceChildren(...currentCategories().map(item => {
      const button = action(item.title, () => {
        categoryId = item.id;
        $('kb-search').value = '';
        render();
        $('kb-categories').querySelector('[aria-current]')?.focus();
      });
      if (categoryId === item.id && !query) button.setAttribute('aria-current', 'true');
      return button;
    }));
    const rows = query ? materials.filter(item =>
      normalize(item.title + ' ' + item.text).includes(query)) : categoryMaterials(categoryId);
    $('kb-materials').replaceChildren(...rows.map(item => {
      const card = element('article', undefined, 'item');
      const parent = categories.find(row => row.id === item.category_id);
      const header = element('div', undefined, 'panel-head');
      header.append(element('h3', item.title));
      if (admin()) header.append(element('span', statusLabels[item.status], item.status === 'published' ? 'status done' : 'status'));
      card.append(header);
      if (query && parent) card.append(element('p', `${sections[parent.section]} · ${parent.title}`, 'muted'));
      if (item.text) card.append(element('p', excerpt(item.text.split('\n')[0], 150), 'muted'));
      const buttons = element('div', undefined, 'actions');
      buttons.append(action('Открыть материал', () => openReader(item)));
      if (item.status === 'published' && item.practice_direction === 'Возражения') {
        buttons.append(action('Отработать возражение', () => practice(item.id), ''));
      }
      if (admin()) buttons.append(action('Редактировать', () => openEditor(item)));
      card.append(buttons);
      return card;
    }));
    if (!rows.length) $('kb-materials').append(element('p', query ? 'По запросу ничего не найдено.' : 'Материалов пока нет.', 'empty'));
  }

  async function load() {
    const version = ++loadVersion;
    const [cats, entries] = await Promise.all([
      pageRows(categoryTable, '*', ['position','id']),
      pageRows(materialTable, '*', ['position','id'], query => query.neq('status','deleted'))
    ]);
    if (version !== loadVersion) return;
    categories = cats.sort(sortRows);
    materials = entries.sort(sortRows).map(item => ({ ...item, text: knowledgeText(item) }));
    render();
  }

  async function getPublished(id) {
    const item = read(await db.from(materialTable).select('*').eq('id', id).eq('status','published').maybeSingle());
    if (!item) throw new Error('Материал скрыт или удалён.');
    return item;
  }

  function reset() {
    ++loadVersion;
    categories = [];
    materials = [];
    section = 'sales';
    categoryId = categoryDraft = editorDraft = assignment = null;
    $('kb-search').value = '';
    $('kb-reader-body').replaceChildren();
    $('kb-reader-files').replaceChildren();
    $('kb-reader-actions').replaceChildren();
    $('kb-editor-files').replaceChildren();
    $('kb-assignees').replaceChildren();
    $('kb-body').replaceChildren();
    $('kb-material-form').reset();
    $('kb-category-form').reset();
    $('kb-assign-form').reset();
    clearPhotos();
    render();
  }

  function openCategory(item = null) {
    const form = $('kb-category-form');
    categoryDraft = item;
    form.reset();
    field(form,'title').value = item?.title ?? '';
    field(form,'section').value = item?.section ?? section;
    field(form,'position').value = item?.position ?? nextPosition(currentCategories());
    $('kb-remove-category').hidden = !item;
    notice('', 'ok', $('kb-category-error'));
    $('kb-category-dialog').showModal();
  }

  async function saveCategory() {
    const data = Object.fromEntries(new FormData($('kb-category-form')));
    const values = { title: data.title.trim(), section: data.section, position: Number(data.position) };
    if (!values.title) throw new Error('Укажите название категории.');
    const saved = read(await (categoryDraft ? db.from(categoryTable).update(values).eq('id', categoryDraft.id)
      : db.from(categoryTable).insert(values)).select('id').single());
    section = values.section;
    categoryId = saved.id;
    $('kb-category-dialog').close();
    await load();
  }

  async function removeCategory() {
    if (categoryMaterials(categoryDraft.id).length) throw new Error('Переместите или удалите материалы этой категории.');
    if (!window.confirm(`Удалить категорию «${categoryDraft.title}»?`)) return;
    read(await db.from(categoryTable).delete().eq('id', categoryDraft.id).select('id').single());
    $('kb-category-dialog').close();
    await load();
  }

  function clearPhotos() {
    ++readerVersion;
    photoUrls.forEach(url => URL.revokeObjectURL(url));
    photoUrls.clear();
  }

  async function download(file) {
    const blob = read(await bucket.download(file.path));
    const url = URL.createObjectURL(blob);
    const link = element('a');
    link.href = url;
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function openReader(item) {
    const dialog = $('kb-reader');
    clearPhotos();
    const version = readerVersion;
    $('kb-reader-title').textContent = item.title;
    $('kb-reader-body').replaceChildren(...safeContent(item.body).childNodes);
    const target = $('kb-reader-error');
    notice('', 'ok', target);
    $('kb-reader-files').replaceChildren(...item.attachments.map(file => {
      const row = element('div', undefined, 'stack');
      if (file.type?.startsWith('image/')) {
        const img = element('img', undefined, 'kb-image');
        img.alt = file.name;
        bucket.download(file.path).then(result => {
          if (readerVersion !== version || result.error) return;
          const url = URL.createObjectURL(result.data);
          photoUrls.add(url);
          img.src = url;
          row.prepend(img);
        }).catch(() => undefined);
      }
      const link = element('button', `Скачать ${file.name}`, 'quiet kb-file');
      link.type = 'button';
      link.addEventListener('click', event => run(event, () => download(file), link, target));
      row.append(link);
      return row;
    }));
    const buttons = $('kb-reader-actions');
    buttons.replaceChildren();
    if (item.status === 'published') {
      buttons.append(action(item.practice_direction === 'Возражения' ? 'Отработать возражение' : 'Открыть тренировку', async () => {
        await practice(item.id);
        dialog.close();
      }, ''));
    }
    if (admin()) {
      buttons.append(action('Редактировать', () => { dialog.close(); openEditor(item); }));
      if (item.status === 'published') buttons.append(action('Назначить обучение', () => { dialog.close(); openAssignment(item); }));
    }
    if (!dialog.open) dialog.showModal();
  }

  async function readAssigned(id) {
    const item = await getPublished(id);
    const category = read(await db.from(categoryTable).select('section').eq('id', item.category_id).maybeSingle());
    if (category) section = category.section;
    categoryId = item.category_id;
    $('kb-search').value = '';
    show('knowledge');
    await load();
    openReader(item);
  }

  function attachmentList() {
    $('kb-editor-files').replaceChildren(...editorDraft.attachments.map(file => {
      const row = element('div', undefined, 'actions');
      row.append(element('span', file.name, 'kb-file'), action('Убрать', () => {
        editorDraft.attachments = editorDraft.attachments.filter(item => item.path !== file.path);
        attachmentList();
      }));
      return row;
    }));
  }

  function openEditor(item = null) {
    const form = $('kb-material-form');
    form.reset();
    editorDraft = {
      id: item?.id ?? crypto.randomUUID(), row: item, attachments: [...(item?.attachments ?? [])]
    };
    $('kb-editor-title').textContent = item ? 'Редактировать материал' : 'Новый материал';
    field(form,'title').value = item?.title ?? '';
    field(form,'category_id').replaceChildren(...categories.map(row => new Option(`${sections[row.section]} · ${row.title}`, row.id)));
    field(form,'category_id').value = item?.category_id ?? categoryId;
    field(form,'position').value = item?.position ?? nextPosition(categoryMaterials(categoryId));
    field(form,'practice_direction').value = item?.practice_direction ??
      (activeCategory()?.title === 'Работа с возражениями' ? 'Возражения' : 'Презентация');
    field(form,'status').value = item?.status ?? 'draft';
    $('kb-body').replaceChildren(...safeContent(item?.body ?? '').childNodes);
    $('kb-remove-material').hidden = !item;
    attachmentList();
    notice('', 'ok', $('kb-editor-error'));
    $('kb-editor').showModal();
  }

  async function updateMaterial(row, changes) {
    const saved = read(await db.from(materialTable).update(changes).eq('id', row.id).eq('updated_at', row.updated_at)
      .select('*').maybeSingle());
    if (!saved) throw new Error('Материал уже изменён. Откройте свежую версию и повторите правки.');
    return saved;
  }

  async function saveMaterial() {
    const draft = editorDraft;
    const data = Object.fromEntries(new FormData($('kb-material-form')));
    const safe = safeContent($('kb-body').innerHTML);
    const values = { ...data, title: data.title.trim(), body: safe.innerHTML, position: Number(data.position) };
    const files = [...$('kb-files').files].map(file => ({
      file, name: file.name,
      type: fileTypes[file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]] ?? null,
      path: `${draft.id}/${crypto.randomUUID()}`
    }));
    if (!values.title) throw new Error('Укажите название материала.');
    if (values.body.length > 120000) throw new Error('Сократите текст материала.');
    if (files.length + draft.attachments.length > 20 || files.some(item => !item.type || item.file.size > 10485760 || !item.file.size)) {
      throw new Error('Проверьте вложения. Допускаются фотографии и документы до 10 МБ, всего до 20 файлов.');
    }
    if (values.status === 'published' && !safe.textContent.trim() && !files.length && !draft.attachments.length) {
      throw new Error('Добавьте текст или вложение перед публикацией.');
    }

    // Create a draft first so Storage can check the parent. Publish after all uploads finish.
    let row = draft.row;
    if (!row && !files.length) {
      row = read(await db.from(materialTable).insert({ ...values, id: draft.id }).select('*').single());
    } else {
      if (!row) {
        row = read(await db.from(materialTable).insert({ ...values, id: draft.id, status: 'draft' }).select('*').single());
        draft.row = row;
      }
      const uploaded = [];
      let saving = false;
      try {
        for (const { file, ...metadata } of files) {
          read(await bucket.upload(metadata.path, file, { contentType: metadata.type }));
          uploaded.push(metadata);
        }
        saving = true;
        row = await updateMaterial(row, { ...values, attachments: [...draft.attachments, ...uploaded] });
      } catch (error) {
        // After an uncertain database response, an uploaded object may already be attached.
        if (uploaded.length && (!saving || error.message?.startsWith('Материал уже изменён'))) {
          await bucket.remove(uploaded.map(file => file.path)).catch(() => undefined);
        }
        throw error;
      }
    }
    const removed = draft.row?.attachments.filter(file => !draft.attachments.some(item => item.path === file.path)) ?? [];
    if (removed.length) await bucket.remove(removed.map(file => file.path)).catch(() => undefined);
    const category = categories.find(item => item.id === row.category_id);
    if (category) section = category.section;
    categoryId = row.category_id;
    $('kb-search').value = '';
    $('kb-editor').close();
    await load();
    notice('Материал сохранён.');
  }

  async function removeMaterial() {
    const row = editorDraft.row;
    if (!row || !window.confirm(`Удалить материал «${row.title}»?`)) return;
    await updateMaterial(row, { status: 'deleted', body: '', attachments: [] });
    if (row.attachments.length) await bucket.remove(row.attachments.map(file => file.path)).catch(() => undefined);
    $('kb-editor').close();
    await load();
    notice('Материал удалён.');
  }

  function openAssignment(item) {
    if (!sellers().length) throw new Error('Нет доступных продавцов.');
    assignment = { item, ids: new Map() };
    $('kb-assign-form').reset();
    $('kb-assign-material').textContent = item.title;
    $('kb-assignees').replaceChildren(...sellers().map(person => {
      const label = element('label', undefined, 'penalty');
      const input = element('input');
      input.name = 'seller_id';
      input.type = 'checkbox';
      input.value = person.id;
      label.append(input, person.full_name);
      return label;
    }));
    notice('', 'ok', $('kb-assign-error'));
    $('kb-assign').showModal();
  }

  async function assign() {
    const data = new FormData($('kb-assign-form'));
    const ids = data.getAll('seller_id');
    if (!ids.length) throw new Error('Выберите хотя бы одного продавца.');
    const { item } = assignment;
    const kind = data.get('assignment_type');
    const due = data.get('due_date');
    const rows = ids.map(seller_id => {
      const key = `${seller_id}:${kind}:${due}`;
      if (!assignment.ids.has(key)) assignment.ids.set(key, crypto.randomUUID());
      return {
        id: assignment.ids.get(key), seller_id, kind, knowledge_material_id: item.id, due_date: due,
        title: `${kind === 'task' ? 'Изучение' : 'Практика'} · ${excerpt(item.title, 165)}`,
        description: kind === 'task' ? 'Откройте материал и отметьте изучение.' : 'Пройдите игру по материалу и отправьте диалог и разбор.',
        success_criteria: kind === 'task' ? 'Материал изучен. Навык проверяется в практической тренировке.' : '',
        parameters: kind === 'training' ? { ...defaults, direction: item.practice_direction } : null
      };
    });
    read(await db.from('academy_tasks').upsert(rows, { onConflict: 'id', ignoreDuplicates: true }));
    $('kb-assign').close();
    show('tasks');
    await refresh();
    notice(`Обучение назначено. Продавцов: ${rows.length}.`);
  }

  $('knowledge').addEventListener('click', event => {
    const button = event.target.closest('[data-kb-section]');
    if (!button) return;
    section = button.dataset.kbSection;
    $('kb-search').value = '';
    render();
  });
  $('kb-search').addEventListener('input', render);
  $('kb-add-category').addEventListener('click', () => openCategory());
  $('kb-edit-category').addEventListener('click', () => openCategory(activeCategory()));
  $('kb-add-material').addEventListener('click', () => openEditor());
  $('kb-category-form').addEventListener('submit', event => run(event, saveCategory, event.submitter, $('kb-category-error')));
  $('kb-remove-category').addEventListener('click', event => run(event, removeCategory, event.currentTarget, $('kb-category-error')));
  $('kb-material-form').addEventListener('submit', event => run(event, saveMaterial, event.submitter, $('kb-editor-error')));
  $('kb-remove-material').addEventListener('click', event => run(event, removeMaterial, event.currentTarget, $('kb-editor-error')));
  $('kb-reader').addEventListener('close', clearPhotos);
  $('kb-toolbar').addEventListener('mousedown', event => event.preventDefault());
  $('kb-toolbar').addEventListener('click', event => {
    const button = event.target.closest('[data-edit]');
    if (button) run(event, () => editContent(button.dataset.edit, $('kb-body')), null, $('kb-editor-error'));
  });
  $('kb-body').addEventListener('paste', event => {
    event.preventDefault();
    document.execCommand('insertText', false, event.clipboardData.getData('text/plain'));
  });
  $('kb-body').addEventListener('drop', event => event.preventDefault());
  $('kb-assign-all').addEventListener('change', event => {
    $('kb-assignees').querySelectorAll('input').forEach(input => { input.checked = event.target.checked; });
  });
  $('kb-assignees').addEventListener('change', () => {
    const fields = [...$('kb-assignees').querySelectorAll('input')];
    const count = fields.filter(input => input.checked).length;
    $('kb-assign-all').checked = count === fields.length;
    $('kb-assign-all').indeterminate = count > 0 && count < fields.length;
  });
  $('kb-assign-form').addEventListener('submit', event => run(event, assign, event.submitter, $('kb-assign-error')));

  async function openCategoryByTitle(title) {
    await load();
    const category = categories.find(item => item.title === title);
    if (category) {
      section = category.section;
      categoryId = category.id;
    }
    $('kb-search').value = '';
    show('knowledge');
    render();
  }

  return { load, reset, getPublished, readAssigned, openCategoryByTitle };
}

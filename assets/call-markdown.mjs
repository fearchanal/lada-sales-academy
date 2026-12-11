import { marked } from './vendor/marked-17.0.5.mjs';

// Markdown is untrusted. Only render known token types with DOM APIs.
// Literal HTML and image syntax never become active markup or network requests.
const node = (tag, text) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
};
const entities = /&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/gi;
function decodeEntities(text) {
  // Only entity tokens enter the parser, so no imported HTML is interpreted.
  return text.replace(entities, entity =>
    new DOMParser().parseFromString('<body>'+entity+'</body>', 'text/html').body.textContent);
}

function inline(parent, tokens) {
  for (const token of tokens ?? []) {
    if (['strong','em','del'].includes(token.type)) {
      const child = node(token.type);
      inline(child, token.tokens);
      parent.append(child);
    } else if (token.type === 'link') {
      let url;
      try { url = new URL(decodeEntities(token.href)); } catch {}
      const safe = url && ['https:','http:'].includes(url.protocol);
      const child = node(safe ? 'a' : 'span');
      if (safe) {
        child.href = url.href;
        child.target = '_blank';
        child.rel = 'noopener noreferrer';
      }
      inline(child, token.tokens);
      parent.append(child);
    } else if (token.type === 'codespan') parent.append(node('code',token.text));
    else if (token.type === 'br') parent.append(node('br'));
    else if (token.type === 'html') parent.append(token.raw);
    else if (token.type === 'image') parent.append(token.text);
    else if (token.tokens?.length) inline(parent,token.tokens);
    else parent.append(decodeEntities(token.text ?? token.raw ?? ''));
  }
}

function blocks(parent, tokens) {
  for (const token of tokens ?? []) {
    if (token.type === 'space' || token.type === 'def') continue;
    if (token.type === 'heading' || token.type === 'paragraph' || token.type === 'text') {
      const child = node(token.type==='heading' ? 'h'+token.depth : 'p');
      inline(child,token.tokens ?? [{type:'text',text:token.text}]);
      parent.append(child);
    } else if (token.type === 'blockquote') {
      const child = node('blockquote');
      blocks(child,token.tokens);
      parent.append(child);
    } else if (token.type === 'list') {
      const list = node(token.ordered?'ol':'ul');
      if (token.ordered) list.start=token.start;
      for (const item of token.items) {
        const li=node('li');
        if (item.task) li.append(item.checked?'☑ ':'☐ ');
        blocks(li,item.tokens);
        list.append(li);
      }
      parent.append(list);
    } else if (token.type === 'table') {
      const wrap=node('div');
      wrap.className='call-report-table';
      const table=node('table');
      const head=table.createTHead();
      const draw=(row,cells,tag)=>{
        for (const source of cells) {
          const cell=node(tag);
          if (source.align) cell.className='align-'+source.align;
          if (tag==='th') cell.scope='col';
          inline(cell,source.tokens);
          row.append(cell);
        }
      };
      draw(head.insertRow(),token.header,'th');
      const body=table.createTBody();
      for (const row of token.rows) draw(body.insertRow(),row,'td');
      wrap.append(table);
      parent.append(wrap);
    } else if (token.type === 'hr') parent.append(node('hr'));
    else if (token.type === 'code') {
      const pre=node('pre');
      pre.append(node('code',token.text));
      parent.append(pre);
    } else parent.append(node('p',token.raw ?? token.text ?? ''));
  }
}

export function renderCallMarkdown(markdown) {
  const article=node('article');
  article.className='call-article';
  try {
    blocks(article,marked.lexer(markdown,{gfm:true,breaks:false}));
  } catch {
    article.replaceChildren(node('pre',markdown));
  }
  return article;
}

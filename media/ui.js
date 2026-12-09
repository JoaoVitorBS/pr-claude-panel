(function () {
  const SVG = 'http://www.w3.org/2000/svg';

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'value') el.value = value;
      else if (key === 'checked') el.checked = true;
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else el.setAttribute(key, value === true ? '' : value);
    }
    append(el, children);
    return el;
  }

  function append(el, children) {
    for (const child of children.flat(Infinity)) {
      if (child === undefined || child === null || child === false || child === '') continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  function icon(name, extra) {
    const data = window.OCTICONS[name];
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${data?.w ?? 16} 16`);
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('class', `octicon ${extra ?? ''}`);
    svg.setAttribute('aria-hidden', 'true');
    if (data) svg.innerHTML = data.path;
    return svg;
  }

  const relative = new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' });
  const UNITS = [
    ['year', 365 * 24 * 3600],
    ['month', 30 * 24 * 3600],
    ['week', 7 * 24 * 3600],
    ['day', 24 * 3600],
    ['hour', 3600],
    ['minute', 60],
  ];

  function ago(iso) {
    if (!iso) return '';
    const seconds = (Date.parse(iso) - Date.now()) / 1000;
    for (const [unit, size] of UNITS) {
      if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
    }
    return 'agora';
  }

  function fullDate(iso) {
    return iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  }

  function time(iso) {
    return h('time', { title: fullDate(iso), datetime: iso }, ago(iso));
  }

  function duration(start, end) {
    if (!start || !end) return '';
    const seconds = Math.round((Date.parse(end) - Date.parse(start)) / 1000);
    if (seconds < 0) return '';
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  }

  function avatar(url, size, login) {
    const px = size ?? 20;
    if (!url) return h('span', { class: 'avatar', style: { width: `${px}px`, height: `${px}px` }, title: login ? `@${login}` : undefined });
    return h('img', { class: 'avatar', src: `${url}${url.includes('?') ? '&' : '?'}s=${px * 2}`, width: px, height: px, alt: login ? `@${login}` : '', title: login ? `@${login}` : undefined, loading: 'lazy' });
  }

  function hexToRgb(hex) {
    const value = /^[0-9a-f]{6}$/i.test(hex ?? '') ? hex : 'ededed';
    return [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16));
  }

  function rgbToHsl([r, g, b]) {
    const [rn, gn, bn] = [r / 255, g / 255, b / 255];
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l * 100];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let hue;
    if (max === rn) hue = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) hue = (bn - rn) / d + 2;
    else hue = (rn - gn) / d + 4;
    return [hue * 60, s * 100, l * 100];
  }

  function labelStyle(hex) {
    const rgb = hexToRgb(hex);
    const [hue, sat, light] = rgbToHsl(rgb);
    if (document.body.classList.contains('gh-light')) {
      const luminance = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
      return { background: `rgb(${rgb.join(',')})`, color: luminance > 0.6 ? '#1f2328' : '#ffffff', borderColor: 'transparent' };
    }
    const textLight = Math.max(light, 72);
    return {
      background: `rgba(${rgb.join(',')},0.18)`,
      color: `hsl(${hue.toFixed(0)},${Math.min(sat, 90).toFixed(0)}%,${textLight.toFixed(0)}%)`,
      borderColor: `rgba(${rgb.join(',')},0.45)`,
    };
  }

  function label(item, onRemove) {
    return h(
      'span',
      { class: 'label', style: labelStyle(item.color), title: item.description || item.name },
      item.name,
      onRemove && h('button', { class: 'label-x', title: 'Remover', onClick: onRemove }, icon('x')),
    );
  }

  function inline(text, external) {
    const nodes = [];
    const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(~~[^~]+~~)|(!\[[^\]]*\]\((https?:\/\/[^)\s]+)\))|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s)<>]+)|((?:^|(?<=\s))@[A-Za-z0-9-]+(?:\/[A-Za-z0-9-]+)?)|((?:^|(?<=[\s(]))_[^_\s][^_]*_(?=$|[\s.,;:)!?]))|((?:^|(?<=[\s(]))\*[^*\s][^*]*\*(?=$|[\s.,;:)!?]))/g;
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index > last) nodes.push(text.slice(last, match.index));
      const [whole] = match;
      if (match[1]) nodes.push(h('code', {}, whole.slice(1, -1)));
      else if (match[2]) nodes.push(h('strong', {}, inline(whole.slice(2, -2), external)));
      else if (match[3]) nodes.push(h('del', {}, whole.slice(2, -2)));
      else if (match[4]) nodes.push(h('a', { href: '#', onClick: external(match[5]) }, `[imagem] ${whole.slice(2, whole.indexOf(']')) || 'abrir'}`));
      else if (match[6]) nodes.push(h('a', { href: '#', onClick: external(match[7]) }, inline(whole.slice(1, whole.indexOf('](')), external)));
      else if (match[8]) nodes.push(h('a', { href: '#', onClick: external(whole) }, whole));
      else if (match[9]) nodes.push(h('span', { class: 'mention' }, whole));
      else nodes.push(h('em', {}, whole.slice(1, -1)));
      last = match.index + whole.length;
    }
    if (last < text.length) nodes.push(text.slice(last));
    return nodes;
  }

  function stripHtml(source) {
    return source
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?(details|summary|p|div|sub|sup|span|b|i|strong|em|kbd|picture|source)[^>]*>/gi, '')
      .replace(/<img[^>]*src="([^"]+)"[^>]*>/gi, '![]($1)')
      .replace(/<a[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, '[$2]($1)');
  }

  function markdown(source, external, emptyText) {
    const root = h('div', { class: 'markdown' });
    const lines = stripHtml(source ?? '').replace(/\r/g, '').split('\n');
    let paragraph = [];
    let list;
    let quote;
    const flush = () => {
      if (paragraph.length) (quote ?? root).append(h('p', {}, inline(paragraph.join(' '), external)));
      paragraph = [];
    };
    for (let index = 0; index < lines.length; index++) {
      let line = lines[index];
      const quoted = /^\s*>\s?(.*)$/.exec(line);
      if (quoted) {
        if (!quote) {
          flush();
          list = undefined;
          quote = h('blockquote');
          root.append(quote);
        }
        line = quoted[1];
      } else if (quote) {
        flush();
        quote = undefined;
      }
      const target = quote ?? root;
      if (line.trim().startsWith('```')) {
        flush();
        list = undefined;
        const code = [];
        index++;
        while (index < lines.length && !lines[index].trim().startsWith('```')) code.push(lines[index++]);
        target.append(h('pre', {}, h('code', {}, code.join('\n'))));
        continue;
      }
      if (/^\s*\|/.test(line)) {
        flush();
        list = undefined;
        const rows = [];
        while (index < lines.length && /^\s*\|/.test(lines[index])) rows.push(lines[index++]);
        index--;
        const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
        const body = rows.filter((row) => !/^[\s|:-]+$/.test(row));
        const [head, ...rest] = body;
        target.append(
          h('div', { class: 'table-wrap' }, h('table', {}, head && h('thead', {}, h('tr', {}, cells(head).map((cell) => h('th', {}, inline(cell, external))))), h('tbody', {}, rest.map((row) => h('tr', {}, cells(row).map((cell) => h('td', {}, inline(cell, external)))))))),
        );
        continue;
      }
      if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
        flush();
        list = undefined;
        target.append(h('hr'));
        continue;
      }
      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        flush();
        list = undefined;
        target.append(h(`h${heading[1].length}`, {}, inline(heading[2], external)));
        continue;
      }
      const item = /^(\s*)(?:[-*+]|(\d+)\.)\s+(.*)$/.exec(line);
      if (item) {
        flush();
        if (!list) {
          list = h(item[2] ? 'ol' : 'ul');
          target.append(list);
        }
        const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]);
        const indent = item[1].length >= 2 ? ' nested' : '';
        if (task) list.append(h('li', { class: `task${indent}` }, h('input', { type: 'checkbox', disabled: true, checked: task[1] !== ' ' }), ' ', inline(task[2], external)));
        else list.append(h('li', { class: indent.trim() }, inline(item[3], external)));
        continue;
      }
      if (!line.trim()) {
        flush();
        list = undefined;
        continue;
      }
      list = undefined;
      paragraph.push(line.trim());
    }
    flush();
    if (!root.childNodes.length) root.append(h('p', { class: 'muted' }, h('em', {}, emptyText ?? 'Nenhuma descrição fornecida.')));
    return root;
  }

  function diffstat(additions, deletions) {
    const total = additions + deletions;
    const green = total ? Math.round((additions / total) * 5) : 0;
    const red = total ? Math.min(5 - green, Math.round((deletions / total) * 5)) : 0;
    const boxes = [];
    for (let index = 0; index < 5; index++) boxes.push(h('span', { class: `box ${index < green ? 'add' : index < green + red ? 'del' : ''}` }));
    return h('span', { class: 'diffstat', title: `${additions} adições e ${deletions} remoções` }, h('span', { class: 'fg-add' }, `+${additions.toLocaleString('pt-BR')}`), h('span', { class: 'fg-del' }, `−${deletions.toLocaleString('pt-BR')}`), h('span', { class: 'boxes' }, boxes));
  }

  window.UI = { h, append, icon, ago, time, fullDate, duration, avatar, label, labelStyle, markdown, inline, diffstat };
})();

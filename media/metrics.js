(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Metrics = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const PERIODS = [7, 30, 90];

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function formatHours(hours) {
    if (!Number.isFinite(hours)) return '—';
    if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
    if (hours < 48) return `${hours < 10 ? hours.toFixed(1).replace('.', ',') : Math.round(hours)} h`;
    const days = hours / 24;
    return `${days < 10 ? days.toFixed(1).replace('.', ',') : Math.round(days)} d`;
  }

  function shortDate(iso) {
    const [, month, day] = String(iso).split('-');
    return `${day}/${month}`;
  }

  function weekTip(week) {
    if (!week.partial) return `Semana de ${shortDate(week.week)}`;
    return `Semana de ${shortDate(week.week)} (parcial: conta a partir de ${shortDate(week.from ?? week.week)}${week.from && week.from !== week.week ? '' : ' até hoje'})`;
  }

  function niceMax(value) {
    if (value <= 4) return 4;
    const magnitude = 10 ** Math.floor(Math.log10(value));
    return [2, 4, 6, 8, 10].map((one) => one * magnitude).find((one) => one >= value);
  }

  function roundedTop(x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height);
    if (height <= 0) return '';
    return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
  }

  function roundedEnd(x, y, width, height, radius) {
    const r = Math.min(radius, height / 2, width);
    if (width <= 0) return '';
    return `M${x},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height - r}Q${x + width},${y + height} ${x + width - r},${y + height}H${x}Z`;
  }

  function columnChart(points, { width = 560, height = 200, title = '' } = {}) {
    const pad = { top: 18, right: 8, bottom: 26, left: 32 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const max = niceMax(Math.max(0, ...points.map((one) => one.value)));
    const band = points.length ? plotW / points.length : plotW;
    const barW = Math.max(4, Math.min(36, band * 0.62));
    const every = points.length > 8 ? Math.ceil(points.length / 7) : 1;
    const peak = Math.max(...points.map((one) => one.value), 0);
    const ticks = [0, max / 2, max].map((value) => {
      const y = pad.top + plotH - (value / max) * plotH;
      return `<line class="chart-grid" x1="${pad.left}" x2="${width - pad.right}" y1="${y}" y2="${y}"/><text class="chart-axis" x="${pad.left - 6}" y="${y + 4}" text-anchor="end">${Number.isInteger(value) ? value : value.toFixed(1)}</text>`;
    });
    const bars = points.map((point, index) => {
      const x = pad.left + index * band + (band - barW) / 2;
      const barH = (point.value / max) * plotH;
      const y = pad.top + plotH - barH;
      const showValue = points.length <= 6 || (point.value === peak && peak > 0);
      return [
        `<g class="chart-mark"><title>${esc(point.tip ?? `${point.label}: ${point.value}`)}</title>`,
        `<rect class="chart-hit" x="${pad.left + index * band}" y="${pad.top}" width="${band}" height="${plotH}"/>`,
        point.value > 0 ? `<path class="chart-bar" d="${roundedTop(x, y, barW, barH, 4)}"/>` : '',
        showValue && point.value > 0 ? `<text class="chart-value" x="${x + barW / 2}" y="${y - 5}" text-anchor="middle">${point.value}</text>` : '',
        index % every === 0 ? `<text class="chart-axis" x="${x + barW / 2}" y="${height - 8}" text-anchor="middle">${esc(point.label)}</text>` : '',
        '</g>',
      ].join('');
    });
    return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">${ticks.join('')}<line class="chart-base" x1="${pad.left}" x2="${width - pad.right}" y1="${pad.top + plotH}" y2="${pad.top + plotH}"/>${bars.join('')}</svg>`;
  }

  function barList(rows, { width = 560, title = '', limit = 10 } = {}) {
    const shown = rows.slice(0, limit);
    const rowH = 26;
    const labelW = 150;
    const valueW = 36;
    const height = Math.max(rowH, shown.length * rowH) + 4;
    const plotW = width - labelW - valueW;
    const max = Math.max(1, ...shown.map((one) => one.value));
    const marks = shown.map((row, index) => {
      const y = index * rowH + 4;
      const barW = (row.value / max) * plotW;
      return [
        `<g class="chart-mark"><title>${esc(row.tip ?? `${row.label}: ${row.value}`)}</title>`,
        `<rect class="chart-hit" x="0" y="${y}" width="${width}" height="${rowH}"/>`,
        `<text class="chart-label" x="${labelW - 8}" y="${y + rowH / 2 + 4}" text-anchor="end">${esc(row.label.length > 22 ? `${row.label.slice(0, 21)}…` : row.label)}</text>`,
        `<path class="chart-bar" d="${roundedEnd(labelW, y + 5, Math.max(2, barW), rowH - 10, 4)}"/>`,
        `<text class="chart-value" x="${labelW + Math.max(2, barW) + 6}" y="${y + rowH / 2 + 4}">${row.value}</text>`,
        '</g>',
      ].join('');
    });
    return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">${marks.join('')}</svg>`;
  }

  function scopes(items) {
    const repos = [...new Set(items.map((pr) => pr.nameWithOwner).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const owners = [...new Set(repos.map((one) => one.split('/')[0]))];
    return [...repos.map((repo) => ({ value: `repo:${repo}`, label: repo })), ...owners.map((owner) => ({ value: `org:${owner}`, label: `${owner} (todos os repositórios)` }))];
  }

  function create({ h, icon, state, persist, call, select, allItems, layoutEl }) {
    state.metrics = { open: false, scope: '', days: 30, staleDays: 7, ...(state.metrics ?? {}) };
    let data;
    let error;
    let loading = false;
    const el = h('div', { class: 'metrics' });
    const button = h('button', { class: 'btn sm', title: 'Tempo até a review e o merge, PRs paradas e fila de review por pessoa', onClick: () => toggle() });

    function setOpen(open) {
      state.metrics.open = open;
      persist();
      layoutEl.hidden = open;
      el.hidden = !open;
      button.classList.toggle('on', open);
      button.replaceChildren(icon(open ? 'git-pull-request' : 'history'), open ? 'Voltar às PRs' : 'Métricas');
    }

    function toggle() {
      setOpen(!state.metrics.open);
      if (state.metrics.open) load();
    }

    function options() {
      const list = scopes(allItems());
      if (state.metrics.scope && !list.some((one) => one.value === state.metrics.scope)) list.unshift({ value: state.metrics.scope, label: state.metrics.scope.replace(/^(repo|org):/, '') });
      return list;
    }

    async function load(force) {
      const list = options();
      if (!state.metrics.scope && list.length) state.metrics.scope = list[0].value;
      if (!state.metrics.scope) {
        error = 'Nenhum repositório no painel ainda. Atualize a lista de PRs ou digite um repositório.';
        return render();
      }
      loading = true;
      error = undefined;
      render();
      const asked = { ...state.metrics };
      try {
        const message = await call('metrics', { scope: asked.scope, days: asked.days, staleDays: asked.staleDays, force: Boolean(force) });
        if (asked.scope !== state.metrics.scope || asked.days !== state.metrics.days || asked.staleDays !== state.metrics.staleDays) return;
        data = message.metrics;
      } catch (failure) {
        error = failure.message;
        data = undefined;
      }
      loading = false;
      render();
    }

    function change(patch) {
      Object.assign(state.metrics, patch);
      persist();
      load();
    }

    function controls() {
      const scope = h(
        'select',
        { title: 'Repositório ou organização', onChange: (event) => change({ scope: event.target.value }) },
        options().map((one) => h('option', { value: one.value }, one.label)),
      );
      scope.value = state.metrics.scope;
      const typed = h('input', {
        type: 'text',
        placeholder: 'dono/repositório',
        title: 'Outro repositório (dono/nome) ou organização (dono)',
        onKeydown: (event) => {
          if (event.key !== 'Enter') return;
          const value = event.target.value.trim();
          if (!value) return;
          change({ scope: value.includes('/') ? `repo:${value}` : `org:${value}` });
        },
      });
      const idle = h('input', {
        type: 'number',
        min: '1',
        value: String(state.metrics.staleDays),
        title: 'Dias sem atividade para contar como parada',
        onChange: (event) => change({ staleDays: Math.max(1, Math.floor(Number(event.target.value)) || 7) }),
      });
      return h(
        'div',
        { class: 'metrics-controls' },
        scope,
        typed,
        h(
          'span',
          { class: 'segmented', role: 'group', 'aria-label': 'Período' },
          PERIODS.map((days) => h('button', { class: state.metrics.days === days ? 'on' : '', onClick: () => change({ days }) }, `${days} dias`)),
        ),
        h('span', { class: 'muted' }, 'Parada há'),
        idle,
        h('span', { class: 'muted' }, 'dias'),
        h('span', { style: { flex: '1' } }),
        data && h('span', { class: 'muted', title: 'O GitHub é consultado de novo depois de 10 minutos ou ao clicar em Atualizar' }, `dados de ${new Date(data.fetchedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}${data.cached ? ' (cache)' : ''}`),
        h('button', { class: 'btn sm', disabled: loading, onClick: () => load(true) }, icon('sync'), 'Atualizar'),
      );
    }

    function tile(title, value, sub, tone) {
      return h('div', { class: 'metric-tile' }, h('div', { class: 'metric-title' }, title), h('div', { class: `metric-value ${tone ?? ''}` }, value), sub && h('div', { class: 'metric-sub muted' }, sub));
    }

    function chartBox(title, sub, svg, empty) {
      const holder = h('div', { class: 'chart-holder' });
      if (svg) holder.innerHTML = svg;
      else holder.append(h('div', { class: 'empty-row' }, empty));
      return h('div', { class: 'box metric-box' }, h('div', { class: 'box-header' }, h('span', { style: { flex: '1' } }, title), sub && h('span', { class: 'muted', style: { fontWeight: '400' } }, sub)), holder);
    }

    function staleTable(metrics) {
      return h(
        'div',
        { class: 'box metric-box' },
        h('div', { class: 'box-header' }, h('span', { style: { flex: '1' } }, `PRs abertas paradas há ${metrics.staleDays}+ dias`), h('span', { class: 'counter' }, metrics.staleTotal)),
        metrics.stale.length === 0 && h('div', { class: 'empty-row' }, 'Nenhuma PR aberta parada nesse período.'),
        metrics.stale.map((pr) =>
          h(
            'div',
            {
              class: 'box-row',
              onClick: () => {
                setOpen(false);
                select(pr.url);
              },
            },
            h('span', { class: 'lead' }, icon(pr.isDraft ? 'git-pull-request-draft' : 'git-pull-request', pr.isDraft ? 'fg-muted' : 'fg-success')),
            h('div', { class: 'main' }, h('span', { class: 'muted', style: { marginRight: '6px' } }, pr.repo.split('/')[1] ?? pr.repo), h('span', { class: 'title' }, pr.title), h('div', { class: 'sub' }, `#${pr.number} por ${pr.author} · aberta há ${pr.ageDays} d`)),
            h('div', { class: 'side' }, h('span', { class: 'fg-attention' }, icon('clock'), ` ${pr.idleDays} d sem atividade`)),
          ),
        ),
        metrics.staleTotal > metrics.stale.length && h('div', { class: 'empty-row' }, `Mais ${metrics.staleTotal - metrics.stale.length} PR(s) paradas não listadas.`),
      );
    }

    function queue(metrics) {
      const rows = metrics.pendingByPerson.map((one) => ({ label: one.isTeam ? `time ${one.login}` : one.login, value: one.count, tip: `${one.isTeam ? 'Time ' : ''}${one.login}: ${one.count} review(s) pendente(s); a PR mais antiga está aberta há ${one.oldestDays} d` }));
      const top = metrics.pendingByPerson[0];
      return chartBox(
        'Reviews pendentes por pessoa',
        top ? `mais fila: ${top.login} (${top.count})` : '',
        rows.length ? barList(rows, { title: 'Reviews pendentes por pessoa' }) : undefined,
        'Nenhuma review pendente nas PRs abertas (fora rascunhos).',
      );
    }

    function weekly(metrics) {
      const points = metrics.mergedByWeek.map((one) => ({ label: shortDate(one.week), value: one.count, tip: `${weekTip(one)}: ${one.count} PR(s) mergeada(s)` }));
      return chartBox('PRs mergeadas por semana', `${metrics.mergedTotal} no período`, points.length ? columnChart(points, { title: 'PRs mergeadas por semana' }) : undefined, 'Nada no período.');
    }

    function content(metrics) {
      const first = metrics.firstReview;
      const merge = metrics.merge;
      return [
        h(
          'div',
          { class: 'metric-tiles' },
          tile('Até a 1ª review', formatHours(first.median), `mediana · p90 ${formatHours(first.p90)} · ${first.count} PR(s)${first.waiting ? ` · ${first.waiting} ainda sem review` : ''}`),
          tile('Até o merge', formatHours(merge.median), `mediana · p90 ${formatHours(merge.p90)} · ${merge.count} PR(s)`),
          tile('Abertas paradas', String(metrics.staleTotal), `sem atividade há ${metrics.staleDays}+ dias · de ${metrics.openTotal} abertas`, metrics.staleTotal ? 'fg-attention' : ''),
          tile('Mergeadas', String(metrics.mergedTotal), `nos últimos ${metrics.days} dias`),
        ),
        h('div', { class: 'metric-charts' }, weekly(metrics), queue(metrics)),
        staleTable(metrics),
        metrics.truncated && h('div', { class: 'flash warn' }, icon('alert', 'fg-attention'), 'A busca do GitHub devolve no máximo 1.000 PRs; os números cobrem só as primeiras.'),
        h('details', { class: 'muted metric-queries' }, h('summary', {}, 'Como é medido'),
          h('p', {}, '1ª review: PRs criadas no período (fora rascunhos), da abertura até a primeira review de outra pessoa (bots não contam). Merge: PRs mergeadas no período, da abertura ao merge. Parada: PR aberta cuja última atualização é mais antiga que o limite. Fila: pedidos de review em aberto nas PRs abertas que não são rascunho.'),
          Object.values(metrics.queries ?? {}).map((query) => h('code', { style: { display: 'block' } }, query)),
        ),
      ];
    }

    function render() {
      if (!state.metrics.open) return;
      const body = [];
      if (loading && !data) body.push(h('div', { class: 'empty-row' }, h('span', { class: 'spinner' }), ' Consultando o GitHub…'));
      if (error) body.push(h('div', { class: 'flash error' }, icon('alert', 'fg-danger'), error));
      if (data) body.push(...content(data));
      el.replaceChildren(h('div', { class: 'metrics-inner', 'aria-busy': loading ? 'true' : 'false' }, h('h2', {}, 'Métricas de pull requests'), controls(), loading && data && h('div', { class: 'muted' }, h('span', { class: 'spinner' }), ' Atualizando…'), body));
    }

    setOpen(Boolean(state.metrics.open));
    if (state.metrics.open) setTimeout(() => load(), 0);

    return { el, header: () => [button], onBoard: () => state.metrics.open && !data && !loading && load() };
  }

  return { formatHours, weekTip, columnChart, barList, scopes, niceMax, esc, create };
});

(function () {
  const { h, icon, ago, time, duration, avatar, label, markdown, diffstat } = window.UI;
  const Findings = window.Findings;
  const Consensus = window.Consensus;
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() ?? {};

  const state = {
    settings: undefined,
    sections: [],
    fetchedAt: undefined,
    loading: false,
    boardError: undefined,
    filter: saved.filter ?? '',
    repo: saved.repo ?? '',
    chips: saved.chips ?? {},
    collapsed: saved.collapsed ?? [],
    selected: saved.selected,
    tab: saved.tab ?? 'conversation',
    target: saved.target,
    chatOpen: saved.chatOpen ?? false,
    filters: window.ListFilters.normalize(saved.filters),
    sort: window.ListFilters.normalizeSort(saved.sort),
    metrics: saved.metrics,
    viewer: undefined,
    chats: {},
    notifications: { items: [], unread: 0 },
    detail: undefined,
    detailLoading: false,
    detailError: undefined,
    files: {},
    filesLoading: false,
    fileOpen: new Map(),
    fileFilter: '',
    openThreads: new Set(),
    showChecks: undefined,
    showReviewers: false,
    merge: {},
    editingTitle: false,
    meta: {},
    batch: {},
    reviewed: {},
    rulesOpen: false,
    taskStages: {},
  };

  const BATCH = {
    queued: ['clock', 'fg-muted', 'Na fila'],
    preparing: ['sync', 'fg-attention', 'Lendo as regras'],
    running: ['sparkle-fill', 'fg-claude', 'Revisando'],
    waiting: ['shield-lock', 'fg-attention', 'Aguardando permissão'],
    done: ['check-circle-fill', 'fg-success', 'Revisão pronta'],
    failed: ['x-circle-fill', 'fg-danger', 'Revisão falhou'],
    canceled: ['skip', 'fg-muted', 'Cancelada'],
  };
  const BATCH_ACTIVE = ['queued', 'preparing', 'running', 'waiting'];

  function elapsed(ms) {
    const seconds = Math.round((Number(ms) || 0) / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}`;
  }

  function money(usd) {
    return `US$ ${(Number(usd) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function spent({ ms, cost }) {
    return [ms && elapsed(ms), typeof cost === 'number' && money(cost)].filter(Boolean).join(' · ');
  }

  function outdatedReviewOid(pr) {
    const entry = state.reviewed[pr.url];
    return entry?.oid && pr.headOid && entry.oid !== pr.headOid ? entry.oid : undefined;
  }

  const pending = new Map();
  let nextId = 1;

  function persist() {
    vscode.setState({ filter: state.filter, repo: state.repo, chips: state.chips, collapsed: state.collapsed, selected: state.selected, tab: state.tab, target: state.target, chatOpen: state.chatOpen, filters: state.filters, sort: state.sort, metrics: state.metrics });
  }

  function call(type, data) {
    const requestId = nextId++;
    vscode.postMessage({ type, requestId, ...data });
    return new Promise((resolve, reject) => pending.set(requestId, { resolve, reject }));
  }

  function send(type, data) {
    vscode.postMessage({ type, ...data });
  }

  function external(url) {
    return (event) => {
      event?.preventDefault();
      event?.stopPropagation();
      send('openExternal', { url });
    };
  }

  const md = (text, empty) => markdown(text, external, empty);

  const flow = window.Flow?.mount({ h, icon, ago, call, send, select, askClaude, toast, rerender: (changed) => (renderList(), state.detail && changed(state.detail) && renderDetail()) });

  const toastStack = h('div', { class: 'toast-stack' });
  document.body.append(toastStack);

  function toast(text, tone) {
    const symbol = { bad: 'alert-fill', busy: null }[tone] ?? 'check-circle-fill';
    const el = h('div', { class: `toast ${tone ?? ''}` }, symbol ? icon(symbol) : h('span', { class: 'spinner' }), h('span', {}, text));
    toastStack.append(el);
    if (tone !== 'busy') setTimeout(() => el.remove(), tone === 'bad' ? 8000 : 3500);
    return el;
  }

  const CHECK_ROLLUP = {
    SUCCESS: ['check', 'fg-success', 'Todos os checks passaram'],
    FAILURE: ['x', 'fg-danger', 'Algum check falhou'],
    ERROR: ['x', 'fg-danger', 'Algum check deu erro'],
    PENDING: ['dot-fill', 'fg-attention', 'Checks rodando'],
    EXPECTED: ['dot-fill', 'fg-attention', 'Checks esperados'],
  };

  const CHECK_STATE = {
    ok: ['check-circle-fill', 'fg-success', 'Sucesso'],
    failed: ['x-circle-fill', 'fg-danger', 'Falhou'],
    cancelled: ['stop', 'fg-muted', 'Cancelado'],
    running: ['dot-fill', 'fg-attention', 'Rodando'],
    skipped: ['skip', 'fg-muted', 'Pulado'],
  };

  const REVIEW_DECISION = {
    APPROVED: ['check', 'fg-success', 'Aprovada'],
    CHANGES_REQUESTED: ['file-diff', 'fg-danger', 'Mudanças solicitadas'],
    REVIEW_REQUIRED: ['eye', 'fg-attention', 'Review obrigatória'],
  };

  const REVIEWER_STATE = {
    APPROVED: ['check', 'fg-success', 'aprovou estas mudanças'],
    CHANGES_REQUESTED: ['file-diff', 'fg-danger', 'pediu mudanças'],
    COMMENTED: ['comment', 'fg-muted', 'revisou'],
    DISMISSED: ['x', 'fg-muted', 'teve a review descartada'],
    PENDING: ['dot-fill', 'fg-attention', 'tem uma review pendente'],
    REQUESTED: ['dot-fill', 'fg-attention', 'aguardando review'],
  };

  const MERGE_LABEL = { merge: 'Merge pull request', squash: 'Squash and merge', rebase: 'Rebase and merge' };
  const MERGE_HELP = {
    merge: 'Todos os commits desta branch entram na base por um merge commit.',
    squash: 'Os commits desta branch viram um só commit na base.',
    rebase: 'Os commits desta branch são reaplicados um a um na base.',
  };
  const READY_STATES = ['CLEAN', 'UNSTABLE', 'HAS_HOOKS'];

  function statusIcon(pair, title) {
    const [name, tone, text] = pair;
    const el = icon(name, tone);
    const wrap = h('span', { title: title ?? text, style: { display: 'inline-flex' } });
    wrap.append(el);
    return wrap;
  }

  function stateBadge(pr) {
    if (pr.merged || pr.state === 'MERGED') return h('span', { class: 'state merged' }, icon('git-merge'), 'Mergeada');
    if (pr.state === 'CLOSED') return h('span', { class: 'state closed' }, icon('git-pull-request-closed'), 'Fechada');
    if (pr.isDraft) return h('span', { class: 'state draft' }, icon('git-pull-request-draft'), 'Rascunho');
    return h('span', { class: 'state open' }, icon('git-pull-request'), 'Aberta');
  }

  function prIcon(pr) {
    if (pr.isDraft) return icon('git-pull-request-draft', 'fg-muted');
    return icon('git-pull-request', 'fg-success');
  }

  function applyTheme() {
    const look = state.settings?.appearance ?? {};
    const vsLight = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
    const theme = look.theme === 'light' || (look.theme !== 'dark' && vsLight) ? 'light' : 'dark';
    document.body.classList.toggle('gh-light', theme === 'light');
    document.body.classList.toggle('gh-dark', theme === 'dark');
    const root = document.documentElement.style;
    const set = (name, value) => (value ? root.setProperty(name, value) : root.removeProperty(name));
    set('--font', look.fontFamily);
    set('--mono', look.monoFamily);
    root.setProperty('--size', `${Number(look.fontSize) || 14}px`);
    if (look.accent) {
      document.body.style.setProperty('--accent-fg', look.accent);
      document.body.style.setProperty('--accent-emphasis', look.accent);
    } else {
      document.body.style.removeProperty('--accent-fg');
      document.body.style.removeProperty('--accent-emphasis');
    }
    document.body.classList.toggle('density-compact', look.density === 'compact');
  }

  new MutationObserver(() => applyTheme()).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  applyTheme();

  function claudeTarget() {
    return state.target ?? state.settings?.claudeTarget ?? 'chat';
  }

  function allItems() {
    return state.sections.flatMap((section) => section.items);
  }

  function visible(pr) {
    const needle = state.filter.trim().toLowerCase();
    if (needle && ![pr.repo, pr.title, pr.author, `#${pr.number}`, pr.head, pr.base, ...pr.labels.map((one) => one.name)].some((field) => field.toLowerCase().includes(needle))) return false;
    if (state.repo && pr.repo !== state.repo) return false;
    if (state.chips.hideDrafts && pr.isDraft) return false;
    if (state.chips.failing && !['FAILURE', 'ERROR'].includes(pr.checks)) return false;
    if (state.chips.conflict && !pr.hasConflict) return false;
    if (state.chips.approved && pr.review !== 'APPROVED') return false;
    if (state.chips.changes && pr.review !== 'CHANGES_REQUESTED') return false;
    return filterBar.matches(pr);
  }

  const app = h('div', { class: 'app' });
  const listEl = h('div', { class: 'list' });
  const detailEl = h('div', { class: 'detail' });
  const chatEl = h('div', { class: 'chat' });
  const layoutEl = h('div', { class: 'layout' }, listEl, detailEl, chatEl);
  const statusEl = h('span', { class: 'status' });
  const bellEl = h('button', { class: 'btn sm bell', title: 'Notificações de PR do GitHub', onClick: (event) => openBell(event.currentTarget) });
  const chipsEl = h('span', { class: 'segmented' });
  const repoSelect = h('select', {
    title: 'Repositório',
    onChange: (event) => {
      state.repo = event.target.value;
      persist();
      renderList();
    },
  });

  function buildHeader() {
    const search = h('input', {
      type: 'search',
      id: 'search',
      placeholder: 'Filtrar por repo, título, autor, #nº, branch ou label',
      value: state.filter,
      onInput: (event) => {
        state.filter = event.target.value;
        persist();
        renderList();
      },
    });
    return h(
      'div',
      { class: 'header' },
      h('span', { class: 'brand' }, icon('git-pull-request'), 'Pull requests'),
      h('span', { class: 'searchbox' }, icon('search'), search),
      repoSelect,
      chipsEl,
      filterBar.header(),
      bulk.header(),
      h('span', { style: { flex: '1' } }),
      metrics.header(),
      statusEl,
      bellEl,
      flow?.headerButton(),
      h('button', { class: 'btn sm', title: 'Atualizar (r)', onClick: () => refresh() }, icon('sync'), 'Atualizar'),
      h('button', { class: 'btn sm', title: 'Configurar', onClick: () => openSettings() }, icon('gear'), 'Configurar'),
    );
  }

  function renderChips() {
    const defs = [
      ['failing', 'x', 'CI vermelho'],
      ['conflict', 'alert', 'Conflito'],
      ['changes', 'file-diff', 'Mudanças pedidas'],
      ['approved', 'check', 'Aprovadas'],
      ['hideDrafts', 'git-pull-request-draft', 'Sem rascunhos'],
    ];
    chipsEl.replaceChildren(
      ...defs.map(([key, symbol, text]) =>
        h(
          'button',
          {
            class: state.chips[key] ? 'on' : '',
            onClick: () => {
              state.chips[key] = !state.chips[key];
              persist();
              renderChips();
              renderList();
            },
          },
          icon(symbol),
          text,
        ),
      ),
    );
  }

  function renderRepoSelect() {
    const repos = [...new Set(allItems().map((pr) => pr.repo))].sort();
    repoSelect.replaceChildren(h('option', { value: '' }, 'Todos os repositórios'), ...repos.map((repo) => h('option', { value: repo }, repo)));
    repoSelect.value = repos.includes(state.repo) ? state.repo : '';
  }

  const REASON_ICON = { review_requested: 'eye', mention: 'comment', team_mention: 'people', comment: 'comment-discussion', author: 'git-pull-request', ci_activity: 'workflow', state_change: 'git-merge', assign: 'person', approval_requested: 'check' };

  function renderBell() {
    const unread = state.notifications.unread;
    bellEl.replaceChildren(icon('bell'), unread ? h('span', { class: 'counter bell-count' }, unread) : '');
    bellEl.classList.toggle('has-unread', unread > 0);
  }

  function openBell(anchor) {
    const data = state.notifications;
    const list = h(
      'div',
      { class: 'popover-list' },
      data.error && h('div', { class: 'empty-row fg-danger' }, data.error),
      !data.error && data.items.length === 0 && h('div', { class: 'empty-row' }, 'Nenhuma notificação de PR.'),
      data.items.map((item) =>
        h(
          'div',
          {
            class: `popover-item notif${item.unread ? ' unread' : ''}`,
            onClick: () => {
              closePopover();
              if (item.unread) send('notifRead', { id: item.id });
              if (item.isPull) select(item.url);
              else send('openExternal', { url: item.url });
            },
          },
          h('span', { class: 'check-slot' }, icon(REASON_ICON[item.reason] ?? 'bell', item.unread ? 'fg-accent' : 'fg-muted')),
          h('span', { class: 'info' }, h('strong', {}, item.title), h('small', {}, `${item.reasonLabel} · ${item.repo} · ${ago(item.updatedAt)}`)),
          item.unread && h('span', { class: 'unread-dot', title: 'Não lida' }),
        ),
      ),
    );
    openPopover(
      anchor,
      h(
        'div',
        { class: 'popover', style: { width: '420px' } },
        h(
          'div',
          { class: 'popover-head' },
          'Notificações de PR',
          h('button', { class: 'btn xs invisible', onClick: () => send('notifRefresh') }, icon('sync')),
          data.unread > 0 && h('button', { class: 'btn xs invisible', onClick: () => (send('notifReadAll'), closePopover()) }, 'Marcar todas como lidas'),
        ),
        list,
        h('div', { class: 'popover-foot muted' }, 'Avisos no VS Code e no Windows; no celular pelo app do Claude ou do GitHub.'),
      ),
    );
  }

  function renderStatus() {
    if (state.loading) statusEl.replaceChildren(h('span', { class: 'spinner' }), 'buscando…');
    else if (state.fetchedAt) statusEl.replaceChildren(`atualizado ${ago(new Date(state.fetchedAt).toISOString())}`);
    else statusEl.replaceChildren();
  }

  function reviewSummary(pr) {
    if (pr.isDraft) return h('span', {}, 'Rascunho');
    const decision = REVIEW_DECISION[pr.review];
    if (!decision) return undefined;
    return h('span', { class: decision[1] }, decision[2]);
  }

  function batchBadge(pr) {
    const item = state.batch[pr.url];
    const look = item && BATCH[item.status];
    if (!look) return undefined;
    return h(
      'span',
      {
        class: `batch-badge ${look[1]}`,
        title: [item.error ?? (item.status === 'done' ? 'Abra a PR para ler a revisão no chat' : look[2]), item.command && `Comando: ${item.command.split(' ')[0]}`, item.engines && item.engines !== 'Claude' && `Revisão: ${item.engines}`, spent(item) && `Tempo e custo: ${spent(item)}`, item.note].filter(Boolean).join('\n'),
        onClick: (event) => {
          event.stopPropagation();
          state.chatOpen = true;
          persist();
          select(pr.url);
        },
      },
      item.status === 'running' || item.status === 'preparing' ? h('span', { class: 'spinner' }) : icon(look[0]),
      ` ${look[2]}`,
      item.status === 'done' && item.verdict ? ` · sugere ${DECISION[item.verdict].short}` : '',
      typeof item.cost === 'number' ? h('span', { class: 'muted', style: { whiteSpace: 'nowrap' } }, `· ${money(item.cost)}`) : '',
    );
  }

  function changedBadge(pr) {
    const old = outdatedReviewOid(pr);
    if (!old || BATCH_ACTIVE.includes(state.batch[pr.url]?.status)) return undefined;
    return h('span', { class: 'fg-attention', title: `O Claude revisou o commit ${old.slice(0, 7)}; o head agora é ${pr.headOid.slice(0, 7)}` }, icon('git-commit'), ' Mudou desde a revisão do Claude');
  }

  function chatBusyBadge(pr) {
    if (!state.chats[pr.url]?.busy || BATCH_ACTIVE.includes(state.batch[pr.url]?.status)) return undefined;
    return h('span', { class: 'fg-claude', title: 'O Claude está trabalhando no chat desta PR' }, h('span', { class: 'spinner' }), ' Claude trabalhando');
  }

  function batchModal(section, items) {
    const open = items.filter((pr) => !BATCH_ACTIVE.includes(state.batch[pr.url]?.status));
    if (!open.length) return toast('Todas as PRs desta seção já estão na fila.');
    const checks = new Map();
    const concurrency = h(
      'select',
      {},
      [1, 2, 3, 4].map((value) => h('option', { value }, `${value} por vez`)),
    );
    concurrency.value = String(state.settings?.batchConcurrency ?? 2);
    const command = h(
      'select',
      { title: 'Skill ou comando de review usado em todas as PRs marcadas; quando o repositório não tiver, vale o padrão dele' },
      batchCommandOptions().map(([value, text]) => h('option', { value }, text)),
    );
    const engines = Consensus.engineSelect(state.settings?.reviewEngines);
    const list = h(
      'div',
      { class: 'batch-list' },
      open.map((pr) => {
        const box = h('input', { type: 'checkbox' });
        box.checked = !pr.isDraft && state.batch[pr.url]?.status !== 'done';
        checks.set(pr.url, box);
        const already = state.batch[pr.url]?.status === 'done' ? ' · já revisada neste lote' : '';
        return h(
          'label',
          { class: 'batch-pick' },
          box,
          prIcon(pr),
          h('span', { class: 'info' }, h('strong', {}, pr.title), h('small', {}, `${pr.repo} #${pr.number} · ${pr.base} ← ${pr.head}${pr.isDraft ? ' · rascunho' : ''}${already}`)),
        );
      }),
    );
    const all = h('button', { class: 'btn xs', onClick: () => checks.forEach((box) => (box.checked = true)) }, 'Marcar todas');
    const none = h('button', { class: 'btn xs', onClick: () => checks.forEach((box) => (box.checked = false)) }, 'Desmarcar todas');
    openModal({
      title: `Revisar em lote — ${section.title}`,
      wide: true,
      body: h(
        'div',
        { class: 'modal-body' },
        h('p', { class: 'muted' }, 'Cada PR é revisada no chat dela, na pasta do repositório, com o comando de review do repositório e as regras e o contexto de domínio lidos da branch base. Nada é postado no GitHub.'),
        h('div', { class: 'row', style: { gap: '8px', marginBottom: '8px', alignItems: 'center' } }, all, none, h('span', { style: { flex: '1' } }), h('span', { class: 'muted' }, 'Revisor'), engines, h('span', { class: 'muted' }, 'Review com'), command, h('span', { class: 'muted' }, 'Simultâneas'), concurrency),
        list,
      ),
      footer: [
        h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'),
        h(
          'button',
          {
            class: 'btn claude solid',
            onClick: async () => {
              const prs = open.filter((pr) => checks.get(pr.url).checked).map(prRef);
              if (!prs.length) return toast('Marque ao menos uma PR.');
              closeModal();
              const chosen = Number(concurrency.value);
              if ((state.settings?.batchConcurrency ?? 2) !== chosen) {
                state.settings = { ...state.settings, batchConcurrency: chosen };
                await call('saveSettings', { settings: { batchConcurrency: chosen } });
              }
              await call('batchStart', { prs, command: command.value || undefined, engines: engines.value.split(',') });
              toast(`${prs.length} PR(s) na fila de revisão.`);
            },
          },
          icon('sparkle-fill'),
          'Revisar as marcadas',
        ),
      ],
    });
  }

  function batchBanner() {
    const items = Object.values(state.batch);
    if (!items.length) return undefined;
    const active = items.filter((item) => BATCH_ACTIVE.includes(item.status)).length;
    const done = items.filter((item) => item.status === 'done').length;
    const failed = items.filter((item) => item.status === 'failed').length;
    const waiting = items.filter((item) => item.status === 'waiting').length;
    const counted = items.filter((item) => item.status !== 'canceled').length;
    const text = active
      ? `Revisão em lote: ${done + failed} de ${counted} concluídas`
      : `Revisão em lote concluída: ${done} pronta(s)${failed ? `, ${failed} com falha` : ''}`;
    const measured = items.filter((item) => typeof item.cost === 'number' || item.ms);
    const cost = measured.reduce((sum, item) => sum + (Number(item.cost) || 0), 0);
    const ms = measured.reduce((sum, item) => sum + (Number(item.ms) || 0), 0);
    const totals = measured.length
      ? h('small', { class: 'muted', style: { display: 'block' }, title: 'Custo somado das revisões e tempo somado do Claude em cada uma' }, `${measured.length} ${measured.length === 1 ? 'revisão' : 'revisões'} · ${money(cost)} · ${elapsed(ms)}`)
      : undefined;
    return h(
      'div',
      { class: `flash ${failed && !active ? 'warn' : 'info'} batch-banner` },
      active ? h('span', { class: 'spinner' }) : icon(failed ? 'alert' : 'check-circle-fill'),
      h('span', { style: { flex: '1' } }, text, waiting ? ` · ${waiting} aguardando a sua permissão` : '', totals),
      active > 0 && h('button', { class: 'btn xs', onClick: () => send('batchStop') }, icon('stop'), 'Parar a fila'),
    );
  }

  function taskTip(task, found) {
    if (found?.error) return `Abrir ${task.code} no navegador · etapa indisponível: ${found.error}`;
    return found?.title ? `Abrir ${task.code} no navegador — ${found.title}` : `Abrir ${task.code} no navegador`;
  }

  function taskChip(task) {
    const found = state.taskStages[task.code];
    return h(
      'a',
      { class: 'task-link', href: task.url, 'data-task': task.code, title: taskTip(task, found), onClick: external(task.url) },
      icon('link-external'),
      h('span', { class: 'task-code' }, task.code),
      found?.stage && h('span', { class: 'task-stage' }, `· ${found.stage}`),
    );
  }

  function taskChips(pr) {
    return (pr.tasks ?? []).map(taskChip);
  }

  function refreshTaskChips() {
    for (const el of document.querySelectorAll('a.task-link[data-task]')) {
      el.replaceWith(taskChip({ code: el.getAttribute('data-task'), url: el.getAttribute('href') }));
    }
  }

  function row(pr) {
    const people = [...pr.reviewers, ...pr.requested.filter((one) => !one.isTeam && !pr.reviewers.some((r) => r.login === one.login))].slice(0, 4);
    return h(
      'div',
      { class: `box-row${state.selected === pr.url ? ' selected' : ''}${bulk.isPicked(pr) ? ' picked' : ''}`, onClick: () => select(pr.url) },
      h('span', { class: 'lead' }, bulk.checkbox(pr), prIcon(pr)),
      h(
        'div',
        { class: 'main' },
        h('span', { class: 'muted', style: { marginRight: '6px' } }, pr.repo),
        h('span', { class: 'title' }, pr.title),
        h('span', { class: 'labels' }, pr.labels.slice(0, 4).map((one) => label(one))),
        h(
          'div',
          { class: 'sub' },
          h('span', {}, `#${pr.number} aberta `, time(pr.createdAt), ` por ${pr.author}`),
          pr.tasks?.length > 0 && h('span', {}, '•'),
          taskChips(pr),
          reviewSummary(pr) && h('span', {}, '•'),
          reviewSummary(pr),
          pr.hasConflict && h('span', {}, '•'),
          pr.hasConflict && h('span', { class: 'fg-danger' }, icon('alert'), ' Conflito'),
          batchBadge(pr),
          chatBusyBadge(pr),
          changedBadge(pr),
          flow?.rowBadges(pr),
        ),
        h('div', { class: 'sub' }, h('span', { class: 'branch' }, pr.base), h('span', {}, '←'), h('span', { class: 'branch', title: pr.head }, pr.head)),
      ),
      h(
        'div',
        { class: 'side' },
        h(
          'span',
          { class: 'icons' },
          CHECK_ROLLUP[pr.checks] && statusIcon(CHECK_ROLLUP[pr.checks]),
          people.length > 0 && h('span', { class: 'avatar-stack' }, people.map((one) => avatar(one.avatar, 20, one.login))),
          pr.comments > 0 && h('span', { title: `${pr.comments} comentário(s)` }, icon('comment'), ` ${pr.comments}`),
        ),
        diffstat(pr.additions, pr.deletions),
      ),
      h(
        'span',
        { class: 'quick' },
        h(
          'button',
          {
            class: 'btn xs claude solid',
            title: 'Revisar com Claude',
            onClick: (event) => {
              event.stopPropagation();
              askClaude('review', pr);
            },
          },
          icon('sparkle-fill'),
          'Revisar',
        ),
      ),
    );
  }

  function renderList() {
    renderRepoSelect();
    const nodes = [];
    if (state.boardError) nodes.push(h('div', { class: 'flash error' }, icon('alert', 'fg-danger'), state.boardError));
    const banner = batchBanner();
    if (banner) nodes.push(banner);
    nodes.push(...[filterBar.activeBar(), bulk.bar()].filter(Boolean));
    if (!state.sections.length && !state.loading) nodes.push(h('div', { class: 'flash warn' }, 'Nenhuma fonte configurada. Use Configurar › Fontes.'));
    for (const section of state.sections) {
      const items = filterBar.sort(section.items.filter(visible));
      const isCollapsed = state.collapsed.includes(section.id);
      nodes.push(
        h(
          'div',
          { class: `box${isCollapsed ? ' collapsed' : ''}` },
          h(
            'div',
            {
              class: 'box-header toggle',
              onClick: () => {
                state.collapsed = isCollapsed ? state.collapsed.filter((id) => id !== section.id) : [...state.collapsed, section.id];
                persist();
                renderList();
              },
            },
            icon(isCollapsed ? 'chevron-right' : 'chevron-down'),
            h('span', { style: { flex: '1' } }, section.title),
            items.length > 0 &&
              h(
                'button',
                {
                  class: 'btn xs claude',
                  title: 'Revisar com o Claude as PRs desta seção, numa fila em segundo plano',
                  onClick: (event) => {
                    event.stopPropagation();
                    batchModal(section, items);
                  },
                },
                icon('sparkle-fill'),
                'Revisar em lote',
              ),
            h('span', { class: 'counter' }, items.length),
          ),
          !isCollapsed && section.error && h('div', { class: 'empty-row fg-danger' }, section.error),
          !isCollapsed && !section.error && items.length === 0 && h('div', { class: 'empty-row' }, 'Nenhuma pull request aqui.'),
          !isCollapsed && items.map(row),
        ),
      );
    }
    listEl.replaceChildren(...nodes);
  }

  async function select(url) {
    if (state.selected !== url) {
      state.files = {};
      state.fileOpen = new Map();
      state.openThreads = new Set();
      state.showChecks = undefined;
      state.showReviewers = false;
      state.merge = {};
      state.editingTitle = false;
      state.fileFilter = '';
    }
    state.selected = url;
    state.detail = undefined;
    state.detailError = undefined;
    persist();
    markBatchSeen(url);
    renderList();
    detailEl.scrollTop = 0;
    loadChat();
    await loadDetail();
  }

  async function loadDetail() {
    if (!state.selected) return renderDetail();
    const url = state.selected;
    state.detailLoading = true;
    renderDetail();
    try {
      const { detail } = await call('detail', { url });
      if (state.selected !== url) return;
      state.detail = detail;
      state.detailError = undefined;
    } catch (error) {
      state.detailError = error.message;
    }
    state.detailLoading = false;
    renderDetail();
    if (state.chatOpen && state.detail && !chatFor(url).loaded) loadChat();
    else renderChat();
    if (state.tab === 'files') loadFiles();
  }

  async function loadFiles(force) {
    const pr = state.detail;
    if (!pr || (state.files[pr.url] && !force) || state.filesLoading) return;
    state.filesLoading = true;
    renderDetail();
    try {
      const { files } = await call('files', { url: pr.url, nameWithOwner: pr.nameWithOwner, number: pr.number });
      state.files[pr.url] = files;
    } catch (error) {
      toast(`Falha ao carregar os arquivos: ${error.message}`, 'bad');
    }
    state.filesLoading = false;
    renderDetail();
  }

  function ensureMeta(nameWithOwner) {
    if (!state.meta[nameWithOwner]) {
      state.meta[nameWithOwner] = call('repoMeta', { nameWithOwner })
        .then((message) => message.meta)
        .catch((error) => {
          delete state.meta[nameWithOwner];
          throw error;
        });
    }
    return state.meta[nameWithOwner];
  }

  async function act(kind, payload, done, options) {
    const pr = state.detail;
    const busy = toast(options?.busyText ?? 'Enviando ao GitHub…', 'busy');
    try {
      await call('action', { kind, payload: { url: pr.url, nameWithOwner: pr.nameWithOwner, number: pr.number, ...payload } });
      busy.remove();
      if (done) toast(done);
      closeModal();
      closePopover();
      if (options?.keepFiles !== true) state.files[pr.url] = undefined;
      if (options?.noReload) return true;
      await Promise.all([loadDetail(), refresh(true)]);
      return true;
    } catch (error) {
      busy.remove();
      toast(`O GitHub recusou: ${error.message}`, 'bad');
      return false;
    }
  }

  function prRef(pr) {
    return { url: pr.url, number: pr.number, title: pr.title, repo: pr.repo, nameWithOwner: pr.nameWithOwner, author: pr.author, base: pr.base, head: pr.head, headOid: pr.headOid, reviewedOid: state.reviewed[pr.url]?.oid };
  }

  function markBatchSeen(url) {
    const item = state.batch[url];
    if (item?.status === 'done' && !item.seen) send('batchSeen', { url });
  }

  let modalEl;

  function openModal({ title, body, footer, wide, headExtra }) {
    closeModal();
    const dialog = h(
      'div',
      { class: `modal${wide ? ' wide' : ''}`, role: 'dialog' },
      h('div', { class: 'modal-head' }, h('h2', {}, title), headExtra, h('button', { class: 'btn sm invisible icon-only', title: 'Fechar', onClick: closeModal }, icon('x'))),
      body,
      footer && h('div', { class: 'modal-foot' }, footer),
    );
    modalEl = h(
      'div',
      {
        class: 'modal-back',
        onMousedown: (event) => {
          if (event.target === modalEl) closeModal();
        },
      },
      dialog,
    );
    document.body.append(modalEl);
    return dialog;
  }

  function closeModal() {
    modalEl?.remove();
    modalEl = undefined;
  }

  function confirmModal({ title, text, confirmLabel, tone, withBody, bodyRequired, bodyLabel, extra, onConfirm }) {
    const area = withBody ? h('textarea', { rows: 5, placeholder: bodyRequired ? 'Obrigatório' : 'Opcional' }) : undefined;
    const go = () => {
      if (bodyRequired && !area.value.trim()) {
        area.focus();
        return;
      }
      onConfirm(area?.value.trim() ?? '');
    };
    openModal({
      title,
      body: h('div', { class: 'modal-body' }, text && h('p', {}, text), extra, area && h('div', { class: 'field' }, h('label', {}, bodyLabel ?? 'Comentário'), area)),
      footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), h('button', { class: `btn ${tone ?? 'primary'}`, onClick: go }, confirmLabel)],
    });
    area?.focus();
  }

  async function askClaude(kind, pr, question) {
    const ref = prRef(pr);
    const review = kind === 'review' || kind === 'delta';
    const engines = kind === 'review' ? Consensus.engines(state.settings?.reviewEngines) : undefined;
    if (engines && !engines.includes('claude')) return chatSend(pr, 'Revisão pelo Codex', true, engines);
    if (state.settings?.claudeConfirm === false && kind !== 'ask') {
      if (claudeTarget() === 'chat') {
        const preview = await call('previewPrompt', { kind, pr: ref, question });
        chatSend(pr, preview.prompt, review, engines);
        return;
      }
      send('claude', { kind, pr: ref, question, target: claudeTarget() });
      toast('Enviado ao Claude.');
      return;
    }
    let text = '';
    try {
      text = (await call('previewPrompt', { kind, pr: ref, question })).prompt;
    } catch (error) {
      toast(error.message, 'bad');
      return;
    }
    const area = h('textarea', { rows: 9, value: text, style: { fontFamily: 'var(--mono)', fontSize: '12px' } });
    let target = claudeTarget();
    const seg = h('span', { class: 'segmented' });
    const drawSeg = () =>
      seg.replaceChildren(
        ...[
          ['chat', 'comment-discussion', 'Chat aqui no painel'],
          ['panel', 'sparkle-fill', 'Painel do Claude Code'],
          ['terminal', 'terminal', 'Terminal na pasta do repositório'],
        ].map(([value, symbol, text]) =>
          h(
            'button',
            {
              class: target === value ? 'on' : '',
              onClick: () => {
                target = value;
                drawSeg();
              },
            },
            icon(symbol),
            text,
          ),
        ),
      );
    drawSeg();
    const submit = () => {
      if (target === 'chat') {
        state.target = target;
        persist();
        closeModal();
        chatSend(pr, area.value, review, engines);
        return;
      }
      send('claude', { kind, pr: ref, prompt: area.value, target });
      state.target = target;
      persist();
      closeModal();
      const codexNote = Consensus.usesCodex(engines) ? ' O Codex só revisa no chat do painel, então ficou de fora.' : '';
      toast(`${target === 'panel' ? 'Pedido aberto no Claude Code: confira e dê Enter.' : 'Claude iniciado no terminal.'}${codexNote}`);
    };
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) submit();
    });
    openModal({
      title: `Enviar ao Claude · ${pr.repo} #${pr.number}`,
      wide: true,
      body: h(
        'div',
        { class: 'modal-body' },
        h('div', { class: 'field' }, h('label', {}, 'Pedido'), area, h('small', {}, 'Edite à vontade. O contexto extra das configurações já está incluído. Ctrl+Enter envia.')),
        h('div', { class: 'field' }, h('label', {}, 'Onde abrir'), seg),
      ),
      footer: [
        h('button', { class: 'btn invisible left', onClick: () => send('copy', { text: area.value }) }, icon('copy'), 'Copiar'),
        h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'),
        h('button', { class: 'btn claude solid', onClick: submit }, icon('sparkle-fill'), 'Enviar ao Claude'),
      ],
    });
    area.focus();
  }

  function askQuestion(pr) {
    const area = h('textarea', { rows: 4, placeholder: 'O que você quer saber sobre esta PR?' });
    const go = () => {
      if (!area.value.trim()) return;
      closeModal();
      askClaude('ask', pr, area.value.trim());
    };
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) go();
    });
    openModal({
      title: `Perguntar ao Claude · ${pr.repo} #${pr.number}`,
      body: h('div', { class: 'modal-body' }, area),
      footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), h('button', { class: 'btn claude solid', onClick: go }, icon('sparkle-fill'), 'Continuar')],
    });
    area.focus();
  }

  let popoverEl;
  let popoverClose;

  function openPopover(anchor, content, onClose) {
    closePopover();
    popoverEl = content;
    popoverClose = onClose;
    document.body.append(popoverEl);
    const rect = anchor.getBoundingClientRect();
    const width = popoverEl.offsetWidth;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const below = rect.bottom + 4;
    popoverEl.style.left = `${left}px`;
    if (below + popoverEl.offsetHeight > window.innerHeight - 8 && rect.top > popoverEl.offsetHeight) popoverEl.style.top = `${rect.top - popoverEl.offsetHeight - 4}px`;
    else popoverEl.style.top = `${below}px`;
    setTimeout(() => popoverEl?.querySelector('input,textarea')?.focus(), 0);
  }

  function closePopover() {
    if (!popoverEl) return;
    const handler = popoverClose;
    popoverEl.remove();
    popoverEl = undefined;
    popoverClose = undefined;
    handler?.();
  }

  document.addEventListener('mousedown', (event) => {
    if (popoverEl && !popoverEl.contains(event.target)) closePopover();
  });

  function picker(anchor, { title, items, selected, multi, custom, onApply, loading }) {
    const chosen = new Set(selected);
    const initial = new Set(selected);
    const filterInput = h('input', { type: 'text', placeholder: custom ? 'Filtrar ou digitar' : 'Filtrar' });
    const list = h('div', { class: 'popover-list' });
    const draw = () => {
      const needle = filterInput.value.trim().toLowerCase();
      const shown = items.filter((item) => !needle || `${item.value} ${item.label} ${item.sub ?? ''}`.toLowerCase().includes(needle));
      const nodes = shown.slice(0, 200).map((item) =>
        h(
          'div',
          {
            class: 'popover-item',
            onClick: () => {
              if (!multi) {
                onApply(new Set([item.value]), initial);
                closePopover();
                return;
              }
              if (chosen.has(item.value)) chosen.delete(item.value);
              else chosen.add(item.value);
              draw();
            },
          },
          h('span', { class: 'check-slot' }, chosen.has(item.value) && icon('check')),
          item.color !== undefined && h('span', { class: 'swatch', style: { background: `#${item.color}` } }),
          item.avatar !== undefined && avatar(item.avatar, 20, item.value),
          h('span', { class: 'info' }, h('strong', {}, item.label), item.sub && h('small', {}, item.sub)),
        ),
      );
      if (custom && needle && !items.some((item) => item.value.toLowerCase() === needle)) {
        nodes.push(
          h(
            'div',
            {
              class: 'popover-item',
              onClick: () => {
                chosen.add(filterInput.value.trim().replace(/^@/, ''));
                filterInput.value = '';
                draw();
              },
            },
            h('span', { class: 'check-slot' }, icon('plus')),
            h('span', { class: 'info' }, h('strong', {}, `Adicionar “${filterInput.value.trim()}”`), h('small', {}, 'login ou org/time')),
          ),
        );
      }
      if (!nodes.length) nodes.push(h('div', { class: 'empty-row' }, loading ? 'Carregando…' : 'Nada encontrado.'));
      list.replaceChildren(...nodes);
    };
    filterInput.addEventListener('input', draw);
    filterInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closePopover();
    });
    draw();
    const content = h('div', { class: 'popover' }, h('div', { class: 'popover-head' }, title), h('div', { class: 'popover-filter' }, filterInput), list, multi && h('div', { class: 'popover-foot muted' }, 'Aplica ao fechar'));
    openPopover(anchor, content, () => {
      if (!multi) return;
      const changed = chosen.size !== initial.size || [...chosen].some((value) => !initial.has(value));
      if (changed) onApply(chosen, initial);
    });
  }

  async function metaPicker(anchor, kind, pr) {
    let meta;
    try {
      meta = await ensureMeta(pr.nameWithOwner);
    } catch (error) {
      toast(`Falha ao listar opções do repositório: ${error.message}`, 'bad');
      return;
    }
    const diff = (chosen, initial) => ({ add: [...chosen].filter((one) => !initial.has(one)), remove: [...initial].filter((one) => !chosen.has(one)) });
    const users = meta.users.map((one) => ({ value: one.login, label: one.login, sub: one.name, avatar: one.avatar }));
    if (kind === 'reviewers') {
      picker(anchor, {
        title: 'Pedir review de',
        items: users.filter((one) => one.value !== pr.author),
        selected: pr.requested.map((one) => one.login),
        multi: true,
        custom: true,
        onApply: (chosen, initial) => {
          const { add, remove } = diff(chosen, initial);
          act('editMany', { addReviewers: add, removeReviewers: remove }, 'Revisores atualizados.');
        },
      });
    } else if (kind === 'assignees') {
      picker(anchor, {
        title: 'Atribuir a',
        items: users,
        selected: pr.assignees.map((one) => one.login),
        multi: true,
        onApply: (chosen, initial) => {
          const { add, remove } = diff(chosen, initial);
          act('editMany', { addAssignees: add, removeAssignees: remove }, 'Responsáveis atualizados.');
        },
      });
    } else if (kind === 'labels') {
      picker(anchor, {
        title: 'Aplicar labels',
        items: meta.labels.map((one) => ({ value: one.name, label: one.name, sub: one.description, color: one.color })),
        selected: pr.labels.map((one) => one.name),
        multi: true,
        onApply: (chosen, initial) => {
          const { add, remove } = diff(chosen, initial);
          act('editMany', { addLabels: add, removeLabels: remove }, 'Labels atualizadas.');
        },
      });
    } else if (kind === 'milestone') {
      picker(anchor, {
        title: 'Definir milestone',
        items: [{ value: '', label: 'Sem milestone' }, ...meta.milestones.map((one) => ({ value: one.title, label: one.title }))],
        selected: [pr.milestone?.title ?? ''],
        onApply: (chosen) => {
          const [title] = [...chosen];
          if (title) act('setMilestone', { title }, `Milestone “${title}” definido.`);
          else act('removeMilestone', {}, 'Milestone removido.');
        },
      });
    } else if (kind === 'base') {
      picker(anchor, {
        title: 'Mudar a branch base',
        items: meta.branches.filter((one) => one !== pr.head).map((one) => ({ value: one, label: one })),
        selected: [pr.base],
        onApply: (chosen) => {
          const [base] = [...chosen];
          if (base && base !== pr.base) {
            confirmModal({
              title: 'Mudar a branch base?',
              text: `A PR passa a mirar ${base} em vez de ${pr.base}. O diff e os checks são recalculados.`,
              confirmLabel: 'Mudar a base',
              onConfirm: () => act('changeBase', { base }, `Base alterada para ${base}.`),
            });
          }
        },
      });
    }
  }

  function writer({ value, placeholder, rows, onKeySubmit }) {
    const area = h('textarea', { placeholder: placeholder ?? 'Deixe um comentário', value: value ?? '', rows: rows ?? 5 });
    const preview = h('div', { class: 'preview' });
    let mode = 'write';
    const tabs = h('div', { class: 'write-tabs' });
    const body = h('div', { class: 'write-body' }, area);
    const draw = () => {
      tabs.replaceChildren(
        h(
          'button',
          {
            class: mode === 'write' ? 'on' : '',
            onClick: () => {
              mode = 'write';
              draw();
            },
          },
          'Escrever',
        ),
        h(
          'button',
          {
            class: mode === 'preview' ? 'on' : '',
            onClick: () => {
              mode = 'preview';
              draw();
            },
          },
          'Visualizar',
        ),
      );
      if (mode === 'write') body.replaceChildren(area);
      else {
        preview.replaceChildren(md(area.value, 'Nada para visualizar.'));
        body.replaceChildren(preview);
      }
    };
    draw();
    if (onKeySubmit) {
      area.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) onKeySubmit();
      });
    }
    return { tabs, body, area };
  }

  function editInPlace(container, { value, onSave }) {
    const { tabs, body, area } = writer({ value, rows: 8 });
    const original = [...container.childNodes];
    const cancel = () => container.replaceChildren(...original);
    container.replaceChildren(
      h(
        'div',
        { class: 'editor' },
        tabs,
        body,
        h(
          'div',
          { class: 'write-foot' },
          h('button', { class: 'btn sm', onClick: cancel }, 'Cancelar'),
          h(
            'button',
            {
              class: 'btn sm primary',
              onClick: async () => {
                const ok = await onSave(area.value);
                if (!ok) return;
              },
            },
            'Salvar',
          ),
        ),
      ),
    );
    area.focus();
  }

  function commentBox({ who, at, body, badge, self, url, tools, emptyText, editable, onSave, onDelete }) {
    const bodyEl = h('div', { class: 'comment-body' }, md(body, emptyText ?? 'Sem texto.'));
    return h(
      'div',
      { class: 'comment-wrap' },
      avatar(who.avatar, 40, who.login),
      h(
        'div',
        { class: `comment${self ? ' self' : ''}` },
        h(
          'div',
          { class: 'comment-header' },
          h('strong', {}, who.login),
          h('span', {}, 'comentou '),
          url ? h('a', { href: '#', class: 'muted', onClick: external(url) }, time(at)) : time(at),
          badge && h('span', { class: 'badge' }, badge),
          h(
            'span',
            { class: 'comment-tools' },
            tools,
            editable && h('button', { class: 'btn xs invisible icon-only', title: 'Editar', onClick: () => editInPlace(bodyEl, { value: body, onSave }) }, icon('pencil')),
            onDelete && h('button', { class: 'btn xs invisible icon-only', title: 'Excluir', onClick: onDelete }, icon('trash')),
          ),
        ),
        bodyEl,
      ),
    );
  }

  function hunkView(hunk) {
    const lines = (hunk ?? '').split('\n');
    const tail = lines.slice(-5);
    return h(
      'div',
      { class: 'thread-hunk' },
      tail.map((line) => {
        let tone = '';
        if (line.startsWith('@@')) tone = 'hunk';
        else if (line.startsWith('+')) tone = 'add';
        else if (line.startsWith('-')) tone = 'del';
        return h('div', { class: tone }, line || ' ');
      }),
    );
  }

  function threadView(thread, pr, { showHunk, inFile } = {}) {
    const viewer = pr.viewer.login;
    const isOpen = !thread.resolved || state.openThreads.has(thread.id);
    const toggle = () => {
      if (state.openThreads.has(thread.id)) state.openThreads.delete(thread.id);
      else state.openThreads.add(thread.id);
      el.replaceWith(threadView(thread, pr, { showHunk, inFile }));
    };
    const first = thread.comments[0];
    const head = h(
      'div',
      { class: 'thread-head' },
      !inFile && h('span', { class: 'path', title: thread.path }, `${thread.path}${thread.line ? `:${thread.line}` : ''}`),
      inFile && h('span', { class: 'path muted' }, `${thread.comments.length} comentário(s)`),
      thread.outdated && h('span', { class: 'pill-badge attention' }, 'Desatualizado'),
      thread.resolved && h('span', { class: 'pill-badge done' }, icon('check'), `Resolvida${thread.resolvedBy ? ` por ${thread.resolvedBy}` : ''}`),
      thread.resolved && h('button', { class: 'btn xs invisible', onClick: toggle }, isOpen ? 'Ocultar' : 'Mostrar'),
    );
    const el = h('div', { class: `thread${isOpen ? '' : ' collapsed'}` }, head);
    if (!isOpen) return el;
    if (showHunk && first?.hunk) el.append(hunkView(first.hunk));
    for (const comment of thread.comments) {
      const mine = comment.login === viewer;
      const bodyEl = h('div', {}, md(comment.body));
      el.append(
        h(
          'div',
          { class: 'thread-comment' },
          avatar(comment.avatar, 24, comment.login),
          h(
            'div',
            { class: 'content' },
            h(
              'div',
              { class: 'who' },
              h('strong', {}, comment.login),
              h('a', { href: '#', class: 'muted', onClick: external(comment.url) }, time(comment.at)),
              h(
                'span',
                { class: 'comment-tools' },
                mine && h('button', { class: 'btn xs invisible icon-only', title: 'Editar', onClick: () => editInPlace(bodyEl, { value: comment.body, onSave: (body) => act('editReviewComment', { variables: { id: comment.id, body } }, 'Comentário editado.') }) }, icon('pencil')),
                mine &&
                  h(
                    'button',
                    {
                      class: 'btn xs invisible icon-only',
                      title: 'Excluir',
                      onClick: () => confirmModal({ title: 'Excluir este comentário?', confirmLabel: 'Excluir', tone: 'danger-solid', onConfirm: () => act('deleteReviewComment', { variables: { id: comment.id } }, 'Comentário excluído.') }),
                    },
                    icon('trash'),
                  ),
              ),
            ),
            bodyEl,
          ),
        ),
      );
    }
    const foot = h('div', { class: 'thread-foot' });
    const drawFoot = (expanded) => {
      if (!expanded) {
        foot.replaceChildren(
          h('input', { class: 'reply-input', type: 'text', placeholder: 'Responder…', readonly: true, onFocus: () => drawFoot(true), onClick: () => drawFoot(true) }),
          h('button', { class: 'btn sm', onClick: () => act(thread.resolved ? 'unresolveThread' : 'resolveThread', { variables: { id: thread.id } }, thread.resolved ? 'Conversa reaberta.' : 'Conversa resolvida.') }, thread.resolved ? 'Reabrir conversa' : 'Resolver conversa'),
          h(
            'button',
            {
              class: 'btn sm claude',
              title: 'Pedir ao Claude para tratar este comentário',
              onClick: () =>
                askClaude(
                  'ask',
                  pr,
                  `trate o comentário de review em \`${thread.path}${thread.line ? `:${thread.line}` : ''}\` desta PR. Leia o código no head, diga se o comentário procede e proponha a correção (não dê push nem responda no GitHub).\n\nComentário de @${first?.login}:\n${first?.body ?? ''}`,
                ),
            },
            icon('sparkle-fill'),
            'Claude',
          ),
        );
        return;
      }
      const area = h('textarea', { placeholder: 'Escreva uma resposta', rows: 3 });
      const sendReply = () => {
        if (area.value.trim()) act('replyThread', { variables: { id: thread.id, body: area.value.trim() } }, 'Resposta enviada.');
      };
      area.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) sendReply();
      });
      foot.replaceChildren(
        h('div', { style: { width: '100%' } }, area),
        h('span', { style: { flex: '1' } }),
        h('button', { class: 'btn sm', onClick: () => drawFoot(false) }, 'Cancelar'),
        h('button', { class: 'btn sm primary', onClick: sendReply }, 'Responder'),
      );
      area.focus();
    };
    drawFoot(false);
    el.append(foot);
    return el;
  }

  function eventLine(symbol, tone, ...content) {
    return h('div', { class: 'event' }, h('span', { class: `badge-icon ${tone ?? ''}` }, icon(symbol)), avatarFor(content[0]), h('span', {}, ...content.slice(1)));
  }

  function avatarFor(who) {
    return who?.avatar !== undefined ? avatar(who.avatar, 20, who.login) : undefined;
  }

  function who(actor) {
    return h('strong', {}, actor.login);
  }

  function renderEvent(event, pr) {
    const at = time(event.at);
    const viewer = pr.viewer.login;
    switch (event.type) {
      case 'IssueComment':
        return commentBox({
          who: event.actor,
          at: event.at,
          body: event.body,
          url: event.url,
          self: event.actor.login === viewer,
          badge: event.actor.login === pr.author ? 'Autor' : undefined,
          editable: event.canEdit,
          onSave: (body) => act('editComment', { variables: { id: event.id, body } }, 'Comentário editado.'),
          onDelete: event.canDelete ? () => confirmModal({ title: 'Excluir este comentário?', confirmLabel: 'Excluir', tone: 'danger-solid', onConfirm: () => act('deleteComment', { variables: { id: event.id } }, 'Comentário excluído.') }) : undefined,
        });
      case 'PullRequestReview': {
        const threads = pr.threads.filter((thread) => thread.reviewId === event.id);
        if (event.state === 'COMMENTED' && !event.body.trim() && !threads.length) return undefined;
        const [symbol, tone] = REVIEWER_STATE[event.state] ?? REVIEWER_STATE.COMMENTED;
        const badgeTone = { 'fg-success': 'success', 'fg-danger': 'danger' }[tone] ?? '';
        const verb = (REVIEWER_STATE[event.state] ?? REVIEWER_STATE.COMMENTED)[2];
        return h(
          'div',
          { class: 'review-block' },
          h('div', { class: 'event' }, h('span', { class: `badge-icon ${badgeTone}` }, icon(symbol)), avatar(event.actor.avatar, 20, event.actor.login), h('span', {}, who(event.actor), ` ${verb} `, h('a', { href: '#', class: 'muted', onClick: external(event.url) }, at))),
          event.body.trim() && h('div', { class: 'comment' }, h('div', { class: 'comment-body' }, md(event.body))),
          threads.map((thread) => threadView(thread, pr, { showHunk: true })),
        );
      }
      case 'PullRequestCommit':
        return h(
          'div',
          { class: 'event commit' },
          h('span', { class: 'badge-icon' }, icon('git-commit')),
          avatar(event.actor.avatar, 20, event.actor.login),
          h('span', { class: 'message', title: event.message }, event.message),
          h('a', { href: '#', class: 'sha muted', onClick: external(`https://github.com/${pr.headRepo}/commit/${event.sha}`) }, event.sha),
        );
      case 'LabeledEvent':
      case 'UnlabeledEvent':
        return eventLine('tag', '', event.actor, who(event.actor), event.type === 'LabeledEvent' ? ' adicionou a label ' : ' removeu a label ', event.label ? label(event.label) : '', ' ', at);
      case 'ReviewRequestedEvent':
        return eventLine('eye', '', event.actor, who(event.actor), ' pediu review de ', h('strong', {}, event.target), ' ', at);
      case 'ReviewRequestRemovedEvent':
        return eventLine('eye', '', event.actor, who(event.actor), ' removeu o pedido de review de ', h('strong', {}, event.target), ' ', at);
      case 'ReviewDismissedEvent':
        return eventLine('x', '', event.actor, who(event.actor), ' descartou a review de ', h('strong', {}, event.target), event.message ? `: “${event.message}” ` : ' ', at);
      case 'MergedEvent':
        return eventLine('git-merge', 'done', event.actor, who(event.actor), ' fez merge do commit ', h('span', { class: 'mono' }, event.sha), ' em ', h('span', { class: 'branch' }, event.target), ' ', at);
      case 'ClosedEvent':
        return eventLine('git-pull-request-closed', 'danger', event.actor, who(event.actor), ' fechou esta pull request ', at);
      case 'ReopenedEvent':
        return eventLine('git-pull-request', 'success', event.actor, who(event.actor), ' reabriu esta pull request ', at);
      case 'HeadRefForcePushedEvent':
        return eventLine('git-branch', '', event.actor, who(event.actor), ' fez force-push na branch de ', h('span', { class: 'mono' }, event.from), ' para ', h('span', { class: 'mono' }, event.to), ' ', at);
      case 'ReadyForReviewEvent':
        return eventLine('eye', '', event.actor, who(event.actor), ' marcou como pronta para review ', at);
      case 'ConvertToDraftEvent':
        return eventLine('git-pull-request-draft', '', event.actor, who(event.actor), ' converteu em rascunho ', at);
      case 'AssignedEvent':
        return eventLine('person', '', event.actor, who(event.actor), event.target === event.actor.login ? ' se atribuiu ' : [' atribuiu a ', h('strong', {}, event.target), ' '], at);
      case 'UnassignedEvent':
        return eventLine('person', '', event.actor, who(event.actor), ' removeu ', h('strong', {}, event.target), ' dos responsáveis ', at);
      case 'BaseRefChangedEvent':
        return eventLine('git-branch', '', event.actor, who(event.actor), ' mudou a base de ', h('span', { class: 'branch' }, event.from), ' para ', h('span', { class: 'branch' }, event.to), ' ', at);
      case 'AutoMergeEnabledEvent':
        return eventLine('git-merge', '', event.actor, who(event.actor), ' ativou o auto-merge ', at);
      case 'AutoMergeDisabledEvent':
        return eventLine('git-merge', '', event.actor, who(event.actor), ' desativou o auto-merge ', at);
      case 'HeadRefDeletedEvent':
        return eventLine('git-branch', '', event.actor, who(event.actor), ' excluiu a branch ', h('span', { class: 'branch' }, event.target), ' ', at);
      case 'RenamedTitleEvent':
        return eventLine('pencil', '', event.actor, who(event.actor), ' mudou o título ', h('del', {}, event.from), ' → ', h('strong', {}, event.to), ' ', at);
      case 'MilestonedEvent':
        return eventLine('milestone', '', event.actor, who(event.actor), ' adicionou ao milestone ', h('strong', {}, event.target), ' ', at);
      case 'CrossReferencedEvent':
        return event.source
          ? eventLine('link-external', '', event.actor, who(event.actor), ' mencionou isto em ', h('a', { href: '#', onClick: external(event.source.url) }, `${event.source.repo}#${event.source.number} ${event.source.title}`), ' ', at)
          : undefined;
      default:
        return undefined;
    }
  }

  function canMergeNow(pr) {
    return pr.state === 'OPEN' && !pr.isDraft && READY_STATES.includes(pr.mergeState);
  }

  function reviewSection(pr) {
    const changes = pr.reviews.filter((one) => one.state === 'CHANGES_REQUESTED');
    const approvals = pr.reviews.filter((one) => one.state === 'APPROVED');
    let tone;
    let symbol;
    let title;
    let text;
    if (pr.review === 'CHANGES_REQUESTED' || changes.length) {
      [tone, symbol, title] = ['danger', 'x', 'Mudanças solicitadas'];
      text = `${changes.length} review(s) pedindo mudanças${changes.length ? ` (${changes.map((one) => one.login).join(', ')})` : ''}.`;
    } else if (pr.review === 'APPROVED') {
      [tone, symbol, title] = ['success', 'check', 'Mudanças aprovadas'];
      text = `${approvals.length} aprovação(ões)${approvals.length ? ` (${approvals.map((one) => one.login).join(', ')})` : ''}.`;
    } else if (pr.review === 'REVIEW_REQUIRED') {
      [tone, symbol, title] = ['attention', 'eye', 'Review obrigatória'];
      text = pr.protection?.approvals ? `Pelo menos ${pr.protection.approvals} review aprovada é exigida por quem tem acesso de escrita.` : 'A regra da branch exige review aprovada antes do merge.';
    } else {
      [tone, symbol, title] = [approvals.length ? 'success' : 'neutral', approvals.length ? 'check' : 'eye', approvals.length ? 'Mudanças aprovadas' : 'Sem review obrigatória'];
      text = approvals.length ? `${approvals.length} aprovação(ões).` : 'A branch base não exige review para merge.';
    }
    const people = [
      ...pr.reviews.map((one) => ({ ...one })),
      ...pr.requested.filter((one) => !pr.reviews.some((review) => review.login === one.login)).map((one) => ({ ...one, state: 'REQUESTED' })),
    ];
    return [
      h(
        'div',
        { class: 'merge-section' },
        h('span', { class: `status-icon ${tone}` }, icon(symbol)),
        h('div', { class: 'text' }, h('h3', {}, title), h('p', {}, text)),
        people.length > 0 &&
          h(
            'div',
            { class: 'right' },
            h(
              'button',
              {
                class: 'btn sm invisible',
                onClick: () => {
                  state.showReviewers = !state.showReviewers;
                  renderDetail();
                },
              },
              state.showReviewers ? 'Ocultar revisores' : 'Mostrar revisores',
            ),
          ),
      ),
      state.showReviewers &&
        people.length > 0 &&
        h(
          'div',
          { class: 'merge-list' },
          people.map((one) => {
            const [name, tone2, text2] = REVIEWER_STATE[one.state] ?? REVIEWER_STATE.COMMENTED;
            return h('div', { class: 'side-item' }, avatar(one.avatar, 20, one.login), h('span', { class: 'name' }, one.login), h('span', { class: `muted` }, text2), icon(name, tone2));
          }),
        ),
    ];
  }

  function checksSection(pr) {
    const list = pr.checksList;
    if (!list.length) return [];
    const count = (name) => list.filter((one) => one.state === name).length;
    const failed = count('failed');
    const running = count('running');
    const ok = count('ok');
    const skipped = count('skipped') + count('cancelled');
    let tone;
    let symbol;
    let title;
    if (failed) [tone, symbol, title] = ['danger', 'x', 'Alguns checks não passaram'];
    else if (running) [tone, symbol, title] = ['attention', 'dot-fill', 'Alguns checks ainda não terminaram'];
    else [tone, symbol, title] = ['success', 'check', 'Todos os checks passaram'];
    const parts = [failed && `${failed} falharam`, running && `${running} rodando`, ok && `${ok} com sucesso`, skipped && `${skipped} pulados`].filter(Boolean);
    const expanded = state.showChecks ?? failed > 0;
    return [
      h(
        'div',
        { class: 'merge-section' },
        h('span', { class: `status-icon ${tone}` }, icon(symbol)),
        h('div', { class: 'text' }, h('h3', {}, title), h('p', {}, `${parts.join(', ')}.`)),
        h(
          'div',
          { class: 'right' },
          pr.failedRunIds.length > 0 && h('button', { class: 'btn sm', onClick: () => act('rerun', { runIds: pr.failedRunIds }, 'Jobs que falharam rodando de novo.') }, icon('sync'), 'Re-rodar falhos'),
          failed > 0 && h('button', { class: 'btn sm claude', onClick: () => askClaude('ci', pr) }, icon('sparkle-fill'), 'Diagnosticar'),
          h(
            'button',
            {
              class: 'btn sm invisible',
              onClick: () => {
                state.showChecks = !expanded;
                renderDetail();
              },
            },
            expanded ? 'Ocultar checks' : 'Mostrar checks',
          ),
        ),
      ),
      expanded && h('div', { class: 'merge-list' }, list.map(checkRow)),
    ];
  }

  function checkRow(check) {
    const [name, tone, text] = CHECK_STATE[check.state];
    const timing = duration(check.startedAt, check.completedAt);
    return h(
      'div',
      { class: 'check-row' },
      h('span', { title: text, style: { display: 'inline-flex' } }, icon(name, tone)),
      h('span', { class: 'name', title: `${check.group ? `${check.group} / ` : ''}${check.name}` }, check.group && h('span', { class: 'muted' }, `${check.group} / `), h('strong', {}, check.name), check.detail && h('span', { class: 'muted' }, ` — ${check.detail}`)),
      check.required && h('span', { class: 'pill-badge' }, 'Obrigatório'),
      timing && h('span', { class: 'muted' }, timing),
      check.url && h('a', { href: '#', onClick: external(check.url) }, 'Detalhes'),
    );
  }

  function conflictSection(pr) {
    if (pr.isDraft) {
      return h(
        'div',
        { class: 'merge-section' },
        h('span', { class: 'status-icon neutral' }, icon('git-pull-request-draft')),
        h('div', { class: 'text' }, h('h3', {}, 'Esta pull request ainda é um rascunho'), h('p', {}, 'Não dá para fazer merge enquanto ela for rascunho.')),
        pr.can.update && h('div', { class: 'right' }, h('button', { class: 'btn sm', onClick: () => act('ready', {}, 'Pronta para review.') }, 'Pronta para review')),
      );
    }
    if (pr.mergeState === 'DIRTY' || pr.hasConflict) {
      return h(
        'div',
        { class: 'merge-section' },
        h('span', { class: 'status-icon danger' }, icon('alert')),
        h('div', { class: 'text' }, h('h3', {}, 'Esta branch tem conflitos que precisam ser resolvidos'), h('p', {}, `Os conflitos com ${pr.base} precisam ser resolvidos antes do merge.`)),
        h(
          'div',
          { class: 'right' },
          h('button', { class: 'btn sm claude', onClick: () => askClaude('conflict', pr) }, icon('sparkle-fill'), 'Resolver com Claude'),
          h('button', { class: 'btn sm', onClick: external(`${pr.url}/conflicts`) }, 'Resolver no GitHub'),
        ),
      );
    }
    if (pr.mergeState === 'BEHIND') {
      return h(
        'div',
        { class: 'merge-section' },
        h('span', { class: 'status-icon attention' }, icon('alert')),
        h('div', { class: 'text' }, h('h3', {}, 'Esta branch está desatualizada em relação à base'), h('p', {}, `Traga as últimas mudanças de ${pr.base} para esta branch.`)),
        h('div', { class: 'right' }, updateBranchButton(pr)),
      );
    }
    if (pr.mergeState === 'UNKNOWN') {
      return h('div', { class: 'merge-section' }, h('span', { class: 'status-icon neutral' }, h('span', { class: 'spinner' })), h('div', { class: 'text' }, h('h3', {}, 'Verificando se dá para fazer merge…'), h('p', {}, 'O GitHub ainda está calculando. Recarregue em instantes.')));
    }
    return h(
      'div',
      { class: 'merge-section' },
      h('span', { class: 'status-icon success' }, icon('check')),
      h('div', { class: 'text' }, h('h3', {}, 'Sem conflitos com a branch base'), h('p', {}, 'O merge pode ser feito automaticamente.')),
      h('div', { class: 'right' }, updateBranchButton(pr, true)),
    );
  }

  function updateBranchButton(pr, subtle) {
    const main = h('button', { class: `btn sm${subtle ? ' invisible' : ''}`, onClick: () => act('updateBranch', {}, 'Branch atualizada com a base (merge).') }, 'Atualizar branch');
    if (subtle) return main;
    const more = h(
      'button',
      {
        class: 'btn sm icon-only',
        title: 'Mais opções',
        onClick: (event) => {
          const items = [
            ['merge', 'Atualizar com merge commit', 'Junta a base nesta branch com um merge commit.'],
            ['rebase', 'Atualizar com rebase', 'Reaplica os commits desta branch sobre a base (reescreve o histórico).'],
          ];
          openPopover(
            event.currentTarget,
            h(
              'div',
              { class: 'popover' },
              h('div', { class: 'popover-list' }, items.map(([value, text, help]) => h('div', { class: 'popover-item', onClick: () => act('updateBranch', { rebase: value === 'rebase' }, 'Branch atualizada com a base.') }, h('span', { class: 'info' }, h('strong', {}, text), h('small', {}, help))))),
            ),
          );
        },
      },
      icon('chevron-down'),
    );
    return h('span', { class: 'btn-group' }, main, more);
  }

  function mergeAction(pr) {
    const ui = state.merge;
    const methods = pr.mergeMethods.length ? pr.mergeMethods : ['merge'];
    const preferred = state.settings?.mergeMethod;
    if (!ui.method || !methods.includes(ui.method)) ui.method = methods.includes(preferred) ? preferred : methods.includes(pr.defaultMergeMethod) ? pr.defaultMergeMethod : methods[0];
    const ready = canMergeNow(pr);
    const canBypass = !ready && pr.can.mergeAsAdmin && !pr.isDraft && pr.mergeState !== 'DIRTY' && !pr.hasConflict;
    const nodes = [];

    if (pr.autoMerge) {
      nodes.push(
        h(
          'div',
          { class: 'row', style: { marginBottom: '12px' } },
          icon('git-merge', 'fg-success'),
          h('span', {}, h('strong', {}, 'Auto-merge ativado'), ` por ${pr.autoMerge.by} (${pr.autoMerge.method}). O merge acontece quando os requisitos forem cumpridos.`),
          pr.can.disableAutoMerge && h('button', { class: 'btn sm', onClick: () => act('disableAutoMerge', {}, 'Auto-merge desativado.') }, 'Desativar auto-merge'),
        ),
      );
    }

    if (ui.confirming) {
      const owner = pr.headRepo.split('/')[0];
      const defaults = {
        merge: [`Merge pull request #${pr.number} from ${owner}/${pr.head}`, pr.title],
        squash: [`${pr.title} (#${pr.number})`, pr.commitList.map((one) => `* ${one.headline}`).join('\n')],
        rebase: ['', ''],
      }[ui.method];
      const subject = h('input', { type: 'text', value: defaults[0] });
      const body = h('textarea', { value: defaults[1], rows: 4 });
      const deleteBranch = h('input', { type: 'checkbox', checked: !pr.isCrossRepository && pr.deleteBranchOnMerge ? false : undefined });
      const danger = ui.bypass;
      nodes.push(
        h(
          'div',
          { class: 'merge-confirm' },
          ui.method !== 'rebase' && h('div', { class: 'field' }, h('label', {}, 'Título do commit'), subject),
          ui.method !== 'rebase' && h('div', { class: 'field' }, h('label', {}, 'Descrição'), body),
          ui.method === 'rebase' && h('p', { class: 'muted', style: { margin: 0 } }, `Os ${pr.commitCount} commit(s) desta branch serão reaplicados em ${pr.base}.`),
          !pr.isCrossRepository && (pr.deleteBranchOnMerge ? h('small', { class: 'muted' }, 'O repositório exclui a branch automaticamente depois do merge.') : h('label', { class: 'check', style: { display: 'flex', gap: '8px', alignItems: 'center' } }, deleteBranch, `Excluir a branch ${pr.head} depois do merge`)),
          danger && h('div', { class: 'flash error', style: { margin: 0 } }, icon('shield-lock', 'fg-danger'), 'Você vai ignorar as regras da branch (review/checks obrigatórios). Isso fica registrado no GitHub.'),
          h(
            'div',
            { class: 'row' },
            h(
              'button',
              {
                class: `btn ${danger ? 'danger-solid' : 'primary'}`,
                onClick: () =>
                  act(
                    'merge',
                    { method: ui.method, admin: ui.bypass, subject: ui.method === 'rebase' ? '' : subject.value.trim(), body: ui.method === 'rebase' ? '' : body.value, deleteBranch: deleteBranch.checked },
                    `Merge da #${pr.number} feito.`,
                    { busyText: 'Fazendo merge…' },
                  ).then((ok) => {
                    if (ok) state.merge = {};
                  }),
              },
              danger ? 'Confirmar merge ignorando as regras' : `Confirmar ${MERGE_LABEL[ui.method].toLowerCase()}`,
            ),
            h(
              'button',
              {
                class: 'btn',
                onClick: () => {
                  ui.confirming = false;
                  renderDetail();
                },
              },
              'Cancelar',
            ),
          ),
        ),
      );
      return h('div', { class: 'merge-action' }, nodes);
    }

    const enabled = ready || (canBypass && ui.bypass);
    const mainButton = h(
      'button',
      {
        class: `btn ${ui.bypass && !ready ? 'danger-solid' : 'primary'}`,
        disabled: !enabled,
        onClick: () => {
          ui.confirming = true;
          renderDetail();
        },
      },
      ui.bypass && !ready ? `${MERGE_LABEL[ui.method]} (ignorando regras)` : MERGE_LABEL[ui.method],
    );
    const methodButton = h(
      'button',
      {
        class: `btn icon-only ${ui.bypass && !ready ? 'danger-solid' : 'primary'}`,
        title: 'Escolher o método de merge',
        disabled: !enabled,
        onClick: (event) => {
          openPopover(
            event.currentTarget,
            h(
              'div',
              { class: 'popover' },
              h('div', { class: 'popover-head' }, 'Método de merge'),
              h(
                'div',
                { class: 'popover-list' },
                methods.map((method) =>
                  h(
                    'div',
                    {
                      class: 'popover-item',
                      onClick: () => {
                        ui.method = method;
                        closePopover();
                        renderDetail();
                      },
                    },
                    h('span', { class: 'check-slot' }, ui.method === method && icon('check')),
                    h('span', { class: 'info' }, h('strong', {}, MERGE_LABEL[method]), h('small', { style: { whiteSpace: 'normal' } }, MERGE_HELP[method])),
                  ),
                ),
              ),
            ),
          );
        },
      },
      icon('chevron-down'),
    );
    nodes.push(
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'btn-group' }, mainButton, methods.length > 1 && methodButton),
        !ready && pr.can.enableAutoMerge && !pr.autoMerge && h('button', { class: 'btn', onClick: () => act('merge', { method: ui.method, auto: true }, 'Auto-merge ativado.') }, 'Ativar auto-merge'),
        !ready && !canBypass && h('span', { class: 'muted', style: { fontSize: '12px' } }, mergeBlockReason(pr)),
      ),
    );
    if (canBypass) {
      nodes.push(
        h(
          'label',
          { class: 'check bypass' },
          h('input', {
            type: 'checkbox',
            checked: ui.bypass,
            onChange: (event) => {
              ui.bypass = event.target.checked;
              renderDetail();
            },
          }),
          icon('shield-lock'),
          'Fazer merge sem esperar os requisitos (ignorar as regras da branch)',
        ),
      );
    }
    return h('div', { class: 'merge-action' }, nodes);
  }

  function mergeBlockReason(pr) {
    if (pr.isDraft) return 'Rascunho não pode ter merge.';
    if (pr.mergeState === 'DIRTY' || pr.hasConflict) return 'Resolva os conflitos primeiro.';
    if (pr.mergeState === 'BEHIND') return 'A branch precisa estar atualizada com a base.';
    if (pr.mergeState === 'BLOCKED') return 'Bloqueado pelas regras da branch (review ou check obrigatório).';
    if (pr.mergeState === 'UNKNOWN') return 'O GitHub ainda está calculando.';
    return 'Merge indisponível.';
  }

  function mergeBox(pr) {
    const deleted = pr.timeline.some((event) => event.type === 'HeadRefDeletedEvent');
    if (pr.merged) {
      return h(
        'div',
        { class: 'mergebox-wrap' },
        h('span', { class: 'mergebox-icon done' }, icon('git-merge')),
        h(
          'div',
          { class: 'mergebox done' },
          h(
            'div',
            { class: 'merge-section' },
            h('div', { class: 'text' }, h('h3', {}, 'Pull request mergeada e fechada'), h('p', {}, pr.mergedBy ? [`${pr.mergedBy.login} fez o merge `, time(pr.mergedAt), '.'] : 'Merge concluído.')),
            !deleted && !pr.isCrossRepository && pr.can.update && h('div', { class: 'right' }, h('button', { class: 'btn sm', onClick: () => confirmModal({ title: `Excluir a branch ${pr.head}?`, text: 'A branch já entrou na base. Dá para restaurar pelo GitHub.', confirmLabel: 'Excluir branch', tone: 'danger-solid', onConfirm: () => act('deleteBranch', { headRepo: pr.headRepo, head: pr.head }, 'Branch excluída.') }) }, icon('trash'), 'Excluir branch')),
          ),
        ),
      );
    }
    if (pr.state === 'CLOSED') {
      return h(
        'div',
        { class: 'mergebox-wrap' },
        h('span', { class: 'mergebox-icon danger' }, icon('git-pull-request-closed')),
        h(
          'div',
          { class: 'mergebox danger' },
          h(
            'div',
            { class: 'merge-section' },
            h('div', { class: 'text' }, h('h3', {}, 'Pull request fechada sem merge'), h('p', {}, ['Fechada ', time(pr.closedAt), '.'])),
            pr.can.reopen && h('div', { class: 'right' }, h('button', { class: 'btn sm', onClick: () => act('reopen', {}, 'Pull request reaberta.') }, 'Reabrir pull request')),
          ),
        ),
      );
    }
    const ready = canMergeNow(pr);
    const tone = ready ? 'success' : pr.mergeState === 'DIRTY' ? 'danger' : 'neutral';
    return h(
      'div',
      { class: 'mergebox-wrap' },
      h('span', { class: `mergebox-icon ${tone}` }, icon('git-merge')),
      h('div', { class: `mergebox ${ready ? 'success' : ''}` }, reviewSection(pr), checksSection(pr), conflictSection(pr), mergeAction(pr)),
    );
  }

  function composer(pr) {
    const { tabs, body, area } = writer({ placeholder: 'Deixe um comentário (sai com a sua conta do GitHub)' });
    const isOpen = pr.state === 'OPEN';
    const closeButton = h('button', { class: 'btn' }, icon(isOpen ? 'git-pull-request-closed' : 'git-pull-request', isOpen ? 'fg-danger' : 'fg-success'), isOpen ? 'Fechar pull request' : 'Reabrir pull request');
    const commentButton = h('button', { class: 'btn primary', disabled: true }, 'Comentar');
    area.addEventListener('input', () => {
      commentButton.disabled = !area.value.trim();
      if (isOpen) closeButton.lastChild.textContent = area.value.trim() ? 'Fechar com comentário' : 'Fechar pull request';
    });
    const sendComment = () => {
      if (area.value.trim()) act('comment', { body: area.value.trim() }, 'Comentário enviado.');
    };
    commentButton.addEventListener('click', sendComment);
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) sendComment();
    });
    closeButton.addEventListener('click', () => {
      if (!isOpen) return act('reopen', {}, 'Pull request reaberta.');
      confirmModal({
        title: `Fechar ${pr.repo} #${pr.number}?`,
        text: 'A pull request é fechada sem merge. Dá para reabrir depois.',
        confirmLabel: 'Fechar pull request',
        tone: 'danger-solid',
        onConfirm: () => act('close', { body: area.value.trim() }, 'Pull request fechada.'),
      });
    });
    const canToggle = isOpen ? pr.can.close : pr.can.reopen && !pr.merged;
    return h(
      'div',
      { class: 'composer' },
      avatar(pr.viewer.avatar, 40, pr.viewer.login),
      h(
        'div',
        { class: 'editor' },
        h('h3', {}, 'Adicionar um comentário'),
        tabs,
        body,
        h(
          'div',
          { class: 'write-foot' },
          h('span', { class: 'hint' }, 'Markdown suportado · Ctrl+Enter envia'),
          h(
            'button',
            {
              class: 'btn claude',
              onClick: () => {
                if (area.value.trim()) askClaude('ask', pr, `melhore este comentário de review antes de eu postar, mantendo o sentido e o tom:\n\n${area.value.trim()}`);
                else toast('Escreva o comentário primeiro.', 'bad');
              },
            },
            icon('sparkle-fill'),
            'Melhorar com Claude',
          ),
          canToggle && closeButton,
          commentButton,
        ),
      ),
    );
  }

  function sideSection(title, onGear, content) {
    return h(
      'div',
      { class: 'side-section' },
      h('div', { class: 'side-title' }, title, onGear && h('button', { title: `Editar ${title.toLowerCase()}`, onClick: onGear }, icon('gear'))),
      content,
    );
  }

  function sidebar(pr) {
    const editable = pr.can.update;
    const reviewerRows = [
      ...pr.reviews.map((one) => ({ ...one, kind: 'review' })),
      ...pr.requested.filter((one) => !pr.reviews.some((review) => review.login === one.login)).map((one) => ({ ...one, state: 'REQUESTED', kind: 'request' })),
    ];
    const canDismiss = ['ADMIN', 'MAINTAIN', 'WRITE'].includes(pr.permission);
    return h(
      'div',
      { class: 'sidebar' },
      sideSection(
        'Revisores',
        editable && ((event) => metaPicker(event.currentTarget, 'reviewers', pr)),
        reviewerRows.length
          ? reviewerRows.map((one) => {
              const [name, tone, text] = REVIEWER_STATE[one.state] ?? REVIEWER_STATE.COMMENTED;
              return h(
                'div',
                { class: 'side-item', title: `${one.login} ${text}` },
                one.isTeam ? icon('people', 'fg-muted') : avatar(one.avatar, 20, one.login),
                h('span', { class: 'name' }, one.login),
                editable &&
                  h(
                    'span',
                    { class: 'tools' },
                    one.kind === 'review' && one.login !== pr.viewer.login && h('button', { title: 'Pedir review de novo', onClick: () => act('addReviewer', { login: one.login }, `Review pedida de novo a ${one.login}.`) }, icon('sync')),
                    one.kind === 'request' && h('button', { title: 'Remover pedido de review', onClick: () => act('removeReviewer', { login: one.login }, `Pedido de review de ${one.login} removido.`) }, icon('x')),
                    one.kind === 'review' &&
                      canDismiss &&
                      ['APPROVED', 'CHANGES_REQUESTED'].includes(one.state) &&
                      h(
                        'button',
                        {
                          title: 'Descartar esta review',
                          onClick: () =>
                            confirmModal({
                              title: `Descartar a review de ${one.login}?`,
                              text: 'A review deixa de contar para o merge. O motivo fica visível na PR.',
                              confirmLabel: 'Descartar review',
                              tone: 'danger-solid',
                              withBody: true,
                              bodyRequired: true,
                              bodyLabel: 'Motivo',
                              onConfirm: (message) => act('dismissReview', { reviewId: one.id, message }, 'Review descartada.'),
                            }),
                        },
                        icon('skip'),
                      ),
                  ),
                h('span', { title: text, style: { display: 'inline-flex' } }, icon(name, tone)),
              );
            })
          : h('div', { class: 'side-empty' }, 'Nenhum revisor'),
        pr.state === 'OPEN' && !pr.isMine && !pr.reviews.some((one) => one.login === pr.viewer.login) && pr.requested.some((one) => one.login === pr.viewer.login) && h('div', { class: 'side-empty', style: { marginTop: '6px' } }, icon('dot-fill', 'fg-attention'), ' Sua review foi pedida.'),
      ),
      sideSection(
        'Responsáveis',
        editable && ((event) => metaPicker(event.currentTarget, 'assignees', pr)),
        pr.assignees.length
          ? pr.assignees.map((one) =>
              h(
                'div',
                { class: 'side-item' },
                avatar(one.avatar, 20, one.login),
                h('span', { class: 'name' }, one.login),
                editable && h('span', { class: 'tools' }, h('button', { title: 'Remover', onClick: () => act('removeAssignee', { login: one.login }, `${one.login} removido dos responsáveis.`) }, icon('x'))),
              ),
            )
          : h('div', { class: 'side-empty' }, 'Ninguém — ', editable && h('a', { href: '#', onClick: (event) => (event.preventDefault(), act('addAssignee', { login: '@me' }, 'Atribuída a você.')) }, 'atribuir a mim')),
      ),
      sideSection(
        'Labels',
        editable && ((event) => metaPicker(event.currentTarget, 'labels', pr)),
        pr.labels.length ? h('div', { class: 'side-labels' }, pr.labels.map((one) => label(one, editable ? () => act('removeLabel', { label: one.name }, `Label “${one.name}” removida.`) : undefined))) : h('div', { class: 'side-empty' }, 'Nenhuma'),
      ),
      sideSection('Milestone', editable && ((event) => metaPicker(event.currentTarget, 'milestone', pr)), pr.milestone ? h('div', { class: 'side-item' }, icon('milestone', 'fg-muted'), h('span', { class: 'name' }, pr.milestone.title)) : h('div', { class: 'side-empty' }, 'Nenhum')),
      sideSection(
        'Desenvolvimento',
        undefined,
        pr.issues.length
          ? pr.issues.map((one) => h('div', { class: 'side-item' }, icon(one.state === 'OPEN' ? 'issue-opened' : 'check-circle-fill', one.state === 'OPEN' ? 'fg-success' : 'fg-done'), h('a', { href: '#', class: 'name', onClick: external(one.url) }, `#${one.number} ${one.title}`)))
          : h('div', { class: 'side-empty' }, 'Nenhuma issue vinculada. Use “Closes #123” na descrição.'),
      ),
      sideSection(
        'Branches',
        editable && pr.state === 'OPEN' && ((event) => metaPicker(event.currentTarget, 'base', pr)),
        h('div', { class: 'side-item' }, h('span', { class: 'muted', style: { width: '36px' } }, 'base'), h('span', { class: 'branch' }, pr.base)),
        h(
          'div',
          { class: 'side-item' },
          h('span', { class: 'muted', style: { width: '36px' } }, 'head'),
          h('span', { class: 'branch', title: pr.head }, pr.head),
          h('span', { class: 'tools', style: { opacity: 1 } }, h('button', { title: 'Copiar o nome da branch', onClick: () => send('copy', { text: pr.head }) }, icon('copy'))),
        ),
      ),
      sideSection(
        'Ações',
        undefined,
        h(
          'div',
          { style: { display: 'grid', gap: '6px' } },
          pr.state === 'OPEN' && pr.can.update && !pr.isDraft && h('a', { href: '#', onClick: (event) => (event.preventDefault(), act('draft', {}, 'Convertida em rascunho.')) }, icon('git-pull-request-draft'), ' Converter em rascunho'),
          pr.state === 'OPEN' && pr.can.update && pr.isDraft && h('a', { href: '#', onClick: (event) => (event.preventDefault(), act('ready', {}, 'Pronta para review.')) }, icon('eye'), ' Marcar como pronta para review'),
          h('a', { href: '#', onClick: (event) => (event.preventDefault(), send('copy', { text: `gh pr checkout ${pr.number} -R ${pr.nameWithOwner}` })) }, icon('terminal'), ' Copiar comando de checkout'),
          h('a', { href: '#', onClick: (event) => (event.preventDefault(), send('copy', { text: pr.url })) }, icon('copy'), ' Copiar link'),
          h('a', { href: '#', onClick: external(pr.url) }, icon('link-external'), ' Abrir no GitHub'),
        ),
      ),
    );
  }

  function conversationTab(pr) {
    const descriptionBox = commentBox({
      who: { login: pr.author, avatar: pr.avatar },
      at: pr.createdAt,
      body: pr.body,
      url: pr.url,
      self: pr.isMine,
      badge: 'Autor',
      emptyText: 'Nenhuma descrição fornecida.',
      editable: pr.can.update,
      onSave: (body) => act('editBody', { body }, 'Descrição atualizada.'),
    });
    const events = pr.timeline.map((event) => renderEvent(event, pr)).filter(Boolean);
    const orphanThreads = pr.threads.filter((thread) => !pr.timeline.some((event) => event.type === 'PullRequestReview' && event.id === thread.reviewId));
    return h(
      'div',
      { class: 'conversation' },
      h(
        'div',
        {},
        h(
          'div',
          { class: 'timeline' },
          descriptionBox,
          pr.timelineTotal > pr.timeline.length && h('div', { class: 'event' }, h('span', { class: 'badge-icon' }, icon('history')), h('span', {}, `${pr.timelineTotal - pr.timeline.length} eventos mais antigos ocultos · `, h('a', { href: '#', onClick: external(pr.url) }, 'ver no GitHub'))),
          events,
          orphanThreads.length > 0 && h('div', { class: 'review-block' }, h('div', { class: 'event' }, h('span', { class: 'badge-icon' }, icon('comment-discussion')), h('span', {}, `${orphanThreads.length} conversa(s) de review de revisões anteriores`)), orphanThreads.map((thread) => threadView(thread, pr, { showHunk: true }))),
          mergeBox(pr),
        ),
        composer(pr),
      ),
      sidebar(pr),
    );
  }

  function commitsTab(pr) {
    if (!pr.commitList.length) return h('div', { class: 'empty-row' }, 'Sem commits.');
    const days = new Map();
    for (const commit of [...pr.commitList].reverse()) {
      const day = new Date(commit.at).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(commit);
    }
    return h(
      'div',
      {},
      pr.commitCount > pr.commitList.length && h('div', { class: 'flash warn' }, `Mostrando os ${pr.commitList.length} commits mais recentes de ${pr.commitCount}.`),
      [...days.entries()].map(([day, commits]) =>
        h(
          'div',
          { class: 'commits-day' },
          h('h3', {}, icon('git-commit'), `Commits em ${day}`),
          h(
            'div',
            { class: 'box' },
            commits.map((commit) =>
              h(
                'div',
                { class: 'commit-row' },
                h(
                  'div',
                  { class: 'main' },
                  h('div', { class: 'headline' }, h('a', { href: '#', style: { color: 'inherit' }, title: commit.body ? `${commit.headline}\n\n${commit.body}` : commit.headline, onClick: external(commit.url) }, commit.headline)),
                  h('div', { class: 'sub' }, avatar(commit.author.avatar, 16, commit.author.login), h('strong', {}, commit.author.login), 'fez commit', time(commit.at)),
                ),
                CHECK_ROLLUP[commit.checks] && statusIcon(CHECK_ROLLUP[commit.checks]),
                h('button', { class: 'btn sm mono', title: 'Copiar o SHA completo', onClick: () => send('copy', { text: commit.sha }) }, commit.short, icon('copy')),
                h('button', { class: 'btn sm claude icon-only', title: 'Explicar este commit com Claude', onClick: () => askClaude('ask', pr, `explique o commit ${commit.sha} (“${commit.headline}”) desta PR: o que mudou e se há risco.`) }, icon('sparkle-fill')),
              ),
            ),
          ),
        ),
      ),
    );
  }

  function checksTab(pr) {
    const list = pr.checksList;
    if (!list.length) return h('div', { class: 'placeholder', style: { height: 'auto', padding: '48px' } }, icon('checklist'), h('h2', {}, 'Nenhum check neste commit'), h('p', {}, 'O repositório não rodou workflows nem status para o último commit.'));
    const groups = new Map();
    for (const check of list) {
      const key = check.group || 'Status externos';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(check);
    }
    const allRuns = [...new Set(list.filter((one) => one.runId).map((one) => one.runId))];
    const failed = list.filter((one) => one.state === 'failed').length;
    return h(
      'div',
      {},
      h(
        'div',
        { class: 'files-toolbar' },
        h('strong', {}, `${list.length} checks`),
        h('span', { class: 'muted' }, `${list.filter((one) => one.state === 'ok').length} ok · ${failed} falharam · ${list.filter((one) => one.state === 'running').length} rodando`),
        h('span', { style: { flex: '1' } }),
        failed > 0 && h('button', { class: 'btn sm claude solid', onClick: () => askClaude('ci', pr) }, icon('sparkle-fill'), 'Diagnosticar com Claude'),
        pr.failedRunIds.length > 0 && h('button', { class: 'btn sm', onClick: () => act('rerun', { runIds: pr.failedRunIds }, 'Jobs que falharam rodando de novo.') }, icon('sync'), 'Re-rodar falhos'),
        allRuns.length > 0 && h('button', { class: 'btn sm', onClick: () => confirmModal({ title: 'Re-rodar todos os workflows?', text: `${allRuns.length} execução(ões) serão disparadas de novo.`, confirmLabel: 'Re-rodar tudo', onConfirm: () => act('rerunAll', { runIds: allRuns }, 'Workflows rodando de novo.') }) }, icon('play'), 'Re-rodar todos'),
      ),
      [...groups.entries()].map(([name, checks]) => {
        const runId = checks.find((one) => one.runId)?.runId;
        return h(
          'div',
          { class: 'checks-group' },
          h(
            'div',
            { class: 'box-header' },
            icon('workflow'),
            h('span', { style: { flex: '1' } }, name, checks[0].event && h('span', { class: 'muted' }, ` · ${checks[0].event}`)),
            h('span', { class: 'muted' }, `${checks.filter((one) => one.state === 'ok').length}/${checks.length} ok`),
            runId && h('a', { href: '#', onClick: external(`https://github.com/${pr.nameWithOwner}/actions/runs/${runId}`) }, 'Ver execução'),
          ),
          checks.map(checkRow),
        );
      }),
    );
  }

  function parsePatch(patch) {
    const rows = [];
    let oldLine = 0;
    let newLine = 0;
    for (const line of patch.split('\n')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        rows.push({ kind: 'hunk', text: line });
      } else if (line.startsWith('+')) {
        rows.push({ kind: 'add', text: line.slice(1), newLine: newLine++ });
      } else if (line.startsWith('-')) {
        rows.push({ kind: 'del', text: line.slice(1), oldLine: oldLine++ });
      } else if (line.startsWith('\\')) {
        rows.push({ kind: 'hunk', text: line });
      } else {
        rows.push({ kind: 'ctx', text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
      }
    }
    return rows;
  }

  function inlineCommentForm(pr, file, rowData, side, line, anchorRow) {
    const existing = anchorRow.nextElementSibling;
    if (existing?.classList.contains('comment-form-row')) {
      existing.querySelector('textarea')?.focus();
      return;
    }
    const { tabs, body, area } = writer({ placeholder: 'Comente nesta linha (sai como comentário de review com a sua conta)', rows: 4 });
    const formRow = h('tr', { class: 'inline-row comment-form-row' });
    const submit = () => {
      if (!area.value.trim()) return;
      act('lineComment', { body: area.value.trim(), commitId: pr.headOid, path: file.path, line, side }, 'Comentário de linha enviado.', { keepFiles: false });
    };
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) submit();
    });
    formRow.append(
      h(
        'td',
        { colspan: 3 },
        h(
          'div',
          { class: 'editor', style: { maxWidth: '920px' } },
          tabs,
          body,
          h(
            'div',
            { class: 'write-foot' },
            h('span', { class: 'hint' }, `${file.path} · linha ${line} (${side === 'LEFT' ? 'versão antiga' : 'versão nova'})`),
            h(
              'button',
              {
                class: 'btn sm claude',
                onClick: () => askClaude('ask', pr, `sobre a linha ${line} de \`${file.path}\` nesta PR (“${rowData.text.trim()}”): ${area.value.trim() || 'explique o que ela faz e se há risco.'}`),
              },
              icon('sparkle-fill'),
              'Perguntar ao Claude',
            ),
            h('button', { class: 'btn sm', onClick: () => formRow.remove() }, 'Cancelar'),
            h('button', { class: 'btn sm primary', onClick: submit }, 'Comentar'),
          ),
        ),
      ),
    );
    anchorRow.after(formRow);
    area.focus();
  }

  function diffTable(pr, file) {
    const rows = parsePatch(file.patch);
    const threads = pr.threads.filter((thread) => thread.path === file.path);
    const placed = new Set();
    const table = h('table', { class: 'diff' }, h('colgroup', {}, h('col', { class: 'num' }), h('col', { class: 'num' }), h('col', {})));
    const tbody = h('tbody');
    table.append(tbody);
    const outdated = threads.filter((thread) => thread.outdated || !thread.line);
    if (outdated.length) {
      tbody.append(h('tr', { class: 'inline-row' }, h('td', { colspan: 3 }, h('div', { class: 'muted', style: { fontSize: '12px', marginBottom: '4px' } }, 'Comentários em versões anteriores deste arquivo'), outdated.map((thread) => threadView(thread, pr, { showHunk: true, inFile: true })))));
      outdated.forEach((thread) => placed.add(thread.id));
    }
    for (const rowData of rows) {
      if (rowData.kind === 'hunk') {
        tbody.append(h('tr', { class: 'hunk' }, h('td', { class: 'num' }), h('td', { class: 'num' }), h('td', { class: 'code' }, rowData.text)));
        continue;
      }
      const side = rowData.kind === 'del' ? 'LEFT' : 'RIGHT';
      const line = side === 'LEFT' ? rowData.oldLine : rowData.newLine;
      const sign = { add: '+', del: '-', ctx: ' ' }[rowData.kind];
      const tr = h('tr', { class: rowData.kind });
      const addButton = pr.state === 'OPEN' && h('button', { class: 'add-comment', title: 'Comentar nesta linha', onClick: () => inlineCommentForm(pr, file, rowData, side, line, tr) }, icon('plus'));
      tr.append(h('td', { class: 'num' }, rowData.oldLine ?? ''), h('td', { class: 'num' }, rowData.newLine ?? '', addButton), h('td', { class: 'code', 'data-sign': sign }, rowData.text || ' '));
      tbody.append(tr);
      const here = threads.filter((thread) => !placed.has(thread.id) && thread.line === line && (thread.side ?? 'RIGHT') === side);
      if (here.length) {
        here.forEach((thread) => placed.add(thread.id));
        tbody.append(h('tr', { class: 'inline-row' }, h('td', { colspan: 3 }, here.map((thread) => threadView(thread, pr, { inFile: true })))));
      }
    }
    const rest = threads.filter((thread) => !placed.has(thread.id));
    if (rest.length) tbody.append(h('tr', { class: 'inline-row' }, h('td', { colspan: 3 }, h('div', { class: 'muted', style: { fontSize: '12px', marginBottom: '4px' } }, 'Comentários fora do trecho exibido'), rest.map((thread) => threadView(thread, pr, { showHunk: true, inFile: true })))));
    return h('div', { class: 'diff-scroll' }, table);
  }

  function isFileOpen(file, index) {
    if (state.fileOpen.has(file.path)) return state.fileOpen.get(file.path);
    return !file.viewed && index < 40 && file.patch.length < 120000;
  }

  function fileView(pr, file, index) {
    const open = isFileOpen(file, index);
    const threadCount = pr.threads.filter((thread) => thread.path === file.path).length;
    const toggle = () => {
      state.fileOpen.set(file.path, !open);
      el.replaceWith(fileView(pr, file, index));
    };
    const viewedBox = h('input', { type: 'checkbox', checked: file.viewed });
    const statusText = { added: 'adicionado', removed: 'removido', renamed: 'renomeado', copied: 'copiado' }[file.status];
    const el = h(
      'div',
      { class: `file${open ? '' : ' collapsed'}`, id: `file-${index}` },
      h(
        'div',
        { class: 'file-header' },
        h('button', { class: 'btn xs invisible icon-only', title: open ? 'Recolher' : 'Expandir', onClick: toggle }, icon(open ? 'chevron-down' : 'chevron-right')),
        h('span', { class: 'path', title: file.path, onClick: toggle }, file.previous ? `${file.previous} → ${file.path}` : file.path),
        statusText && h('span', { class: 'pill-badge' }, statusText),
        threadCount > 0 && h('span', { class: 'muted', title: 'Conversas de review neste arquivo' }, icon('comment'), ` ${threadCount}`),
        diffstat(file.additions, file.deletions),
        h('button', { class: 'btn xs claude icon-only', title: 'Perguntar ao Claude sobre este arquivo', onClick: () => askClaude('ask', pr, `explique o que mudou em \`${file.path}\` nesta PR e se há risco nessa mudança.`) }, icon('sparkle-fill')),
        h('button', { class: 'btn xs invisible icon-only', title: 'Abrir o arquivo no GitHub', onClick: external(`https://github.com/${pr.headRepo}/blob/${pr.headOid}/${file.path}`) }, icon('link-external')),
        h(
          'label',
          {
            class: `viewed${file.viewed ? ' on' : ''}`,
            title: 'Marcar como visto (sincroniza com o GitHub)',
            onClick: async (event) => {
              event.preventDefault();
              const next = !file.viewed;
              file.viewed = next;
              state.fileOpen.set(file.path, !next);
              el.replaceWith(fileView(pr, file, index));
              updateViewedProgress(pr);
              try {
                await call('action', { kind: next ? 'markViewed' : 'unmarkViewed', payload: { variables: { id: pr.id, path: file.path } } });
              } catch (error) {
                file.viewed = !next;
                toast(`Não marquei como visto: ${error.message}`, 'bad');
              }
            },
          },
          viewedBox,
          'Visto',
        ),
      ),
      open && (file.patch ? diffTable(pr, file) : h('div', { class: 'file-note' }, 'Diff grande demais ou arquivo binário. ', h('a', { href: '#', onClick: external(`${pr.url}/files`) }, 'Ver no GitHub'))),
    );
    return el;
  }

  let viewedProgressEl;

  function updateViewedProgress(pr) {
    const files = state.files[pr.url] ?? [];
    const seen = files.filter((one) => one.viewed).length;
    viewedProgressEl?.replaceChildren(h('span', { class: 'bar' }, h('span', { style: { width: `${files.length ? (seen / files.length) * 100 : 0}%` } })), `${seen} / ${files.length} arquivos vistos`);
  }

  function buildTree(files) {
    const root = { dirs: new Map(), files: [] };
    files.forEach((file, index) => {
      const parts = file.path.split('/');
      let node = root;
      for (const part of parts.slice(0, -1)) {
        if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
        node = node.dirs.get(part);
      }
      node.files.push({ name: parts[parts.length - 1], file, index });
    });
    return root;
  }

  function treeView(node, depth) {
    const nodes = [];
    for (const [name, child] of [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      let label = name;
      let current = child;
      while (current.files.length === 0 && current.dirs.size === 1) {
        const [[nextName, next]] = [...current.dirs.entries()];
        label = `${label}/${nextName}`;
        current = next;
      }
      nodes.push(h('div', { class: 'tree-item dir', style: { paddingLeft: `${8 + depth * 12}px` } }, icon('file-directory'), h('span', { class: 'name' }, label)));
      nodes.push(...treeView(current, depth + 1));
    }
    for (const entry of node.files.sort((a, b) => a.name.localeCompare(b.name))) {
      const tone = { added: 'fg-success', removed: 'fg-danger' }[entry.file.status] ?? '';
      nodes.push(
        h(
          'div',
          {
            class: `tree-item${entry.file.viewed ? ' viewed' : ''}`,
            style: { paddingLeft: `${8 + depth * 12}px` },
            title: entry.file.path,
            onClick: () => document.getElementById(`file-${entry.index}`)?.scrollIntoView({ block: 'start' }),
          },
          icon('file', tone),
          h('span', { class: 'name' }, entry.name),
        ),
      );
    }
    return nodes;
  }

  function reviewPopover(anchor, pr) {
    const { tabs, body, area } = writer({ placeholder: 'Deixe um comentário', rows: 6 });
    const own = pr.isMine;
    let choice = 'comment';
    const option = (value, title, help, disabled) =>
      h(
        'label',
        { class: `radio${disabled ? ' disabled' : ''}` },
        h('input', {
          type: 'radio',
          name: 'review-kind',
          value,
          disabled,
          checked: value === choice,
          onChange: () => {
            choice = value;
          },
        }),
        h('span', {}, h('strong', {}, title), h('small', {}, help)),
      );
    const submit = () => {
      const text = area.value.trim();
      if (choice === 'requestChanges' && !text) return toast('Pedir mudanças exige um comentário.', 'bad');
      if (choice === 'comment' && !text) return toast('Escreva o comentário da review.', 'bad');
      const kind = { comment: 'reviewComment', approve: 'approve', requestChanges: 'requestChanges' }[choice];
      const done = { comment: 'Review enviada.', approve: 'Pull request aprovada.', requestChanges: 'Mudanças solicitadas.' }[choice];
      act(kind, { body: text }, done);
    };
    const content = h(
      'div',
      { class: 'popover review' },
      h('div', { class: 'popover-head' }, 'Concluir a review', h('button', { class: 'btn xs invisible icon-only', onClick: closePopover }, icon('x'))),
      h(
        'div',
        { class: 'body' },
        h('div', { class: 'editor' }, tabs, body),
        option('comment', 'Comentar', 'Feedback geral, sem aprovar explicitamente.'),
        option('approve', 'Aprovar', own ? 'Você não pode aprovar a própria pull request.' : 'Feedback e aprovação para o merge.', own),
        option('requestChanges', 'Pedir mudanças', own ? 'Você não pode pedir mudanças na própria pull request.' : 'Feedback que precisa ser tratado antes do merge.', own),
      ),
      h(
        'div',
        { class: 'popover-foot' },
        h('button', { class: 'btn sm claude', onClick: () => askClaude('review', pr) }, icon('sparkle-fill'), 'Revisar com Claude'),
        h('span', { style: { flex: '1' } }),
        h('button', { class: 'btn sm primary', onClick: submit }, 'Enviar review'),
      ),
    );
    openPopover(anchor, content);
  }

  function filesTab(pr) {
    const files = state.files[pr.url];
    if (!files) return h('div', { class: 'placeholder', style: { height: 'auto', padding: '48px' } }, h('span', { class: 'spinner' }), h('p', {}, `Carregando ${pr.changedFiles} arquivo(s)…`));
    const needle = state.fileFilter.trim().toLowerCase();
    const shown = files.map((file, index) => ({ file, index })).filter(({ file }) => !needle || file.path.toLowerCase().includes(needle));
    viewedProgressEl = h('span', { class: 'viewed-progress' });
    const list = h('div', {});
    const drawList = () => {
      const filtered = files.map((file, index) => ({ file, index })).filter(({ file }) => !state.fileFilter || file.path.toLowerCase().includes(state.fileFilter.trim().toLowerCase()));
      list.replaceChildren(...(filtered.length ? filtered.map(({ file, index }) => fileView(pr, file, index)) : [h('div', { class: 'empty-row' }, 'Nenhum arquivo com esse nome.')]));
      tree.replaceChildren(tree.firstChild, ...treeView(buildTree(filtered.map(({ file }) => file)), 0));
    };
    const filterInput = h('input', {
      type: 'search',
      placeholder: 'Filtrar arquivos',
      value: state.fileFilter,
      onInput: (event) => {
        state.fileFilter = event.target.value;
        drawList();
      },
    });
    const tree = h('div', { class: 'file-tree' }, h('div', { class: 'tree-filter' }, filterInput));
    const setAll = (open) => {
      files.forEach((file) => state.fileOpen.set(file.path, open));
      drawList();
    };
    const toolbar = h(
      'div',
      { class: 'files-toolbar' },
      h('strong', {}, `${files.length} arquivo(s)`),
      files.length < pr.changedFiles && h('span', { class: 'fg-attention' }, `(o GitHub limita a ${files.length} de ${pr.changedFiles})`),
      viewedProgressEl,
      h('button', { class: 'btn sm invisible', onClick: () => setAll(true) }, icon('unfold'), 'Expandir tudo'),
      h('button', { class: 'btn sm invisible', onClick: () => setAll(false) }, icon('fold'), 'Recolher tudo'),
      h('span', { style: { flex: '1' } }),
      h('button', { class: 'btn sm claude', onClick: () => askClaude('review', pr) }, icon('sparkle-fill'), 'Revisar com Claude'),
      pr.state === 'OPEN' && h('button', { class: 'btn sm primary', onClick: (event) => reviewPopover(event.currentTarget, pr) }, 'Concluir review', icon('chevron-down')),
    );
    drawList();
    updateViewedProgress(pr);
    void shown;
    return h('div', {}, toolbar, h('div', { class: 'files-layout' }, tree, list));
  }

  function titleBlock(pr) {
    if (state.editingTitle) {
      const input = h('input', { type: 'text', value: pr.title });
      const save = () => {
        const title = input.value.trim();
        if (!title || title === pr.title) {
          state.editingTitle = false;
          renderDetail();
          return;
        }
        act('editTitle', { title }, 'Título atualizado.').then((ok) => {
          if (ok) state.editingTitle = false;
        });
      };
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') save();
        if (event.key === 'Escape') {
          state.editingTitle = false;
          renderDetail();
        }
      });
      setTimeout(() => input.focus(), 0);
      return h(
        'div',
        { class: 'title-edit' },
        input,
        h('button', { class: 'btn', onClick: save }, 'Salvar'),
        h(
          'button',
          {
            class: 'btn invisible',
            onClick: () => {
              state.editingTitle = false;
              renderDetail();
            },
          },
          'Cancelar',
        ),
      );
    }
    return h(
      'div',
      { class: 'pr-title' },
      h('h1', {}, pr.title, ' ', h('span', { class: 'number' }, `#${pr.number}`)),
      h(
        'div',
        { class: 'actions' },
        pr.can.update &&
          h(
            'button',
            {
              class: 'btn sm',
              onClick: () => {
                state.editingTitle = true;
                renderDetail();
              },
            },
            'Editar',
          ),
        h('button', { class: 'btn sm icon-only', title: 'Recarregar', onClick: () => loadDetail() }, state.detailLoading ? h('span', { class: 'spinner' }) : icon('sync')),
        h('button', { class: 'btn sm icon-only', title: 'Copiar link', onClick: () => send('copy', { text: pr.url }) }, icon('copy')),
        h('button', { class: 'btn sm', onClick: external(pr.url) }, icon('link-external'), 'GitHub'),
      ),
    );
  }

  function metaLine(pr) {
    const commits = `${pr.commitCount} commit${pr.commitCount === 1 ? '' : 's'}`;
    return h(
      'div',
      { class: 'pr-meta' },
      stateBadge(pr),
      h(
        'span',
        {},
        h('strong', {}, pr.author),
        pr.merged ? ` fez merge de ${commits} em ` : ` quer fazer merge de ${commits} em `,
        h('span', { class: 'branch' }, pr.base),
        ' a partir de ',
        h('span', { class: 'branch', title: pr.head }, pr.head),
      ),
      h('button', { class: 'btn xs invisible icon-only', title: 'Copiar o nome da branch', onClick: () => send('copy', { text: pr.head }) }, icon('copy')),
      h('span', { class: 'muted' }, '· aberta ', time(pr.createdAt), ' · atualizada ', time(pr.updatedAt)),
      taskChips(pr),
    );
  }

  function quickReview(pr, kind) {
    const titles = { approve: `Aprovar ${pr.repo} #${pr.number}`, requestChanges: `Pedir mudanças em ${pr.repo} #${pr.number}`, comment: `Comentar em ${pr.repo} #${pr.number}` };
    const labels = { approve: 'Aprovar', requestChanges: 'Pedir mudanças', comment: 'Comentar' };
    const done = { approve: 'Pull request aprovada.', requestChanges: 'Mudanças solicitadas.', comment: 'Comentário enviado.' };
    const required = kind !== 'approve';
    const { tabs, body, area } = writer({ placeholder: required ? 'Obrigatório' : 'Comentário opcional', rows: 6 });
    const go = () => {
      const text = area.value.trim();
      if (required && !text) return area.focus();
      act(kind, { body: text }, done[kind]);
    };
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) go();
    });
    openModal({
      title: titles[kind],
      wide: true,
      body: h('div', { class: 'modal-body' }, h('div', { class: 'editor' }, tabs, body), h('small', { class: 'muted' }, 'Sai com a sua conta do GitHub. Ctrl+Enter envia.')),
      footer: [
        h('button', { class: 'btn claude left', onClick: () => (area.value.trim() ? askClaude('ask', pr, `melhore este texto de review antes de eu postar, mantendo o sentido:\n\n${area.value.trim()}`) : toast('Escreva o texto primeiro.', 'bad')) }, icon('sparkle-fill'), 'Melhorar com Claude'),
        h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'),
        h('button', { class: `btn ${kind === 'requestChanges' ? 'danger-solid' : 'primary'}`, onClick: go }, labels[kind]),
      ],
    });
    area.focus();
  }

  function quickMerge(pr) {
    const methods = pr.mergeMethods.length ? pr.mergeMethods : ['merge'];
    const preferred = state.settings?.mergeMethod;
    let method = methods.includes(preferred) ? preferred : methods.includes(pr.defaultMergeMethod) ? pr.defaultMergeMethod : methods[0];
    const ready = canMergeNow(pr);
    const canBypass = !ready && pr.can.mergeAsAdmin && !pr.isDraft && pr.mergeState !== 'DIRTY' && !pr.hasConflict;
    const owner = pr.headRepo.split('/')[0];
    const subject = h('input', { type: 'text' });
    const body = h('textarea', { rows: 4 });
    const fill = () => {
      subject.value = method === 'squash' ? `${pr.title} (#${pr.number})` : `Merge pull request #${pr.number} from ${owner}/${pr.head}`;
      body.value = method === 'squash' ? pr.commitList.map((one) => `* ${one.headline}`).join('\n') : pr.title;
    };
    fill();
    const methodSelect = h(
      'select',
      {
        onChange: (event) => {
          method = event.target.value;
          fill();
          texts.style.display = method === 'rebase' ? 'none' : '';
        },
      },
      methods.map((one) => h('option', { value: one }, MERGE_LABEL[one])),
    );
    methodSelect.value = method;
    const texts = h('div', { style: { display: 'grid', gap: '14px' } }, h('div', { class: 'field' }, h('label', {}, 'Título do commit'), subject), h('div', { class: 'field' }, h('label', {}, 'Descrição'), body));
    const bypass = h('input', { type: 'checkbox' });
    const deleteBranch = h('input', { type: 'checkbox' });
    const confirmButton = h('button', { class: 'btn primary', disabled: !ready }, 'Confirmar merge');
    const syncButton = () => {
      confirmButton.disabled = !(ready || bypass.checked);
      confirmButton.className = `btn ${bypass.checked ? 'danger-solid' : 'primary'}`;
      confirmButton.textContent = bypass.checked ? 'Confirmar merge ignorando as regras' : 'Confirmar merge';
    };
    bypass.addEventListener('change', syncButton);
    confirmButton.addEventListener('click', () =>
      act('merge', { method, admin: bypass.checked, subject: method === 'rebase' ? '' : subject.value.trim(), body: method === 'rebase' ? '' : body.value, deleteBranch: deleteBranch.checked }, `Merge da #${pr.number} feito.`, { busyText: 'Fazendo merge…' }),
    );
    openModal({
      title: `Merge de ${pr.repo} #${pr.number}`,
      wide: true,
      body: h(
        'div',
        { class: 'modal-body' },
        h('p', {}, h('span', { class: 'branch' }, pr.head), ' entra em ', h('span', { class: 'branch' }, pr.base), ` (${pr.commitCount} commit${pr.commitCount === 1 ? '' : 's'}).`),
        !ready && h('div', { class: `flash ${canBypass ? 'warn' : 'error'}`, style: { margin: 0 } }, icon('alert'), mergeBlockReason(pr)),
        h('div', { class: 'field' }, h('label', {}, 'Método'), methodSelect),
        texts,
        !pr.isCrossRepository && !pr.deleteBranchOnMerge && h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, deleteBranch, `Excluir a branch ${pr.head} depois do merge`),
        canBypass && h('label', { class: 'fg-danger', style: { display: 'flex', gap: '8px', alignItems: 'center' } }, bypass, icon('shield-lock'), 'Fazer merge sem esperar os requisitos (ignorar as regras da branch)'),
      ),
      footer: [
        !ready && pr.can.enableAutoMerge && !pr.autoMerge && h('button', { class: 'btn left', onClick: () => act('merge', { method, auto: true }, 'Auto-merge ativado.') }, 'Ativar auto-merge'),
        h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'),
        confirmButton,
      ],
    });
    syncButton();
  }

  function githubBar(pr) {
    if (pr.state !== 'OPEN') return undefined;
    const ready = canMergeNow(pr);
    const canBypass = !ready && pr.can.mergeAsAdmin && !pr.isDraft && pr.mergeState !== 'DIRTY' && !pr.hasConflict;
    const canReview = !pr.isMine;
    return h(
      'div',
      { class: 'github-bar' },
      h('span', { class: 'tag' }, icon('git-pull-request'), 'GitHub'),
      canReview && h('button', { class: 'btn sm', title: 'Aprovar (a)', onClick: () => quickReview(pr, 'approve') }, icon('check', 'fg-success'), 'Aprovar'),
      canReview && h('button', { class: 'btn sm', title: 'Pedir mudanças (x)', onClick: () => quickReview(pr, 'requestChanges') }, icon('file-diff', 'fg-danger'), 'Pedir mudanças'),
      h('button', { class: 'btn sm', title: 'Comentar (c)', onClick: () => quickReview(pr, 'comment') }, icon('comment'), 'Comentar'),
      (ready || canBypass) && h('button', { class: `btn sm ${ready ? 'primary' : 'danger'}`, title: 'Merge (m)', onClick: () => quickMerge(pr) }, icon('git-merge'), ready ? 'Merge' : 'Merge (ignorar regras)'),
      pr.mergeState === 'BEHIND' && h('button', { class: 'btn sm', onClick: () => act('updateBranch', {}, 'Branch atualizada com a base.') }, icon('sync'), 'Atualizar branch'),
      pr.failedRunIds.length > 0 && h('button', { class: 'btn sm', onClick: () => act('rerun', { runIds: pr.failedRunIds }, 'Jobs que falharam rodando de novo.') }, icon('sync'), 'Re-rodar CI'),
      pr.isDraft && pr.can.update && h('button', { class: 'btn sm', onClick: () => act('ready', {}, 'Pronta para review.') }, icon('eye'), 'Pronta para review'),
      h('span', { style: { flex: '1' } }),
      h('span', { class: 'muted', style: { fontSize: '12px' } }, ready ? 'Pronta para merge' : mergeBlockReason(pr)),
    );
  }

  const URL_VAR = '$' + '{url}';
  const REVIEWISH = /review|revis|executar-qa|simplify|^verify$|audit|security|seguranca/i;
  const NOT_REVIEW = /animation/i;
  const LEVELS = [
    ['low', 'Rápida'],
    ['medium', 'Média'],
    ['high', 'Profunda'],
    ['xhigh', 'Muito profunda'],
  ];
  const KNOWN_REVIEW = [
    { name: 'code-review', description: 'Bugs e correção no diff da PR, com nível de profundidade', builtin: true },
    { name: 'security-review', description: 'Revisão de segurança das mudanças', builtin: true },
  ];

  function reviewTemplateFor(repo) {
    const prompts = state.settings?.reviewPrompts ?? {};
    const own = Object.entries(prompts).find(([name]) => name.toLowerCase() === String(repo ?? '').toLowerCase());
    return own ? own[1] : (prompts['*'] ?? `/code-review ${URL_VAR}`);
  }

  function reviewCommands(commands) {
    const all = [...commands];
    for (const known of KNOWN_REVIEW) if (!all.some((one) => one.name === known.name)) all.push(known);
    const review = all.filter((one) => REVIEWISH.test(one.name) && !NOT_REVIEW.test(one.name));
    const others = all.filter((one) => !review.includes(one));
    return { review, others };
  }

  function commandTemplate(name, level) {
    return `/${name} ${level ? `${level} ` : ''}${URL_VAR}`;
  }

  async function reviewPicker(anchor, pr) {
    const url = pr.url;
    const chat = chatFor(url);
    const filter = h('input', { type: 'text', placeholder: 'Filtrar skills e comandos' });
    const saveDefault = h('input', { type: 'checkbox' });
    const list = h('div', { class: 'popover-list review-pick' });
    const current = reviewTemplateFor(pr.repo);
    const choose = async (template) => {
      closePopover();
      if (saveDefault.checked) {
        const reviewPrompts = { ...(state.settings?.reviewPrompts ?? {}), [pr.repo]: template };
        state.settings = { ...state.settings, reviewPrompts };
        await call('saveSettings', { settings: { reviewPrompts } });
        toast(`Padrão de review de ${pr.repo}: ${template.split(' ')[0]}`);
      }
      askClaude('review', pr, template);
    };
    const entry = (one) => {
      const isCode = one.name === 'code-review';
      return h(
        'div',
        { class: 'popover-item', title: one.description, onClick: () => choose(commandTemplate(one.name)) },
        h('span', { class: 'check-slot' }, current.startsWith(`/${one.name} `) ? icon('check', 'fg-accent') : ''),
        h(
          'span',
          { class: 'info' },
          h('strong', {}, `/${one.name}`, one.builtin ? h('span', { class: 'muted' }, ' · Claude Code') : ''),
          h('small', {}, one.description || one.hint || ''),
          isCode &&
            h(
              'span',
              { class: 'levels' },
              LEVELS.map(([level, label]) =>
                h(
                  'button',
                  {
                    class: 'btn xs',
                    onClick: (event) => {
                      event.stopPropagation();
                      choose(commandTemplate('code-review', level));
                    },
                  },
                  label,
                ),
              ),
            ),
        ),
      );
    };
    const draw = () => {
      if (!chat.info) {
        list.replaceChildren(h('div', { class: 'empty-row' }, h('span', { class: 'spinner' }), ' Lendo as skills do repositório…'));
        return;
      }
      const needle = filter.value.trim().toLowerCase();
      const match = (one) => !needle || `${one.name} ${one.description}`.toLowerCase().includes(needle);
      const { review, others } = reviewCommands(chat.info.commands ?? []);
      const shownReview = review.filter(match);
      const shownOthers = needle ? others.filter(match).slice(0, 60) : [];
      const nodes = [
        h('div', { class: 'popover-item', onClick: () => choose(current) }, h('span', { class: 'check-slot' }, icon('sparkle-fill', 'fg-muted')), h('span', { class: 'info' }, h('strong', {}, 'Padrão deste repositório'), h('small', {}, current.replace(URL_VAR, '<url>')))),
        shownReview.length > 0 && h('div', { class: 'pick-group' }, 'Revisão'),
        ...shownReview.map(entry),
        shownOthers.length > 0 && h('div', { class: 'pick-group' }, 'Outras skills e comandos'),
        ...shownOthers.map(entry),
        !needle && others.length > 0 && h('div', { class: 'pick-hint muted' }, `Digite para buscar entre mais ${others.length} skills e comandos.`),
        needle && !shownReview.length && !shownOthers.length && h('div', { class: 'empty-row' }, 'Nada encontrado.'),
      ];
      list.replaceChildren(...nodes.filter((node) => node instanceof Node));
    };
    filter.addEventListener('input', draw);
    filter.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && filter.value.trim().startsWith('/')) choose(`${filter.value.trim()} ${URL_VAR}`);
    });
    draw();
    openPopover(
      anchor,
      h(
        'div',
        { class: 'popover', style: { width: '440px' } },
        h('div', { class: 'popover-head' }, `Como revisar ${pr.repo} #${pr.number}`),
        h(
          'div',
          { class: 'popover-filter', style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('span', { class: 'muted' }, 'Revisor'),
          Consensus.engineSwitch(state.settings?.reviewEngines, (reviewEngines) => {
            state.settings = { ...state.settings, reviewEngines };
            call('saveSettings', { settings: { reviewEngines } });
          }),
        ),
        h('div', { class: 'popover-filter' }, filter),
        list,
        h('label', { class: 'popover-foot', style: { justifyContent: 'flex-start', alignItems: 'center', cursor: 'pointer' } }, saveDefault, ` Usar como padrão de ${pr.repo}`),
      ),
    );
    if (!chat.info) {
      await loadChatInfo(url, prRef(pr));
      draw();
    }
  }

  function batchCommandOptions() {
    const seen = new Map();
    for (const one of Object.values(state.chats)) for (const command of one.info?.commands ?? []) if (!seen.has(command.name)) seen.set(command.name, command);
    const { review } = reviewCommands([...seen.values()]);
    const options = [['', 'Padrão de cada repositório']];
    for (const one of review) {
      if (one.name === 'code-review') for (const [level, label] of LEVELS) options.push([commandTemplate(one.name, level), `/code-review · ${label}`]);
      else options.push([commandTemplate(one.name), `/${one.name}`]);
    }
    return options;
  }

  function claudeBar(pr) {
    const failing = ['FAILURE', 'ERROR'].includes(pr.checks);
    const seg = h('span', { class: 'segmented', title: 'Onde o Claude abre' });
    const drawSeg = () =>
      seg.replaceChildren(
        ...[
          ['chat', 'Chat aqui'],
          ['panel', 'Painel'],
          ['terminal', 'Terminal'],
        ].map(([value, text]) =>
          h(
            'button',
            {
              class: claudeTarget() === value ? 'on' : '',
              onClick: () => {
                state.target = value;
                persist();
                drawSeg();
              },
            },
            text,
          ),
        ),
      );
    drawSeg();
    return h(
      'div',
      { class: 'claude-bar' },
      h('span', { class: 'tag' }, icon('sparkle-fill'), 'Claude Code'),
      h('button', { class: `btn sm${state.chatOpen ? ' claude solid' : ' claude'}`, title: 'Abrir ou fechar o chat ao lado', onClick: () => toggleChat() }, icon('comment-discussion'), state.chatOpen ? 'Fechar chat' : 'Chat'),
      h(
        'span',
        { class: 'split' },
        h('button', { class: 'btn sm claude solid', title: `Revisar com ${reviewTemplateFor(pr.repo).split(' ')[0]}`, onClick: () => askClaude('review', pr) }, icon('sparkle-fill'), 'Revisar'),
        h('button', { class: 'btn sm claude solid', title: 'Escolher a skill ou o comando de review', onClick: (event) => reviewPicker(event.currentTarget, pr) }, icon('chevron-down')),
      ),
      outdatedReviewOid(pr) &&
        h(
          'button',
          { class: 'btn sm claude', title: `Chegaram commits depois da revisão do Claude: revisar só ${outdatedReviewOid(pr).slice(0, 7)}..${pr.headOid.slice(0, 7)}`, onClick: () => askClaude('delta', pr) },
          icon('git-commit'),
          'Revisar só o novo',
        ),
      h('button', { class: 'btn sm', onClick: () => askClaude('summary', pr) }, 'Resumir'),
      failing && h('button', { class: 'btn sm', onClick: () => askClaude('ci', pr) }, 'Diagnosticar CI'),
      pr.hasConflict && h('button', { class: 'btn sm', onClick: () => askClaude('conflict', pr) }, 'Resolver conflito'),
      h('button', { class: 'btn sm', onClick: () => askClaude('gitflow', pr) }, 'Git Flow'),
      h('button', { class: 'btn sm', onClick: () => askClaude('checkout', pr) }, 'Checkout'),
      h('button', { class: 'btn sm', onClick: () => askQuestion(pr) }, 'Perguntar…'),
      h('span', { style: { flex: '1' } }),
      seg,
    );
  }

  function chatFor(url) {
    if (!state.chats[url]) state.chats[url] = { items: [], busy: false, live: '', loaded: false };
    return state.chats[url];
  }

  function currentPrRef() {
    const pr = state.detail ?? allItems().find((one) => one.url === state.selected);
    return pr ? prRef(pr) : undefined;
  }

  async function loadChat() {
    const url = state.selected;
    const ref = currentPrRef();
    if (!url || !ref) return renderChat();
    try {
      const { history } = await call('chatHistory', { url, pr: ref });
      const chat = chatFor(url);
      if (!chat.loaded && history.busy && url === state.selected && !state.chatOpen) {
        state.chatOpen = true;
        persist();
        if (state.detail) renderDetail();
      }
      chat.items = history.items;
      chat.busy = history.busy;
      chat.live = history.live;
      chat.sessionId = history.sessionId;
      chat.cwd = history.cwd;
      chat.readOnly = history.readOnly;
      chat.worktree = history.worktree;
      chat.loaded = true;
    } catch (error) {
      toast(`Falha ao carregar o chat: ${error.message}`, 'bad');
    }
    if (url === state.selected) renderChat();
    loadChatInfo(url, ref);
  }

  async function loadChatInfo(url, ref) {
    const chat = chatFor(url);
    if (chat.info || chat.infoLoading) return;
    chat.infoLoading = true;
    try {
      chat.info = (await call('chatInfo', { url, pr: ref })).info;
    } catch {
      chat.info = undefined;
    }
    chat.infoLoading = false;
    if (url === state.selected) renderChat();
  }

  function toggleChat(open) {
    state.chatOpen = open ?? !state.chatOpen;
    persist();
    if (state.chatOpen && state.selected && !chatFor(state.selected).loaded) loadChat();
    renderChat();
    if (state.detail) renderDetail();
  }

  async function chatSend(pr, text, review, engines) {
    const body = text.trim();
    if (!body) return;
    state.chatOpen = true;
    persist();
    if (state.selected !== pr.url) await select(pr.url);
    const chat = chatFor(pr.url);
    chat.busy = !engines || engines.includes('claude');
    renderChat();
    if (state.detail) renderDetail();
    try {
      await call('chatSend', { url: pr.url, pr: prRef(pr), text: body, review: Boolean(review), engines });
    } catch (error) {
      chat.busy = false;
      toast(`O chat falhou: ${error.message}`, 'bad');
      renderChat();
    }
  }

  const TOOL_ICON = { Bash: 'terminal', PowerShell: 'terminal', Read: 'file', Write: 'pencil', Edit: 'pencil', MultiEdit: 'pencil', Grep: 'search', Glob: 'search', WebFetch: 'link-external', WebSearch: 'search', Task: 'people', Agent: 'people', Skill: 'sparkle-fill', TodoWrite: 'checklist' };

  function toolSummary(name, input) {
    if (!input) return '';
    if (input.command) return input.command;
    if (input.file_path) return input.file_path;
    if (input.pattern) return `${input.pattern}${input.path ? ` em ${input.path}` : ''}`;
    if (input.url) return input.url;
    if (input.query) return input.query;
    if (input.description) return input.description;
    if (input.skill) return `/${input.skill}${input.args ? ` ${input.args}` : ''}`;
    if (input.prompt) return input.prompt;
    return JSON.stringify(input).slice(0, 160);
  }

  function toolItem(item, open) {
    const state2 = item.result === undefined ? h('span', { class: 'spinner' }) : item.isError ? icon('x-circle-fill', 'fg-danger') : icon('check-circle-fill', 'fg-success');
    const el = h(
      'div',
      { class: `chat-tool${open ? ' open' : ''}` },
      h(
        'button',
        {
          class: 'chat-tool-head',
          onClick: () => el.replaceWith(toolItem(item, !open)),
        },
        icon(TOOL_ICON[item.name] ?? 'gear', 'fg-muted'),
        h('strong', {}, item.name),
        h('span', { class: 'summary', title: toolSummary(item.name, item.input) }, toolSummary(item.name, item.input)),
        state2,
      ),
      open && h('pre', { class: 'chat-pre' }, JSON.stringify(item.input, null, 2)),
      open && item.result !== undefined && h('pre', { class: `chat-pre${item.isError ? ' bad' : ''}` }, item.result || '(sem saída)'),
    );
    return el;
  }

  function permissionItem(item, url) {
    const answer = (allow, always) => send('chatPermission', { url, requestId: item.requestId, allow, always });
    const decided = { allow: ['check', 'fg-success', 'Permitido'], always: ['check', 'fg-success', 'Permitido sempre neste repositório'], deny: ['x', 'fg-danger', 'Negado'] }[item.decided];
    return h(
      'div',
      { class: `chat-permission${item.decided ? ' decided' : ''}` },
      h('div', { class: 'title' }, icon('shield-lock', 'fg-attention'), h('span', {}, 'O Claude quer usar ', h('strong', {}, item.tool))),
      item.description && h('div', { class: 'muted' }, item.description),
      h('pre', { class: 'chat-pre' }, toolSummary(item.tool, item.input) || JSON.stringify(item.input, null, 2)),
      decided
        ? h('div', { class: decided[1] }, icon(decided[0]), ` ${decided[2]}`)
        : h(
            'div',
            { class: 'row' },
            h('button', { class: 'btn sm primary', onClick: () => answer(true, false) }, 'Permitir'),
            item.canAlways && h('button', { class: 'btn sm', title: 'Grava a regra em .claude/settings.local.json do repositório', onClick: () => answer(true, true) }, 'Sempre neste repositório'),
            h('button', { class: 'btn sm danger', onClick: () => answer(false, false) }, 'Negar'),
          ),
    );
  }

  const VERDICT = /Veredito:\s*\**\s*(APROVAR|PEDIR MUDAN[ÇC]AS|COMENTAR)\**\.?/i;
  const DECISION = {
    approve: { label: 'Aprovar', short: 'aprovar', icon: 'check', tone: 'primary', done: 'Review publicada: aprovada.' },
    requestChanges: { label: 'Pedir mudanças', short: 'pedir mudanças', icon: 'file-diff', tone: 'danger-solid', done: 'Review publicada: mudanças solicitadas.' },
    comment: { label: 'Só comentar', short: 'só comentar', icon: 'comment', tone: 'primary', done: 'Review publicada como comentário.' },
  };

  function verdictOf(text) {
    const match = VERDICT.exec(String(text ?? ''));
    if (!match) return undefined;
    const word = match[1].toUpperCase();
    if (word === 'APROVAR') return 'approve';
    if (word.startsWith('PEDIR')) return 'requestChanges';
    return 'comment';
  }

  function lastAnswer(chat) {
    const items = chat.items;
    const engine = Consensus.lastAnswer(items);
    if (engine !== undefined) return engine || undefined;
    const last = items.length - 1;
    if (last < 0 || items[last].role !== 'result' || items[last].isError) return undefined;
    for (let i = last - 1; i >= 0; i--) {
      if (items[i].role === 'user') return undefined;
      if (items[i].role === 'assistant' && items[i].text.trim()) return items[i].text;
    }
    return undefined;
  }

  function reviewBody(text) {
    return text.replace(new RegExp(`\\n*${VERDICT.source}\\s*$`, 'i'), '').trim();
  }

  function publishBar(chat, url) {
    const text = lastAnswer(chat);
    const pr = state.detail?.url === url ? state.detail : undefined;
    if (!text || !pr) return undefined;
    const suggested = verdictOf(text);
    const decide = suggested ?? 'comment';
    const found = Findings.parseFindings(text).findings ?? [];
    const count = found.length;
    const bySeverity = ['crítica', 'alta', 'média', 'baixa'].map((level) => [level, found.filter((one) => one.severity === level).length]).filter(([, n]) => n);
    return h(
      'div',
      { class: 'publish-bar' },
      h('span', { class: 'muted' }, icon('git-pull-request'), suggested ? ` ${Consensus.author(chat.items)} sugere ${DECISION[suggested].short}` : ' Publicar no GitHub', count ? ` · ${plural(count, 'achado na linha', 'achados na linha')}` : '', bySeverity.length ? ` (${bySeverity.map(([level, n]) => `${n} ${level}`).join(', ')})` : ''),
      h('span', { style: { flex: '1' } }),
      h('button', { class: 'btn xs', title: 'Publica a resposta como review de comentário, sem aprovar nem pedir mudanças', onClick: () => publishReview(pr, text, 'comment') }, icon('comment'), 'Só comentar'),
      h(
        'button',
        { class: `btn xs ${decide === 'requestChanges' ? 'danger-solid' : 'primary'}`, title: 'Publica a resposta com a decisão sugerida; você pode trocar antes de enviar', onClick: () => publishReview(pr, text, decide) },
        icon(DECISION[decide].icon),
        decide === 'comment' ? 'Comentar e decidir' : `Comentar e ${DECISION[decide].short}`,
      ),
    );
  }

  function plural(count, one, many) {
    return `${count} ${count === 1 ? one : many}`;
  }

  const SEVERITY_TONE = { crítica: 'danger', alta: 'danger', média: 'attention', baixa: '' };

  function findingPlace(finding) {
    return `${finding.path}:${finding.line}${finding.side === 'LEFT' ? ' (linha removida)' : ''}`;
  }

  function findingHeadline(body) {
    const line = String(body).split('\n').find((one) => one.trim()) ?? '';
    const plain = line.replace(/[`*_>#]/g, '').trim();
    return plain.length > 160 ? `${plain.slice(0, 157)}…` : plain;
  }

  function findingsSummary(findings) {
    if (!findings.length) return h('div', { class: 'chat-note' }, icon('check', 'fg-success'), ' Nenhum achado para comentar na linha.');
    return h(
      'div',
      { class: 'findings' },
      h('div', { class: 'findings-head' }, icon('comment'), ` ${plural(findings.length, 'achado vira comentário na linha', 'achados viram comentário na linha')} ao publicar`),
      findings.map((finding) =>
        h(
          'div',
          { class: 'finding-row', title: finding.body },
          h('span', { class: `pill-badge ${SEVERITY_TONE[finding.severity] ?? ''}` }, finding.severity),
          Consensus.originPill(finding),
          h('code', { class: 'finding-loc' }, findingPlace(finding)),
          h('span', { class: 'finding-text' }, findingHeadline(finding.body)),
        ),
      ),
    );
  }

  function assistantItem(text) {
    const parsed = Findings.parseFindings(text);
    if (parsed.error) {
      return h('div', { class: 'chat-assistant' }, md(text), h('div', { class: 'chat-note fg-attention' }, icon('alert'), ` ${parsed.error} Ao publicar, a review sai só com o texto.`));
    }
    return h('div', { class: 'chat-assistant' }, md(parsed.text), parsed.findings && findingsSummary(parsed.findings));
  }

  function findingEditor(finding, located) {
    const box = h('input', { type: 'checkbox', checked: finding.on });
    const area = h('textarea', { rows: Math.min(8, Math.max(3, finding.body.split('\n').length + 1)), value: finding.body });
    const item = h('div', { class: `finding-item${finding.on ? '' : ' off'}` });
    box.addEventListener('change', () => {
      finding.on = box.checked;
      item.classList.toggle('off', !finding.on);
    });
    area.addEventListener('input', () => (finding.body = area.value));
    let where;
    if (!located) where = h('span', { class: 'muted' }, h('span', { class: 'spinner' }), ' conferindo o diff…');
    else if (located.inDiff) where = h('span', { class: 'fg-success' }, icon('check'), ' na linha');
    else where = h('span', { class: 'fg-attention', title: located.reason }, icon('alert'), ` fora do diff (${located.reason}): vai no corpo da review`);
    item.append(
      h(
        'div',
        { class: 'finding-item-head' },
        h('label', { class: 'finding-check' }, box, h('span', { class: `pill-badge ${SEVERITY_TONE[finding.severity] ?? ''}` }, finding.severity), Consensus.originPill(finding), h('code', { class: 'finding-loc' }, findingPlace(located ?? finding))),
        h('span', { style: { flex: '1' } }),
        where,
      ),
      area,
    );
    return item;
  }

  async function diffFiles(pr) {
    if (state.files[pr.url]) return state.files[pr.url];
    const { files } = await call('files', { url: pr.url, nameWithOwner: pr.nameWithOwner, number: pr.number });
    state.files[pr.url] = files;
    return files;
  }

  function publishReview(pr, text, initial) {
    const parsed = Findings.parseFindings(text);
    if (!parsed.findings?.length) return publishText(pr, text, initial);
    let decision = initial;
    let located;
    const suggested = verdictOf(text);
    const findings = parsed.findings.map((finding) => ({ ...finding, on: true }));
    const { tabs, body, area } = writer({ value: reviewBody(parsed.text), rows: 8 });
    const list = h('div', { class: 'finding-list' });
    const outsideNote = h('small', { class: 'muted' });
    const drawList = () => {
      list.replaceChildren(...findings.map((finding, index) => findingEditor(finding, located?.[index])));
      const outside = located?.filter((one) => !one.inDiff).length ?? 0;
      outsideNote.textContent = outside ? `${plural(outside, 'achado fora do diff entra', 'achados fora do diff entram')} no fim do resumo, com arquivo:linha.` : '';
    };
    drawList();
    diffFiles(pr)
      .then((files) => {
        located = Findings.locate(findings, files);
        drawList();
      })
      .catch((error) => {
        list.prepend(h('div', { class: 'chat-note fg-danger' }, icon('alert'), ` Não consegui ler o diff (${error.message}). Ao publicar, a extensão confere de novo.`));
      });
    const seg = h('span', { class: 'segmented' });
    const submit = h('button', {});
    const draw = () => {
      seg.replaceChildren(
        ...Object.entries(DECISION).map(([key, look]) =>
          h(
            'button',
            {
              class: decision === key ? 'on' : '',
              onClick: () => {
                decision = key;
                draw();
              },
            },
            icon(look.icon),
            look.label,
            suggested === key ? ' (sugerido)' : '',
          ),
        ),
      );
      submit.className = `btn ${DECISION[decision].tone}`;
      submit.replaceChildren(icon(DECISION[decision].icon), decision === 'comment' ? 'Publicar comentário' : `Publicar e ${DECISION[decision].short}`);
    };
    draw();
    const go = () => {
      const summary = area.value.trim();
      if (decision !== 'approve' && !summary) return area.focus();
      const chosen = findings.filter((one) => one.on && one.body.trim()).map(({ on, ...one }) => ({ ...one, body: one.body.trim() }));
      if (!chosen.length) return act(decision === 'comment' ? 'reviewComment' : decision, { body: summary }, DECISION[decision].done);
      const inline = located ? Findings.locate(chosen, state.files[pr.url] ?? []).filter((one) => one.inDiff).length : undefined;
      const done = inline === undefined ? DECISION[decision].done : `${DECISION[decision].done} ${plural(inline, 'comentário na linha', 'comentários na linha')}.`;
      act('submitReview', { decision, summary, findings: chosen }, done);
    };
    submit.addEventListener('click', go);
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) go();
    });
    openModal({
      title: `Publicar a review em ${pr.repo} #${pr.number}`,
      wide: true,
      body: h(
        'div',
        { class: 'modal-body' },
        h('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } }, h('span', { class: 'muted' }, 'Decisão'), seg),
        h('div', { class: 'field' }, h('label', {}, 'Resumo (corpo da review)'), h('div', { class: 'editor' }, tabs, body), outsideNote),
        h('div', { class: 'field' }, h('label', {}, `Comentários na linha (${findings.length})`), list),
        h('small', { class: 'muted' }, 'Sai uma review só, com o resumo e os comentários marcados, pela sua conta do GitHub. Ctrl+Enter no resumo publica.'),
      ),
      footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), submit],
    });
    area.focus();
  }

  function publishText(pr, text, initial) {
    let decision = initial;
    const suggested = verdictOf(text);
    const { tabs, body, area } = writer({ value: reviewBody(Findings.parseFindings(text).text), rows: 14 });
    const seg = h('span', { class: 'segmented' });
    const submit = h('button', {});
    const draw = () => {
      seg.replaceChildren(
        ...Object.entries(DECISION).map(([key, look]) =>
          h(
            'button',
            {
              class: decision === key ? 'on' : '',
              onClick: () => {
                decision = key;
                draw();
              },
            },
            icon(look.icon),
            look.label,
            suggested === key ? ' (sugerido)' : '',
          ),
        ),
      );
      submit.className = `btn ${DECISION[decision].tone}`;
      submit.replaceChildren(icon(DECISION[decision].icon), decision === 'comment' ? 'Publicar comentário' : `Publicar e ${DECISION[decision].short}`);
    };
    draw();
    const go = () => {
      const value = area.value.trim();
      if (decision !== 'approve' && !value) return area.focus();
      act(decision === 'comment' ? 'reviewComment' : decision, { body: value }, DECISION[decision].done);
    };
    submit.addEventListener('click', go);
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) go();
    });
    openModal({
      title: `Publicar a review em ${pr.repo} #${pr.number}`,
      wide: true,
      body: h(
        'div',
        { class: 'modal-body' },
        h('div', { class: 'row', style: { gap: '8px', alignItems: 'center', marginBottom: '10px' } }, h('span', { class: 'muted' }, 'Decisão'), seg),
        h('div', { class: 'editor' }, tabs, body),
        h('small', { class: 'muted' }, 'Texto da resposta do Claude, editável. Sai com a sua conta do GitHub. Ctrl+Enter publica.'),
      ),
      footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), submit],
    });
    area.focus();
  }

  function chatItemView(item, url) {
    switch (item.role) {
      case 'user':
        if (item.auto) return h('div', { class: 'chat-note', title: item.text }, icon('checklist'), ' Consolidando: veredito, achados por severidade e regras do repositório conferidas');
        return h('div', { class: 'chat-user' }, md(item.text));
      case 'assistant':
        return assistantItem(item.text);
      case 'codex':
        return Consensus.codexCard(item, assistantItem);
      case 'consensus':
        return Consensus.consensusCard(item);
      case 'tool':
        return toolItem(item, false);
      case 'permission':
        return permissionItem(item, url);
      case 'result': {
        const seconds = item.ms ? elapsed(item.ms) : '';
        const cost = typeof item.cost === 'number' ? ` · ${money(item.cost)}` : '';
        if (item.isError) return h('div', { class: 'chat-note fg-danger' }, icon('alert'), ` ${item.subtype === 'error_max_turns' ? 'Parou no limite de turnos.' : item.text || 'Terminou com erro.'}${cost}`);
        return h('div', { class: 'chat-note', title: 'Tempo e custo informados pelo Claude Code para esta resposta' }, icon('check', 'fg-success'), ` Pronto${seconds ? ` em ${seconds}` : ''}${cost}`);
      }
      case 'error':
        return h('div', { class: 'chat-note fg-danger' }, icon('alert'), ` ${item.text}`);
      default:
        return undefined;
    }
  }

  let liveEl;
  let liveScheduled = false;
  let chatScroll;

  function scheduleLive() {
    if (liveScheduled) return;
    liveScheduled = true;
    requestAnimationFrame(() => {
      liveScheduled = false;
      const chat = chatFor(state.selected);
      if (!liveEl) return renderChat();
      const stick = nearBottom();
      liveEl.replaceChildren(chat.live ? md(Findings.liveText(chat.live)) : '');
      liveEl.style.display = chat.live ? '' : 'none';
      if (stick) scrollChatToBottom();
    });
  }

  function nearBottom() {
    return !chatScroll || chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 80;
  }

  function scrollChatToBottom() {
    if (chatScroll) chatScroll.scrollTop = chatScroll.scrollHeight;
  }

  const CHAT_MODES = [
    ['auto', 'Auto'],
    ['default', 'Perguntar antes'],
    ['acceptEdits', 'Aceitar edições'],
    ['plan', 'Só planejar'],
  ];

  function chatModeSelect() {
    const current = state.settings?.chatPermissionMode ?? 'auto';
    const el = h(
      'select',
      {
        class: 'chat-mode',
        title: 'Modo de permissão do Claude neste chat (vale também para os outros chats)',
        onChange: (event) => {
          const mode = event.target.value;
          if (state.settings) state.settings.chatPermissionMode = mode;
          send('chatMode', { mode });
          toast(`Modo do chat: ${CHAT_MODES.find(([value]) => value === mode)?.[1]}.`);
        },
      },
      CHAT_MODES.map(([value, text]) => h('option', { value }, text)),
    );
    el.value = CHAT_MODES.some(([value]) => value === current) ? current : 'auto';
    return el;
  }

  function modelLabel(label) {
    return String(label ?? '')
      .replace(/^Default (recommended)/i, 'Padrão (recomendado)')
      .replace(/^Default/i, 'Padrão');
  }

  function chatModelSelect(chat) {
    const models = chat.info?.models ?? [];
    if (!models.length) return undefined;
    const el = h(
      'select',
      {
        title: 'Modelo do Claude neste chat',
        onChange: (event) => {
          const model = event.target.value;
          for (const one of Object.values(state.chats)) if (one.info) one.info.model = model;
          send('chatModel', { model });
          toast(`Modelo: ${modelLabel(models.find((one) => one.value === model)?.label ?? model)}.`);
        },
      },
      models.map((one) => h('option', { value: one.value, title: one.description }, modelLabel(one.label))),
    );
    el.value = models.some((one) => one.value === chat.info.model) ? chat.info.model : models[0].value;
    return el;
  }

  function slashMenu(area, chat, pr, url) {
    const el = h('div', { class: 'slash-menu', style: { display: 'none' } });
    let entries = [];
    let active = 0;
    let token;

    const actions = () => [
      { group: 'Conversa', label: '/clear', text: 'Nova conversa (apaga esta)', run: () => el.closest('.chat')?.querySelector('[title^="Nova conversa"]')?.click() },
      ...(pr ? [{ group: 'Conversa', label: '/terminal', text: 'Continuar esta conversa num terminal', run: () => send('chatTerminal', { url, pr: prRef(pr) }) }] : []),
      ...CHAT_MODES.map(([value, text]) => ({
        group: 'Modo',
        label: `/modo ${text.toLowerCase()}`,
        text: value === (state.settings?.chatPermissionMode ?? 'auto') ? 'atual' : '',
        run: () => {
          if (state.settings) state.settings.chatPermissionMode = value;
          send('chatMode', { mode: value });
          toast(`Modo do chat: ${text}.`);
          renderChat();
        },
      })),
      ...(chat.info?.models ?? []).map((model) => ({
        group: 'Modelo',
        label: `/modelo ${model.label}`,
        text: model.value === chat.info.model ? 'atual' : model.description,
        run: () => {
          for (const one of Object.values(state.chats)) if (one.info) one.info.model = model.value;
          send('chatModel', { model: model.value });
          toast(`Modelo: ${model.label}.`);
          renderChat();
        },
      })),
    ];

    const commands = () =>
      (chat.info?.commands ?? []).map((command) => ({
        group: 'Comandos e skills',
        label: `/${command.name}`,
        text: command.hint ? `${command.hint} · ${command.description}` : command.description,
        insert: `/${command.name} `,
      }));

    function close() {
      el.style.display = 'none';
      token = undefined;
    }

    function choose(entry) {
      if (!entry || !token) return;
      if (entry.insert) {
        const value = area.value;
        area.value = value.slice(0, token.start) + entry.insert + value.slice(token.end);
        const caret = token.start + entry.insert.length;
        area.setSelectionRange(caret, caret);
        area.focus();
      } else {
        area.value = area.value.slice(0, token.start) + area.value.slice(token.end);
        entry.run();
      }
      close();
    }

    function draw() {
      const nodes = [];
      let lastGroup;
      entries.forEach((entry, index) => {
        if (entry.group !== lastGroup) {
          nodes.push(h('div', { class: 'group' }, entry.group));
          lastGroup = entry.group;
        }
        nodes.push(
          h(
            'div',
            {
              class: `entry${index === active ? ' on' : ''}`,
              onMousedown: (event) => {
                event.preventDefault();
                choose(entry);
              },
            },
            h('strong', {}, entry.label),
            entry.text && h('span', { title: entry.text }, entry.text),
          ),
        );
      });
      if (!chat.info) nodes.push(h('div', { class: 'group' }, chat.infoLoading ? 'Carregando os comandos…' : 'Comandos indisponíveis'));
      el.replaceChildren(...nodes);
      el.querySelector('.entry.on')?.scrollIntoView({ block: 'nearest' });
    }

    function update() {
      const caret = area.selectionStart;
      const before = area.value.slice(0, caret);
      const match = /(^|\s)\/([^\s/]*)$/.exec(before);
      if (!match) return close();
      const query = match[2].toLowerCase();
      token = { start: caret - match[2].length - 1, end: caret };
      const all = [...actions(), ...commands()];
      const score = (entry) => {
        const name = entry.label.slice(1).toLowerCase();
        if (!query) return 1;
        if (name.startsWith(query)) return 3;
        if (name.includes(query)) return 2;
        if ((entry.text ?? '').toLowerCase().includes(query)) return 1;
        return 0;
      };
      entries = all
        .map((entry, index) => ({ entry, index, score: score(entry) }))
        .filter((one) => one.score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, 60)
        .map((one) => one.entry);
      const groupOrder = ['Comandos e skills', 'Conversa', 'Modo', 'Modelo'];
      if (query) entries.sort((a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group));
      active = 0;
      if (!entries.length && chat.info) return close();
      el.style.display = '';
      draw();
    }

    area.addEventListener('input', update);
    area.addEventListener('click', update);
    area.addEventListener('blur', () => setTimeout(close, 150));

    return {
      el,
      handleKey(event) {
        if (el.style.display === 'none') return false;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          active = (active + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % Math.max(entries.length, 1);
          draw();
          return true;
        }
        if ((event.key === 'Enter' || event.key === 'Tab') && entries.length) {
          event.preventDefault();
          choose(entries[active]);
          return true;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
          return true;
        }
        return false;
      },
    };
  }

  function setChildren(el, ...children) {
    el.replaceChildren(...children.filter((child) => child instanceof Node));
  }

  function rulesView(chat) {
    if (chat.infoLoading && !chat.info) return h('div', { class: 'chat-rules' }, h('span', { class: 'spinner' }), ' Lendo as regras do repositório…');
    const rules = chat.info?.rules;
    if (!rules) return chat.info ? h('div', { class: 'chat-rules fg-attention' }, icon('alert'), ' Não consegui ler as regras do repositório.') : undefined;
    const total = rules.groups.reduce((sum, group) => sum + group.files.length, 0);
    const parts = rules.groups.map((group) => `${group.label.toLowerCase()} (${group.files.length})`);
    if (rules.adrs) parts.push(`${rules.adrs} ADRs`);
    const found = total > 0 || rules.adrs > 0;
    const summary = found ? `Regras da ${rules.base}: ${parts.join(', ')}` : `Sem arquivos de regra na ${rules.base}`;
    return h(
      'div',
      { class: `chat-rules${found ? '' : ' fg-attention'}` },
      h(
        'button',
        {
          class: 'rules-toggle',
          title: 'O Claude recebe esta lista e lê os arquivos da branch base antes de responder',
          onClick: () => {
            state.rulesOpen = !state.rulesOpen;
            renderChat();
          },
        },
        icon(state.rulesOpen ? 'chevron-down' : 'chevron-right'),
        icon('shield-lock'),
        ` ${summary}`,
      ),
      state.rulesOpen &&
        h(
          'div',
          { class: 'rules-list' },
          rules.groups.map((group) => h('div', {}, h('strong', {}, group.label), h('ul', {}, group.files.map((file) => h('li', {}, h('code', {}, file)))))),
          rules.adrs > 0 && h('div', {}, h('strong', {}, 'Decisões de arquitetura'), h('p', {}, `${rules.adrs} ADRs em `, h('code', {}, `${rules.adrDir}/`), '; o Claude lê as que tocam os arquivos alterados.')),
          rules.adrMatches?.length > 0 && h('div', {}, h('strong', {}, 'ADRs ligadas aos arquivos alterados'), h('ul', {}, rules.adrMatches.map((file) => h('li', {}, h('code', {}, file))))),
          rules.extra && h('div', {}, h('strong', {}, 'Contexto extra'), h('p', {}, 'Texto de prClaude.repoContext para este repositório.')),
          !rules.local && h('p', { class: 'fg-attention' }, 'Sem clone local: o Claude lê as regras e o código pelo gh.'),
        ),
    );
  }

  function renderChat() {
    layoutEl.classList.toggle('with-chat', Boolean(state.chatOpen && state.selected));
    if (!state.chatOpen || !state.selected) {
      chatEl.replaceChildren();
      liveEl = undefined;
      chatScroll = undefined;
      return;
    }
    const url = state.selected;
    const chat = chatFor(url);
    const pr = state.detail?.url === url ? state.detail : allItems().find((one) => one.url === url);
    const stick = nearBottom();
    const previousScroll = chatScroll?.scrollTop;
    const draft = chatEl.querySelector('textarea')?.value ?? '';
    const hadFocus = document.activeElement === chatEl.querySelector('textarea');

    const area = h('textarea', { rows: 3, placeholder: chat.busy ? 'O Claude está trabalhando… você pode escrever a próxima mensagem' : 'Pergunte sobre esta PR, peça uma review, uma correção… (Enter envia, Shift+Enter quebra linha)', value: draft });
    const submit = () => {
      if (!pr || !area.value.trim() || chat.busy) return;
      const text = area.value;
      area.value = '';
      chatSend(pr, text);
    };
    const slash = slashMenu(area, chat, pr, url);
    area.addEventListener('keydown', (event) => {
      if (slash.handleKey(event)) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        submit();
      }
    });

    liveEl = h('div', { class: 'chat-assistant live', style: { display: chat.live ? '' : 'none' } }, chat.live ? md(Findings.liveText(chat.live)) : '');
    const quick = [
      ['Revisar esta PR', () => pr && askClaude('review', pr)],
      ['Resumir', () => pr && askClaude('summary', pr)],
      ['Quais os riscos?', () => pr && chatSend(pr, 'Quais os maiores riscos desta PR? Aponte arquivo e linha.')],
      ['O que falta para o merge?', () => pr && chatSend(pr, 'O que falta para esta PR poder ter merge (reviews, checks, conflitos)? Use gh pr view e gh pr checks.')],
    ];
    chatScroll = h(
      'div',
      { class: 'chat-scroll' },
      !chat.loaded && h('div', { class: 'chat-empty' }, h('span', { class: 'spinner' })),
      chat.loaded &&
        chat.items.length === 0 &&
        h(
          'div',
          { class: 'chat-empty' },
          icon('sparkle-fill'),
          h('strong', {}, 'Converse com o Claude sobre esta PR'),
          h('p', {}, 'Roda com a sua conta do Claude Code, na pasta do repositório. Pedidos de ferramenta aparecem aqui para você permitir ou negar.'),
          h('div', { class: 'chat-quick' }, quick.map(([text, run]) => h('button', { class: 'btn sm', onClick: run }, text))),
        ),
      chat.items.map((item) => chatItemView(item, url)),
      !chat.busy && publishBar(chat, url),
      liveEl,
      chat.busy && !chat.live && h('div', { class: 'chat-note' }, h('span', { class: 'spinner' }), ' Claude trabalhando…'),
    );

    setChildren(chatEl,
      h(
        'div',
        { class: 'chat-head' },
        icon('sparkle-fill', 'claude-icon'),
        h('strong', {}, 'Claude'),
        pr && h('span', { class: 'muted', title: pr.title }, `${pr.repo} #${pr.number}`),
        chat.readOnly && h('span', { class: 'pill-badge attention', title: 'Revisão só leitura: o Claude não pode editar arquivos, commitar, trocar de branch, dar push nem comentar, aprovar ou fazer merge no GitHub. A próxima pergunta livre volta ao modo normal.' }, icon('lock'), 'Só leitura'),
        h('span', { style: { flex: '1' } }),
        chat.sessionId && h('button', { class: 'btn xs invisible icon-only', title: 'Continuar esta conversa num terminal', onClick: () => pr && send('chatTerminal', { url, pr: prRef(pr) }) }, icon('terminal')),
        h(
          'button',
          {
            class: 'btn xs invisible icon-only',
            title: 'Nova conversa (apaga esta)',
            onClick: () =>
              confirmModal({
                title: 'Começar uma conversa nova?',
                text: 'A conversa desta PR é apagada do painel e o Claude começa do zero.',
                confirmLabel: 'Nova conversa',
                onConfirm: async () => {
                  closeModal();
                  await call('chatReset', { url });
                  state.chats[url] = { items: [], busy: false, live: '', loaded: true };
                  renderChat();
                  if (pr) loadChatInfo(url, prRef(pr));
                },
              }),
          },
          icon('plus'),
        ),
        h('button', { class: 'btn xs invisible icon-only', title: 'Fechar o chat', onClick: () => toggleChat(false) }, icon('x')),
      ),
      (chat.info?.cwd ?? chat.cwd) && h('div', { class: 'chat-cwd', title: chat.info?.cwd ?? chat.cwd }, icon('file-directory'), ` ${chat.info?.cwd ?? chat.cwd}`),
      chat.worktree && h('div', { class: 'chat-cwd', title: `Código da PR no head, num worktree temporário: ${chat.worktree}` }, icon('git-branch'), ` PR no head: ${chat.worktree}`),
      rulesView(chat),
      chatScroll,
      h(
        'div',
        { class: 'chat-compose' },
        slash.el,
        area,
        h(
          'div',
          { class: 'row' },
          chatModelSelect(chat),
          chatModeSelect(),
          h('span', { style: { flex: '1' } }),
          chat.busy && h('button', { class: 'btn sm danger', onClick: () => send('chatStop', { url }) }, icon('stop'), 'Parar'),
          h('button', { class: 'btn sm claude solid', disabled: chat.busy, onClick: submit }, icon('arrow-up'), 'Enviar'),
        ),
      ),
    );
    if (stick) scrollChatToBottom();
    else if (previousScroll !== undefined) chatScroll.scrollTop = previousScroll;
    if (hadFocus) area.focus();
  }

  function renderDetail() {
    const scroll = detailEl.scrollTop;
    if (!state.selected) {
      detailEl.replaceChildren(h('div', { class: 'placeholder' }, icon('git-pull-request'), h('h2', {}, 'Selecione uma pull request'), h('p', {}, 'Conversa, commits, checks e arquivos aparecem aqui, com as ações do GitHub e do Claude.')));
      return;
    }
    const pr = state.detail;
    if (!pr) {
      detailEl.replaceChildren(state.detailError ? h('div', { class: 'detail-inner' }, h('div', { class: 'flash error' }, icon('alert', 'fg-danger'), state.detailError)) : h('div', { class: 'placeholder' }, h('span', { class: 'spinner' }), h('p', {}, 'Carregando a pull request…')));
      return;
    }
    const conversationCount = pr.timeline.filter((event) => event.type === 'IssueComment' || (event.type === 'PullRequestReview' && event.body)).length;
    const tabs = [
      ['conversation', 'comment-discussion', 'Conversa', conversationCount + pr.threads.length],
      ['commits', 'git-commit', 'Commits', pr.commitCount],
      ['checks', 'checklist', 'Checks', pr.checksList.length],
      ['files', 'file-diff', 'Arquivos alterados', pr.changedFiles],
    ];
    const content = { conversation: conversationTab, commits: commitsTab, checks: checksTab, files: filesTab }[state.tab] ?? conversationTab;
    detailEl.replaceChildren(
      h(
        'div',
        { class: 'detail-inner' },
        titleBlock(pr),
        metaLine(pr),
        githubBar(pr),
        claudeBar(pr),
        author?.buttons(pr),
        flow?.detailBanner(pr),
        h(
          'div',
          { class: 'tabnav' },
          tabs.map(([id, symbol, text, count]) =>
            h(
              'button',
              {
                class: `tab${state.tab === id ? ' on' : ''}`,
                onClick: () => {
                  state.tab = id;
                  persist();
                  renderDetail();
                  detailEl.scrollTop = 0;
                  if (id === 'files') loadFiles();
                },
              },
              icon(symbol),
              text,
              h('span', { class: 'counter' }, count),
            ),
          ),
          h('span', { class: 'stats' }, diffstat(pr.additions, pr.deletions)),
        ),
        content(pr),
      ),
    );
    detailEl.scrollTop = scroll;
  }

  const FONT_PRESETS = [
    ['', 'GitHub (padrão)'],
    ["'Segoe UI', sans-serif", 'Segoe UI'],
    ['Inter, sans-serif', 'Inter'],
    ['system-ui, sans-serif', 'Sistema'],
    ["'JetBrains Mono', monospace", 'JetBrains Mono'],
    ["'Cascadia Code', monospace", 'Cascadia Code'],
  ];

  const PROMPT_FIELDS = [
    ['summaryPrompt', 'Resumir'],
    ['ciPrompt', 'Diagnosticar CI'],
    ['gitflowPrompt', 'Git Flow'],
    ['checkoutPrompt', 'Checkout'],
    ['conflictPrompt', 'Resolver conflito'],
  ];

  function openSettings() {
    const draft = JSON.parse(JSON.stringify(state.settings ?? {}));
    draft.sections = draft.sections ?? [];
    draft.reviewPrompts = draft.reviewPrompts ?? {};
    draft.appearance = draft.appearance ?? {};
    let tab = 'sources';
    const content = h('div', { class: 'modal-body' });
    const nav = h('div', { class: 'subnav' });

    const select = (options, value, onChange) => {
      const el = h('select', { onChange: (event) => onChange(event.target.value) }, options.map(([optionValue, text]) => h('option', { value: optionValue }, text)));
      el.value = value;
      return el;
    };

    const textField = (title, value, onInput, hint, rows) =>
      h(
        'div',
        { class: 'field' },
        h('label', {}, title),
        rows ? h('textarea', { rows, value: value ?? '', onInput: (event) => onInput(event.target.value), style: { minHeight: 'auto' } }) : h('input', { type: 'text', value: value ?? '', onInput: (event) => onInput(event.target.value) }),
        hint && h('small', {}, hint),
      );

    const sources = () => [
      h('p', { class: 'muted', style: { margin: 0 } }, 'Cada fonte vira uma seção da lista. A busca é a do GitHub (o "is:pr is:open" entra sozinho). Junte buscas com || para somar.'),
      h('p', { class: 'mono muted', style: { margin: 0 } }, 'review-requested:@me · org:minha-org author:@me · repo:dono/repo base:develop · label:urgente || status:failure author:@me'),
      draft.sections.map((section, index) =>
        h(
          'div',
          { class: 'source-row' },
          h('input', { type: 'text', value: section.title, placeholder: 'Título', onInput: (event) => (section.title = event.target.value) }),
          h('textarea', { rows: 2, value: section.query, placeholder: 'Busca do GitHub', onInput: (event) => (section.query = event.target.value) }),
          h(
            'span',
            { class: 'tools' },
            h('button', { class: 'btn sm icon-only', title: 'Subir', disabled: index === 0, onClick: () => (draft.sections.splice(index - 1, 0, draft.sections.splice(index, 1)[0]), draw()) }, icon('arrow-up')),
            h('button', { class: 'btn sm icon-only', title: 'Descer', disabled: index === draft.sections.length - 1, onClick: () => (draft.sections.splice(index + 1, 0, draft.sections.splice(index, 1)[0]), draw()) }, icon('arrow-down')),
            h('button', { class: 'btn sm icon-only danger', title: 'Remover', onClick: () => (draft.sections.splice(index, 1), draw()) }, icon('trash')),
          ),
        ),
      ),
      h('div', {}, h('button', { class: 'btn sm', onClick: () => (draft.sections.push({ id: `s${Date.now()}`, title: 'Nova fonte', query: 'involves:@me ' }), draw()) }, icon('plus'), 'Adicionar fonte')),
    ];

    const context = () => [
      textField(
        'Contexto extra enviado em todo pedido ao Claude',
        draft.extraContext,
        (value) => (draft.extraContext = value),
        'Ex.: "Responda em pt-BR. Siga o CLAUDE.md do repositório. Não comente na PR sem eu pedir." Aceita ${url}, ${repo}, ${number}, ${title}, ${author}, ${base}, ${head}.',
        4,
      ),
      h(
        'div',
        { class: 'grid2' },
        h('div', { class: 'field' }, h('label', {}, 'Ao clicar numa ação do Claude'), select([['confirm', 'Mostrar o pedido para eu editar'], ['direct', 'Enviar direto']], draft.claudeConfirm === false ? 'direct' : 'confirm', (value) => (draft.claudeConfirm = value === 'confirm'))),
        h('div', { class: 'field' }, h('label', {}, 'Onde o Claude abre'), select([['chat', 'Chat aqui no painel'], ['panel', 'Painel do Claude Code'], ['terminal', 'Terminal na pasta do repositório']], draft.claudeTarget ?? 'chat', (value) => (draft.claudeTarget = value))),
        h('div', { class: 'field' }, h('label', {}, 'Modelo do chat'), h('input', { type: 'text', value: draft.chatModel ?? '', placeholder: 'padrão do seu Claude Code (ex.: opus, sonnet)', onInput: (event) => (draft.chatModel = event.target.value.trim()) })),
        h('div', { class: 'field' }, h('label', {}, 'Revisão do Claude'), select([['readonly', 'Só leitura (não edita, não commita, não publica)'], ['full', 'Mesmas permissões do chat']], draft.readOnlyReview === false ? 'full' : 'readonly', (value) => (draft.readOnlyReview = value === 'readonly'))),
        h('div', { class: 'field' }, h('label', {}, 'Código lido na revisão'), select([['worktree', 'Head da PR, num worktree temporário'], ['local', 'Cópia local como está']], draft.reviewInWorktree === false ? 'local' : 'worktree', (value) => (draft.reviewInWorktree = value === 'worktree'))),
        h('div', { class: 'field' }, h('label', {}, 'Permissões do chat'), select([['auto', 'Auto (roda o que for seguro sem perguntar)'], ['default', 'Perguntar antes'], ['acceptEdits', 'Aceitar edições sem perguntar'], ['plan', 'Só planejar (não altera nada)']], draft.chatPermissionMode ?? 'auto', (value) => (draft.chatPermissionMode = value))),
      ),
      h('div', { class: 'field' }, h('label', {}, 'Comando de review por repositório'), h('small', {}, 'Nome do repositório (sem o dono) → comando. "*" vale para os demais.')),
      Object.entries(draft.reviewPrompts).map(([repo, command]) =>
        h(
          'div',
          { class: 'source-row' },
          h('input', { type: 'text', value: repo, onChange: (event) => { const value = draft.reviewPrompts[repo]; delete draft.reviewPrompts[repo]; draft.reviewPrompts[event.target.value] = value; draw(); } }),
          h('input', { type: 'text', value: command, onInput: (event) => (draft.reviewPrompts[repo] = event.target.value) }),
          h('span', { class: 'tools' }, h('button', { class: 'btn sm icon-only danger', onClick: () => (delete draft.reviewPrompts[repo], draw()) }, icon('trash'))),
        ),
      ),
      h('div', {}, h('button', { class: 'btn sm', onClick: () => ((draft.reviewPrompts[`repo-${Object.keys(draft.reviewPrompts).length + 1}`] = '/code-review ${url}'), draw()) }, icon('plus'), 'Repositório')),
      PROMPT_FIELDS.map(([key, title]) => textField(`Pedido: ${title}`, draft[key], (value) => (draft[key] = value), undefined, 3)),
    ];

    const looks = () => {
      const look = draft.appearance;
      const sizeLabel = h('span', { class: 'muted' }, `${look.fontSize ?? 14}px`);
      return [
        h(
          'div',
          { class: 'grid2' },
          h('div', { class: 'field' }, h('label', {}, 'Tema'), select([['auto', 'Automático (segue o VS Code)'], ['dark', 'GitHub escuro'], ['light', 'GitHub claro']], look.theme ?? 'auto', (value) => (look.theme = value))),
          h('div', { class: 'field' }, h('label', {}, 'Densidade'), select([['comfortable', 'Confortável'], ['compact', 'Compacta']], look.density ?? 'comfortable', (value) => (look.density = value))),
          h('div', { class: 'field' }, h('label', {}, 'Fonte'), select([...FONT_PRESETS, ['__custom', 'Outra…']], FONT_PRESETS.some(([value]) => value === (look.fontFamily ?? '')) ? (look.fontFamily ?? '') : '__custom', (value) => ((look.fontFamily = value === '__custom' ? look.fontFamily : value), draw()))),
          h('div', { class: 'field' }, h('label', {}, 'Fonte personalizada (CSS font-family)'), h('input', { type: 'text', value: look.fontFamily ?? '', placeholder: "ex.: 'IBM Plex Sans', sans-serif", onInput: (event) => (look.fontFamily = event.target.value) })),
          h('div', { class: 'field' }, h('label', {}, 'Fonte de código (diff, branches)'), h('input', { type: 'text', value: look.monoFamily ?? '', placeholder: 'padrão: a do GitHub', onInput: (event) => (look.monoFamily = event.target.value) })),
          h(
            'div',
            { class: 'field' },
            h('label', {}, 'Tamanho do texto'),
            h('span', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'range', min: '11', max: '20', value: String(look.fontSize ?? 14), onInput: (event) => ((look.fontSize = Number(event.target.value)), (sizeLabel.textContent = `${look.fontSize}px`)) }), sizeLabel),
          ),
          h(
            'div',
            { class: 'field' },
            h('label', {}, 'Cor de destaque (links e foco)'),
            h('span', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'color', value: look.accent || '#4493f8', onInput: (event) => (look.accent = event.target.value), style: { padding: '0', width: '48px', height: '32px' } }), h('button', { class: 'btn sm invisible', onClick: () => ((look.accent = ''), draw()) }, 'usar a do GitHub')),
          ),
        ),
        h('small', { class: 'muted' }, 'As cores seguem a paleta do GitHub (Primer). Só fontes instaladas na máquina funcionam.'),
      ];
    };

    const general = () => [
      h(
        'div',
        { class: 'grid2' },
        h('div', { class: 'field' }, h('label', {}, 'Método de merge preferido'), select([['merge', 'Merge commit'], ['squash', 'Squash and merge'], ['rebase', 'Rebase and merge']], draft.mergeMethod ?? 'merge', (value) => (draft.mergeMethod = value)), h('small', {}, 'Usado quando o repositório permite; senão, o padrão do repositório.')),
        h('div', { class: 'field' }, h('label', {}, 'Atualizar a lista a cada (minutos)'), h('input', { type: 'number', min: '1', max: '120', value: String(draft.refreshMinutes ?? 5), onInput: (event) => (draft.refreshMinutes = Number(event.target.value)) })),
      ),
      h('div', {}, h('button', { class: 'btn sm', onClick: () => send('openSettingsJson') }, icon('gear'), 'Abrir nas Configurações do VS Code')),
    ];

    const views = { sources: ['Fontes', sources], context: ['Contexto e pedidos', context], looks: ['Aparência', looks], general: ['Geral', general] };

    function draw() {
      nav.replaceChildren(...Object.entries(views).map(([id, [text]]) => h('button', { class: tab === id ? 'on' : '', onClick: () => ((tab = id), draw()) }, text)));
      content.replaceChildren(...[views[tab][1]()].flat(Infinity).filter(Boolean));
    }
    draw();

    openModal({
      title: 'Configurar o painel',
      wide: true,
      body: h('div', {}, nav, content),
      footer: [
        h('button', { class: 'btn invisible left', onClick: async () => { await call('resetSettings', {}); closeModal(); toast('Configurações restauradas.'); refresh(); } }, 'Restaurar padrão'),
        h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'),
        h(
          'button',
          {
            class: 'btn primary',
            onClick: async () => {
              draft.sections = draft.sections.filter((section) => section.title.trim() && section.query.trim());
              try {
                await call('saveSettings', { settings: draft });
                closeModal();
                toast('Configurações salvas.');
                refresh();
              } catch (error) {
                toast(error.message, 'bad');
              }
            },
          },
          'Salvar',
        ),
      ],
    });
  }

  function refresh(quiet) {
    if (!quiet) {
      state.loading = true;
      renderStatus();
    }
    send('refresh');
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (message.requestId && pending.has(message.requestId)) {
      const { resolve, reject } = pending.get(message.requestId);
      pending.delete(message.requestId);
      if (message.type === 'error') reject(new Error(message.message));
      else resolve(message);
      return;
    }
    switch (message.type) {
      case 'settings':
        state.settings = message.settings;
        applyTheme();
        filterBar.syncHeader();
        if (state.detail) renderDetail();
        break;
      case 'taskStages':
        state.taskStages = { ...state.taskStages, ...message.stages };
        refreshTaskChips();
        break;
      case 'notifications':
        state.notifications = { items: message.items, unread: message.unread, error: message.error };
        renderBell();
        break;
      case 'select':
        select(message.url);
        break;
      case 'batch':
        state.batch = message.items;
        if (state.selected && document.visibilityState === 'visible') markBatchSeen(state.selected);
        renderList();
        break;
      case 'reviewed':
        state.reviewed = message.heads ?? {};
        renderList();
        if (state.detail) renderDetail();
        break;
      case 'chatItem': {
        const chat = chatFor(message.url);
        chat.items[message.index] = message.item;
        if (message.item.role === 'assistant' || message.item.role === 'result') chat.live = '';
        if (message.url === state.selected) renderChat();
        break;
      }
      case 'chatState': {
        const chat = chatFor(message.url);
        chat.readOnly = message.readOnly;
        chat.worktree = message.worktree;
        if (message.url === state.selected) renderChat();
        break;
      }
      case 'chatBusy':
        chatFor(message.url).busy = message.busy;
        if (message.url === state.selected) renderChat();
        renderList();
        break;
      case 'chatLive':
        chatFor(message.url).live = message.text;
        if (message.url === state.selected) scheduleLive();
        break;
      case 'loading':
        state.loading = true;
        renderStatus();
        break;
      case 'board':
        state.sections = message.sections;
        state.fetchedAt = message.fetchedAt;
        state.loading = false;
        state.boardError = undefined;
        renderStatus();
        renderList();
        metrics.onBoard();
        break;
      case 'error':
        if (message.scope === 'refresh' || message.scope === 'ready') {
          state.loading = false;
          state.boardError = message.message;
          renderStatus();
          renderList();
        } else toast(message.message, 'bad');
        break;
    }
  });

  window.addEventListener('keydown', (event) => {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
    if (event.key === 'Escape') {
      if (popoverEl) closePopover();
      else if (modalEl) closeModal();
    }
    if (typing || modalEl || popoverEl || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '/') {
      event.preventDefault();
      document.getElementById('search')?.focus();
    }
    if (event.key === 'r') refresh();
    if (event.key === 'j' || event.key === 'k') {
      const items = state.sections.filter((section) => !state.collapsed.includes(section.id)).flatMap((section) => filterBar.sort(section.items.filter(visible)));
      const index = items.findIndex((pr) => pr.url === state.selected);
      const next = items[Math.min(Math.max(index + (event.key === 'j' ? 1 : -1), 0), items.length - 1)];
      if (next) select(next.url);
    }
    const pr = state.detail;
    if (pr && pr.state === 'OPEN') {
      if (event.key === 'a' && !pr.isMine) return quickReview(pr, 'approve');
      if (event.key === 'x' && !pr.isMine) return quickReview(pr, 'requestChanges');
      if (event.key === 'c') return quickReview(pr, 'comment');
      if (event.key === 'm' && (canMergeNow(pr) || pr.can.mergeAsAdmin)) return quickMerge(pr);
    }
    const tabKeys = { 1: 'conversation', 2: 'commits', 3: 'checks', 4: 'files' };
    if (tabKeys[event.key] && state.detail) {
      state.tab = tabKeys[event.key];
      persist();
      renderDetail();
      if (state.tab === 'files') loadFiles();
    }
  });

  const uniqueItems = () => [...new Map(allItems().map((pr) => [pr.url, pr])).values()];
  const filterBar = window.FilterBar.create({ h, icon, avatar, label, state, persist, renderList, call, toast, openPopover, closePopover, allItems: uniqueItems });
  const bulk = window.Bulk.create({ h, icon, state, renderList, call, send, toast, openModal, closeModal, refresh, batchModal, allItems: uniqueItems, visibleItems: () => uniqueItems().filter(visible) });
  const metrics = window.Metrics.create({ h, icon, state, persist, call, select, allItems: uniqueItems, layoutEl });
  const author = window.Author?.create({
    h,
    icon,
    md,
    call,
    send,
    toast,
    openModal,
    closeModal,
    writer,
    chatItemView,
    prRef,
    renderDetail: () => state.detail && renderDetail(),
    openChat: () => !state.chatOpen && toggleChat(true),
    reload: (url) => (state.selected === url ? Promise.all([loadDetail(), refresh(true)]) : refresh(true)),
  });

  app.append(buildHeader(), layoutEl, metrics.el);
  document.getElementById('app').append(app);
  renderChips();
  renderBell();
  renderList();
  renderDetail();
  renderChat();
  if (state.selected) loadChat();
  setInterval(renderStatus, 30000);
  send('ready');
  if (state.selected) loadDetail();
})();

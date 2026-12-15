(function () {
  const store = { warnings: {}, releases: {}, repos: [], repo: undefined, view: undefined, loading: false, error: undefined };
  let ctx;
  let button;
  let screen;

  const WARNING_ICON = { noDemand: 'tag', wrongBase: 'git-compare', orphanPassage: 'git-merge', stale: 'clock' };

  function mount(context) {
    ctx = context;
    window.addEventListener('message', (event) => {
      const message = event.data ?? {};
      if (message.type === 'flowWarnings') ctx.rerender(absorb(message));
      if (message.type === 'settings') loadRepos();
    });
    return api;
  }

  function absorb(message) {
    const urls = new Set();
    const repos = new Set();
    for (const [url, list] of Object.entries(message.warnings ?? {})) {
      if (JSON.stringify(store.warnings[url] ?? []) !== JSON.stringify(list)) urls.add(url);
      store.warnings[url] = list;
    }
    for (const [repo, release] of Object.entries(message.releases ?? {})) {
      if (release === undefined || JSON.stringify(store.releases[repo]) === JSON.stringify(release)) continue;
      store.releases[repo] = release;
      repos.add(repo);
    }
    return (pr) => urls.has(pr.url) || repos.has(pr.nameWithOwner);
  }

  async function loadRepos() {
    try {
      const { repos } = await ctx.call('flow', {});
      store.repos = repos ?? [];
    } catch {
      store.repos = [];
    }
    if (button) button.style.display = store.repos.length ? '' : 'none';
    if (!store.repos.includes(store.repo)) store.repo = store.repos[0];
  }

  function headerButton() {
    const { h, icon } = ctx;
    button = h('button', { class: 'btn sm', title: 'Promoção pelo Git Flow: o que falta subir em cada etapa', style: { display: 'none' }, onClick: () => open() }, icon('git-branch'), 'Promoção');
    return button;
  }

  function warningsOf(pr) {
    return store.warnings[pr.url] ?? [];
  }

  function rowBadges(pr) {
    const { h, icon } = ctx;
    return warningsOf(pr).map((one) => h('span', { class: 'flow-badge', title: one.detail }, icon(WARNING_ICON[one.kind] ?? 'alert'), one.text));
  }

  function prRef(item, repo) {
    return { url: item.url, number: item.number, title: item.title, repo: repo.split('/')[1], nameWithOwner: repo, author: item.author, base: item.base, head: item.head, headOid: item.headOid };
  }

  function openRelease(release) {
    close();
    ctx.select(release.url);
  }

  function detailBanner(pr) {
    const { h, icon } = ctx;
    const found = warningsOf(pr);
    const release = store.releases[pr.nameWithOwner];
    if (!found.length && !release) return undefined;
    return h(
      'div',
      { class: `flow-strip${found.length ? ' warn' : ''}` },
      h(
        'div',
        { class: 'flow-strip-head' },
        icon(found.length ? 'alert' : 'git-branch', found.length ? 'fg-attention' : 'fg-muted'),
        h('strong', {}, found.length ? 'Fora do fluxo' : 'Git Flow'),
        h('span', { style: { flex: '1' } }),
        found.length > 0 && h('button', { class: 'btn xs claude', title: 'Pede ao Claude o ajuste desta PR ao fluxo (prClaude.gitflowPrompt)', onClick: () => ctx.askClaude('gitflow', pr) }, icon('sparkle-fill'), 'Ajustar ao fluxo'),
        release && release.url !== pr.url && h('button', { class: 'btn xs', title: release.title, onClick: () => openRelease(release) }, icon('rocket'), `Abrir o pacote de release #${release.number}`),
        h('button', { class: 'btn xs invisible', onClick: () => open(pr.nameWithOwner) }, icon('workflow'), 'Promoção'),
      ),
      found.length > 0 && h('ul', {}, found.map((one) => h('li', {}, icon(WARNING_ICON[one.kind] ?? 'alert', 'fg-attention'), ' ', one.detail))),
    );
  }

  function open(repo) {
    if (repo && store.repos.includes(repo)) store.repo = repo;
    if (!screen) {
      screen = ctx.h('div', { class: 'flow-screen', role: 'dialog' });
      document.body.append(screen);
    }
    screen.style.display = '';
    if (!store.view || store.view.repo !== store.repo) load();
    else render();
  }

  function close() {
    if (screen) screen.style.display = 'none';
  }

  function isOpen() {
    return Boolean(screen && screen.style.display !== 'none');
  }

  async function load(force) {
    if (!store.repo) return render();
    const repo = store.repo;
    store.loading = true;
    store.error = undefined;
    render();
    try {
      const { view } = await ctx.call('flow', { nameWithOwner: repo, force: Boolean(force) });
      if (store.repo === repo) store.view = view;
    } catch (error) {
      if (store.repo === repo) store.error = error.message;
    }
    store.loading = false;
    render();
  }

  function itemRow(item, extra) {
    const { h, icon, ago } = ctx;
    const repo = store.view.repo;
    return h(
      'div',
      {
        class: `box-row flow-item${extra?.pinned ? ' pinned' : ''}`,
        title: 'Abrir a PR no painel',
        onClick: () => {
          close();
          ctx.select(item.url);
        },
      },
      h('span', { class: 'lead' }, icon('git-merge', 'fg-done')),
      h(
        'div',
        { class: 'main' },
        h('span', { class: 'title' }, item.title),
        h(
          'div',
          { class: 'sub' },
          h('span', {}, `#${item.number} · ${item.author}`),
          item.mergedAt && h('span', { class: item.stale ? 'fg-attention' : '', title: item.stale ? `Há ${item.days} dias nesta etapa` : undefined }, item.stale ? icon('clock') : '', ` mergeada ${ago(item.mergedAt)}`),
          item.accepted && h('span', { class: 'fg-success' }, icon('check'), ' aceite'),
        ),
        h('div', { class: 'sub' }, h('span', { class: 'branch', title: item.head }, item.head), item.branch && item.branch !== item.head && h('span', { class: 'muted' }, `item: ${item.branch}`)),
        extra?.reason && h('div', { class: 'flow-reason' }, icon('stop', 'fg-danger'), h('span', {}, inlineCode(item.reason), item.hint && h('small', { class: 'muted' }, ' — ', inlineCode(item.hint)))),
      ),
      extra?.adjust &&
        h(
          'span',
          { class: 'flow-actions' },
          h(
            'button',
            {
              class: 'btn xs claude',
              title: 'Pede ao Claude o ajuste desta PR ao fluxo',
              onClick: (event) => {
                event.stopPropagation();
                ctx.askClaude('gitflow', prRef(item, repo));
              },
            },
            icon('sparkle-fill'),
            'Ajustar ao fluxo',
          ),
        ),
    );
  }

  function inlineCode(text) {
    return String(text ?? '')
      .split('`')
      .map((part, index) => (index % 2 ? ctx.h('code', {}, part) : part));
  }

  function groupBlock(group, extra) {
    const { h } = ctx;
    return [h('div', { class: 'flow-group' }, h('span', { class: 'task-code' }, group.demand ?? 'sem demanda'), h('span', { class: 'counter' }, group.items.length)), group.items.map((item) => itemRow(item, extra))];
  }

  function count(groups) {
    return (groups ?? []).reduce((sum, group) => sum + group.items.length, 0);
  }

  function box({ symbol, tone, title, hint, groups, extra, empty, actions }) {
    const { h, icon } = ctx;
    return h(
      'div',
      { class: 'box flow-box' },
      h('div', { class: 'box-header' }, icon(symbol, tone), h('span', { style: { flex: '1' } }, title), actions, h('span', { class: 'counter' }, count(groups))),
      hint && h('div', { class: 'flow-hint muted' }, hint),
      groups.length ? groups.map((group) => groupBlock(group, extra)) : h('div', { class: 'empty-row' }, empty),
    );
  }

  const CHECK_LOOK = { SUCCESS: ['check-circle-fill', 'fg-success', 'verde'], FAILURE: ['x-circle-fill', 'fg-danger', 'vermelho'], PENDING: ['dot-fill', 'fg-attention', 'rodando'] };

  function releaseBlock(view) {
    const { h, icon, ago } = ctx;
    const release = view.release;
    if (!release) {
      return box({
        symbol: 'rocket',
        tone: 'fg-muted',
        title: 'Aceito, esperando o pacote de release',
        hint: 'Nenhum pacote de release aberto.',
        groups: view.ready,
        empty: 'Nada aceito esperando o pacote.',
      });
    }
    const guardLook = release.guard && (CHECK_LOOK[release.guard.state] ?? CHECK_LOOK.FAILURE);
    const head = h(
      'div',
      { class: 'flow-release-head' },
      h('div', { class: 'flow-release-title' }, icon('rocket', 'fg-done'), h('strong', {}, release.title), h('span', { class: 'muted' }, `#${release.number} · ${release.head} · aberto ${ago(release.createdAt)}`)),
      h(
        'div',
        { class: 'flow-release-status' },
        release.guard && h('span', { class: guardLook[1], title: release.guard.url ?? '' }, icon(guardLook[0]), ` ${release.guard.name} ${guardLook[2]}`),
        release.failing.length > 0 && h('span', { class: 'fg-danger', title: release.failing.map((one) => one.name).join('\n') }, icon('x'), ` ${release.failing.length} check(s) vermelho(s)`),
        release.mergeable === 'CONFLICTING' && h('span', { class: 'fg-danger' }, icon('alert'), ' conflito com a base'),
        h('span', { style: { flex: '1' } }),
        h('button', { class: 'btn sm primary', onClick: () => openRelease(release) }, icon('rocket'), 'Abrir o pacote de release'),
        h('button', { class: 'btn sm', onClick: () => ctx.send('openExternal', { url: release.url }) }, icon('link-external'), 'No GitHub'),
      ),
    );
    return h(
      'div',
      { class: 'flow-release' },
      head,
      box({ symbol: 'check-circle-fill', tone: 'fg-success', title: 'Entra em produção', groups: release.included, empty: 'Nenhum item aceito no pacote.' }),
      release.unaccepted.length > 0 && box({ symbol: 'alert', tone: 'fg-danger', title: 'No pacote sem aceite', hint: `Item que entrou no pacote sem ${view.acceptance || 'aceite'} na PR mais recente para ${view.acceptanceStage}.`, groups: release.unaccepted, extra: { adjust: true, pinned: true } }),
      box({
        symbol: 'stop',
        tone: 'fg-danger',
        title: 'Aceito, mas fora do pacote',
        hint: 'O motivo vem do corpo do pacote quando ele o explica (conflito, branch contaminada, carona sem aceite).',
        groups: release.excluded,
        extra: { reason: true, adjust: true, pinned: true },
        empty: 'Todo item aceito está no pacote.',
      }),
      release.orphanRows.length > 0 && h('div', { class: 'flash warn' }, icon('alert'), h('span', {}, `O pacote cita ${release.orphanRows.length} item(ns) fora que não estão na janela lida: `, release.orphanRows.map((row) => `${row.branch ?? row.numbers.map((n) => `#${n}`).join(' ')} (${row.reason})`).join('; '))),
    );
  }

  function summary(view) {
    const { h, icon } = ctx;
    const steps = view.steps.map((step) => [`${step.from} → ${step.to}`, count(step.groups)]);
    const release = view.release;
    const parts = [
      ...steps,
      [`em ${view.acceptanceStage}, sem aceite`, count(view.awaiting)],
      release ? ['no pacote', count(release.included)] : ['aceito, sem pacote', count(view.ready)],
      release && ['fora do pacote', count(release.excluded) + count(release.unaccepted)],
    ].filter(Boolean);
    return h(
      'div',
      { class: 'flow-summary' },
      parts.map(([text, value], index) => [index > 0 && icon('chevron-right', 'fg-muted'), h('span', { class: 'flow-step' }, h('strong', {}, value), ` ${text}`)]),
    );
  }

  function body() {
    const { h, icon } = ctx;
    if (!store.repos.length) {
      return h(
        'div',
        { class: 'placeholder' },
        icon('git-branch'),
        h('h2', {}, 'Nenhum repositório com fluxo configurado'),
        h('p', {}, 'Descreva as etapas e as regras do seu Git Flow em prClaude.flow nas configurações do VS Code.'),
        h('button', { class: 'btn sm', onClick: () => ctx.send('openSettingsJson') }, icon('gear'), 'Abrir as configurações'),
      );
    }
    const view = store.view && store.view.repo === store.repo ? store.view : undefined;
    if (store.error) return h('div', { class: 'flash error' }, icon('alert', 'fg-danger'), store.error);
    if (!view) return h('div', { class: 'placeholder' }, h('span', { class: 'spinner' }), h('p', {}, 'Lendo as PRs e comparando as branches…'));
    const windowNote = view.windowDays ? ` PRs mergeadas nos últimos ${view.windowDays} dias.` : '';
    return h(
      'div',
      { class: 'flow-body-inner' },
      view.errors?.length > 0 && h('div', { class: 'flash warn' }, icon('alert'), `Regras ignoradas: ${view.errors.join('; ')}`),
      summary(view),
      view.steps.map((step) =>
        box({
          symbol: 'git-merge',
          tone: 'fg-muted',
          title: `Em ${step.from}, ainda não em ${step.to}`,
          hint: `Mergeado em ${step.from} e com o commit fora de ${step.to}.${windowNote}`,
          groups: step.groups,
          extra: { adjust: true },
          empty: `Tudo o que entrou em ${step.from} já está em ${step.to}.`,
        }),
      ),
      box({
        symbol: 'clock',
        tone: 'fg-attention',
        title: `Em ${view.acceptanceStage}, esperando aceite`,
        hint: `Vale a PR mais recente de cada item para ${view.acceptanceStage}; aceite = ${view.acceptance || 'qualquer merge'}.`,
        groups: view.awaiting,
        empty: 'Nada esperando aceite.',
      }),
      releaseBlock(view),
    );
  }

  function render() {
    if (!screen) return;
    const { h, icon, ago } = ctx;
    const tabs = h(
      'span',
      { class: 'segmented' },
      store.repos.map((repo) =>
        h(
          'button',
          {
            class: repo === store.repo ? 'on' : '',
            onClick: () => {
              store.repo = repo;
              load();
            },
          },
          repo.split('/')[1] ?? repo,
        ),
      ),
    );
    screen.replaceChildren(
      h(
        'div',
        { class: 'flow-head' },
        h('span', { class: 'brand' }, icon('git-branch'), 'Promoção'),
        store.repos.length > 1 && tabs,
        h('span', { style: { flex: '1' } }),
        h('span', { class: 'status' }, store.loading ? [h('span', { class: 'spinner' }), ' lendo…'] : store.view ? `atualizado ${ago(new Date(store.view.fetchedAt).toISOString())}` : ''),
        store.repos.length > 0 && h('button', { class: 'btn sm', disabled: store.loading, onClick: () => load(true) }, icon('sync'), 'Atualizar'),
        h('button', { class: 'btn sm icon-only', title: 'Fechar (Esc)', onClick: close }, icon('x')),
      ),
      h('div', { class: 'flow-body' }, body()),
    );
  }

  window.addEventListener(
    'keydown',
    (event) => {
      if (!isOpen() || document.querySelector('.modal-back')) return;
      event.stopPropagation();
      if (event.key === 'Escape') close();
    },
    true,
  );

  const api = { mount, headerButton, rowBadges, detailBanner, open, close, warningsOf };
  window.Flow = api;
})();

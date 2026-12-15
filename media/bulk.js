(function (root, factory) {
  const api = factory(root.ListFilters ?? (typeof require === 'function' ? require('./filters') : undefined));
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Bulk = api;
})(typeof self !== 'undefined' ? self : this, function (F) {
  const Kind = {
    Approve: 'approve',
    AddLabel: 'addLabel',
    RemoveLabel: 'removeLabel',
    AddReviewer: 'addReviewer',
    Rerun: 'rerun',
    Review: 'review',
    Open: 'open',
  };

  function same(a, b) {
    return Boolean(a) && Boolean(b) && String(a).toLowerCase() === String(b).toLowerCase();
  }

  const SKIP = {
    [Kind.Approve]: (pr, { viewer }) => (same(pr.author, viewer) ? 'a PR é sua; o GitHub não deixa o autor aprovar' : undefined),
    [Kind.AddLabel]: (pr, { label }) => ((pr.labels ?? []).some((one) => one.name === label) ? 'já tem a label' : undefined),
    [Kind.RemoveLabel]: (pr, { label }) => ((pr.labels ?? []).some((one) => one.name === label) ? undefined : 'não tem a label'),
    [Kind.AddReviewer]: (pr, { login }) => {
      if (same(pr.author, login)) return 'é o autor da PR';
      if ((pr.requested ?? []).some((one) => same(one.login, login))) return 'a review já está pedida';
      return undefined;
    },
    [Kind.Rerun]: (pr) => (F.ciOf(pr) === F.Ci.Red ? undefined : 'o CI não está vermelho'),
    [Kind.Review]: () => undefined,
    [Kind.Open]: () => undefined,
  };

  function plan(kind, prs, context = {}) {
    const rule = SKIP[kind];
    if (!rule) throw new Error(`ação em massa desconhecida: ${kind}`);
    const targets = [];
    const skipped = [];
    for (const pr of prs) {
      const reason = rule(pr, context);
      if (reason) skipped.push({ pr, reason });
      else targets.push(pr);
    }
    return { targets, skipped };
  }

  async function runEach(items, worker, { onProgress, shouldStop } = {}) {
    const done = [];
    const failed = [];
    const pending = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (shouldStop?.()) {
        pending.push(...items.slice(index));
        break;
      }
      onProgress?.({ index, item, done: done.length, failed: failed.length });
      try {
        await worker(item);
        done.push(item);
      } catch (error) {
        failed.push({ item, error: error?.message ?? String(error) });
      }
    }
    onProgress?.({ index: items.length, done: done.length, failed: failed.length, finished: true });
    return { done, failed, pending };
  }

  function summary({ done, failed, pending }) {
    const parts = [`${done.length} ok`];
    if (failed.length) parts.push(`${failed.length} com falha`);
    if (pending.length) parts.push(`${pending.length} não ${pending.length === 1 ? 'feita' : 'feitas'} (parou)`);
    return parts.join(', ');
  }

  function runIdsFromRollup(contexts) {
    const failed = (contexts ?? []).filter((node) => node.__typename === 'CheckRun' && node.status === 'COMPLETED' && !['SUCCESS', 'SKIPPED', 'NEUTRAL', 'CANCELLED'].includes(node.conclusion));
    return [...new Set(failed.map((node) => node.checkSuite?.workflowRun?.databaseId).filter(Boolean))];
  }

  function create(deps) {
    const { h, icon, state, renderList, call, send, toast, openModal, closeModal, refresh, batchModal, allItems, visibleItems } = deps;
    state.picked = state.picked ?? new Set();
    state.selecting = state.selecting ?? false;

    const selectBtn = h('button', {
      class: 'btn sm',
      title: 'Marcar várias PRs para agir nelas de uma vez',
      onClick: () => {
        state.selecting = !state.selecting;
        if (!state.selecting) state.picked.clear();
        renderList();
      },
    });

    function syncHeader() {
      selectBtn.classList.toggle('on', state.selecting);
      selectBtn.replaceChildren(icon('checklist'), state.selecting ? 'Sair da seleção' : 'Selecionar');
    }

    function picked() {
      return allItems().filter((pr) => state.picked.has(pr.url));
    }

    function prune() {
      const known = new Set(allItems().map((pr) => pr.url));
      for (const url of [...state.picked]) if (!known.has(url)) state.picked.delete(url);
    }

    function checkbox(pr) {
      const box = h('input', {
        type: 'checkbox',
        class: 'pick',
        title: 'Selecionar para ação em massa',
        'aria-label': `Selecionar ${pr.repo} #${pr.number}`,
        checked: state.picked.has(pr.url),
        onClick: (event) => event.stopPropagation(),
        onChange: (event) => {
          if (event.target.checked) state.picked.add(pr.url);
          else state.picked.delete(pr.url);
          renderList();
        },
      });
      return box;
    }

    function prLine(pr, note) {
      return h('div', { class: 'bulk-pr' }, h('span', { class: 'muted' }, `${pr.repo} #${pr.number}`), h('span', { class: 'title' }, pr.title), note && h('small', { class: 'fg-attention' }, note));
    }

    function planList(planned) {
      return h(
        'div',
        { class: 'bulk-list' },
        planned.targets.map((pr) => prLine(pr)),
        planned.skipped.map(({ pr, reason }) => prLine(pr, `pula: ${reason}`)),
      );
    }

    function plural(count, one, many) {
      return `${count} ${count === 1 ? one : many}`;
    }

    function progress({ title, verb, targets, worker, reload }) {
      let stop = false;
      const bar = h('div', { class: 'bulk-progress' }, h('span', { style: { width: '0%' } }));
      const line = h('div', { class: 'muted' }, 'Começando…');
      const log = h('div', { class: 'bulk-list' });
      const stopBtn = h('button', { class: 'btn', onClick: () => ((stop = true), (stopBtn.disabled = true), (line.textContent = 'Parando depois desta PR…')) }, icon('stop'), 'Parar');
      const foot = h('div', { class: 'modal-foot' }, stopBtn);
      const dialog = openModal({ title, body: h('div', { class: 'modal-body' }, bar, line, log) });
      dialog.append(foot);
      return runEach(targets, worker, {
        shouldStop: () => stop,
        onProgress: ({ index, item, finished }) => {
          bar.firstChild.style.width = `${Math.round((index / Math.max(1, targets.length)) * 100)}%`;
          if (!finished) line.textContent = `${verb} ${index + 1} de ${targets.length}: ${item.repo} #${item.number}`;
        },
      }).then((result) => {
        const text = summary(result);
        line.textContent = `Concluído: ${text}.`;
        log.replaceChildren(
          ...result.failed.map(({ item, error }) => h('div', { class: 'bulk-pr' }, icon('x-circle-fill', 'fg-danger'), h('span', { class: 'muted' }, `${item.repo} #${item.number}`), h('span', { class: 'title' }, item.title), h('small', { class: 'fg-danger' }, error))),
          ...result.pending.map((item) => h('div', { class: 'bulk-pr' }, icon('skip', 'fg-muted'), h('span', { class: 'muted' }, `${item.repo} #${item.number}`), h('span', { class: 'title' }, item.title), h('small', { class: 'muted' }, 'não feita'))),
        );
        foot.replaceChildren(h('button', { class: 'btn primary', onClick: closeModal }, 'Fechar'));
        toast(`${title}: ${text}.`, result.failed.length ? 'bad' : undefined);
        state.picked = new Set([...result.failed.map((one) => one.item.url), ...result.pending.map((one) => one.url)]);
        renderList();
        if (reload !== false && result.done.length) refresh(true);
        return result;
      });
    }

    function confirmPlan({ title, planned, intro, extra, confirmLabel, tone, onConfirm }) {
      if (!planned.targets.length) {
        toast(`${title}: nenhuma das PRs marcadas se aplica (${planned.skipped[0]?.reason ?? 'nada selecionado'}).`, 'bad');
        return;
      }
      const confirmBtn = h('button', { class: `btn ${tone ?? 'primary'}`, onClick: () => onConfirm(confirmBtn) }, confirmLabel(planned.targets.length));
      openModal({
        title,
        wide: true,
        body: h('div', { class: 'modal-body' }, intro && h('p', { class: 'muted' }, intro), extra, planList(planned)),
        footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), confirmBtn],
      });
      return confirmBtn;
    }

    function action(kind, payload) {
      return call('action', { kind, payload });
    }

    function approve(prs) {
      const planned = plan(Kind.Approve, prs, { viewer: state.viewer });
      const area = h('textarea', { rows: 3, placeholder: 'Opcional: vai como comentário da aprovação em cada PR' });
      confirmPlan({
        title: 'Aprovar várias PRs',
        planned,
        intro: 'Cada PR recebe uma review de aprovação no GitHub, uma por vez.',
        extra: h('div', { class: 'field' }, h('label', {}, 'Comentário'), area),
        tone: 'primary',
        confirmLabel: (count) => `Aprovar ${plural(count, 'PR', 'PRs')}`,
        onConfirm: () => {
          const body = area.value.trim();
          progress({ title: 'Aprovação em massa', verb: 'Aprovando', targets: planned.targets, worker: (pr) => action('approve', { url: pr.url, body }) });
        },
      });
      area.focus();
    }

    async function repoMeta(prs) {
      const repos = [...new Set(prs.map((pr) => pr.nameWithOwner))];
      const metas = await Promise.all(repos.map((nameWithOwner) => call('repoMeta', { nameWithOwner }).then((message) => message.meta).catch(() => undefined)));
      return metas.filter(Boolean);
    }

    function datalist(id, values) {
      return h('datalist', { id }, values.map((value) => h('option', { value })));
    }

    async function labels(prs) {
      const metas = await repoMeta(prs);
      const known = [...new Set([...metas.flatMap((meta) => meta.labels.map((one) => one.name)), ...prs.flatMap((pr) => pr.labels.map((one) => one.name))])].sort();
      let mode = Kind.AddLabel;
      const input = h('input', { type: 'text', list: 'bulk-labels', placeholder: 'Nome da label' });
      const seg = h('span', { class: 'segmented' });
      const preview = h('div');
      const confirmBtn = h('button', { class: 'btn primary', disabled: true });
      const draw = () => {
        seg.replaceChildren(
          ...[
            [Kind.AddLabel, 'Pôr'],
            [Kind.RemoveLabel, 'Tirar'],
          ].map(([value, text]) => h('button', { class: mode === value ? 'on' : '', onClick: () => ((mode = value), draw()) }, text)),
        );
        const name = input.value.trim();
        const planned = plan(mode, prs, { label: name });
        preview.replaceChildren(name ? planList(planned) : h('p', { class: 'muted' }, 'Escolha a label para ver em quais PRs ela muda.'));
        confirmBtn.disabled = !name || !planned.targets.length;
        confirmBtn.textContent = name ? `${mode === Kind.AddLabel ? 'Pôr' : 'Tirar'} “${name}” ${mode === Kind.AddLabel ? 'em' : 'de'} ${plural(planned.targets.length, 'PR', 'PRs')}` : 'Escolha a label';
        confirmBtn.onclick = () =>
          progress({ title: mode === Kind.AddLabel ? 'Pôr label' : 'Tirar label', verb: mode === Kind.AddLabel ? 'Pondo' : 'Tirando', targets: planned.targets, worker: (pr) => action(mode, { url: pr.url, label: name }) });
      };
      input.addEventListener('input', draw);
      draw();
      openModal({
        title: 'Label em várias PRs',
        wide: true,
        body: h('div', { class: 'modal-body' }, h('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } }, seg, input, datalist('bulk-labels', known)), preview),
        footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), confirmBtn],
      });
      input.focus();
    }

    async function reviewer(prs) {
      const metas = await repoMeta(prs);
      const users = [...new Set(metas.flatMap((meta) => meta.users.map((one) => one.login)))].sort();
      const input = h('input', { type: 'text', list: 'bulk-users', placeholder: 'login ou org/time' });
      const preview = h('div');
      const confirmBtn = h('button', { class: 'btn primary', disabled: true });
      const draw = () => {
        const login = input.value.trim().replace(/^@/, '');
        const planned = plan(Kind.AddReviewer, prs, { login });
        preview.replaceChildren(login ? planList(planned) : h('p', { class: 'muted' }, 'Escolha quem vai revisar.'));
        confirmBtn.disabled = !login || !planned.targets.length;
        confirmBtn.textContent = login ? `Pedir review de ${login} em ${plural(planned.targets.length, 'PR', 'PRs')}` : 'Escolha o revisor';
        confirmBtn.onclick = () => progress({ title: 'Pedir revisor', verb: 'Pedindo', targets: planned.targets, worker: (pr) => action('addReviewer', { url: pr.url, login }) });
      };
      input.addEventListener('input', draw);
      draw();
      openModal({
        title: 'Pedir review em várias PRs',
        wide: true,
        body: h('div', { class: 'modal-body' }, h('div', { class: 'field' }, h('label', {}, 'Revisor'), input, datalist('bulk-users', users)), preview),
        footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), confirmBtn],
      });
      input.focus();
    }

    function rerun(prs) {
      const planned = plan(Kind.Rerun, prs);
      confirmPlan({
        title: 'Re-rodar o CI que falhou',
        planned,
        intro: 'Em cada PR, só os jobs do GitHub Actions que falharam rodam de novo. Status de serviços externos não têm como ser re-rodados daqui.',
        confirmLabel: (count) => `Re-rodar em ${plural(count, 'PR', 'PRs')}`,
        onConfirm: () =>
          progress({
            title: 'Re-rodar CI',
            verb: 'Re-rodando',
            targets: planned.targets,
            worker: async (pr) => {
              const { runIds } = await call('failedRuns', { url: pr.url });
              if (!runIds?.length) throw new Error('nenhum workflow do GitHub Actions com falha no último commit');
              await action('rerun', { nameWithOwner: pr.nameWithOwner, runIds });
            },
          }),
      });
    }

    function openAll(prs) {
      confirmPlan({
        title: 'Abrir no GitHub',
        planned: plan(Kind.Open, prs),
        intro: 'Abre uma aba do navegador para cada PR.',
        confirmLabel: (count) => `Abrir ${plural(count, 'aba', 'abas')}`,
        onConfirm: () => {
          closeModal();
          for (const pr of prs) send('openExternal', { url: pr.url });
        },
      });
    }

    function review(prs) {
      batchModal({ title: plural(prs.length, 'PR selecionada', 'PRs selecionadas') }, prs);
    }

    const ACTIONS = [
      ['check', 'Aprovar', approve],
      ['tag', 'Label', labels],
      ['person', 'Pedir revisor', reviewer],
      ['sync', 'Re-rodar CI', rerun],
      ['sparkle-fill', 'Revisar com Claude', review],
      ['link-external', 'Abrir no GitHub', openAll],
    ];

    function bar() {
      prune();
      syncHeader();
      document.querySelector('.list')?.classList.toggle('selecting', state.selecting || state.picked.size > 0);
      if (!state.selecting && !state.picked.size) return undefined;
      const prs = picked();
      const shown = visibleItems();
      const allShown = shown.length > 0 && shown.every((pr) => state.picked.has(pr.url));
      return h(
        'div',
        { class: 'bulk-bar', role: 'toolbar', 'aria-label': 'Ações nas PRs selecionadas' },
        h(
          'div',
          { class: 'bulk-head' },
          h('strong', {}, prs.length ? plural(prs.length, 'selecionada', 'selecionadas') : 'Marque as PRs'),
          h(
            'button',
            {
              class: 'btn xs invisible',
              onClick: () => {
                if (allShown) shown.forEach((pr) => state.picked.delete(pr.url));
                else shown.forEach((pr) => state.picked.add(pr.url));
                renderList();
              },
            },
            allShown ? 'Desmarcar as visíveis' : `Marcar as ${shown.length} visíveis`,
          ),
          h('span', { style: { flex: '1' } }),
          h(
            'button',
            {
              class: 'btn xs invisible icon-only',
              title: 'Limpar a seleção',
              onClick: () => {
                state.picked.clear();
                state.selecting = false;
                renderList();
              },
            },
            icon('x'),
          ),
        ),
        h(
          'div',
          { class: 'bulk-actions' },
          ACTIONS.map(([symbol, text, run]) =>
            h(
              'button',
              {
                class: `btn xs${symbol === 'sparkle-fill' ? ' claude' : ''}`,
                disabled: !prs.length,
                onClick: () => {
                  Promise.resolve(run(prs)).catch((error) => toast(error.message, 'bad'));
                },
              },
              icon(symbol),
              text,
            ),
          ),
        ),
      );
    }

    syncHeader();
    return { header: () => [selectBtn], checkbox, bar, isPicked: (pr) => state.picked.has(pr.url) };
  }

  return { Kind, plan, runEach, summary, runIdsFromRollup, create };
});

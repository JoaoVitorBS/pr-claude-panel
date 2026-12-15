(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Author = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const FIX_SUFFIX = '#fix';
  const FAILED_ROLLUP = ['FAILURE', 'ERROR'];

  function isAuthorOf(pr, login) {
    return Boolean(login) && String(pr?.author ?? '').toLowerCase() === String(login).toLowerCase();
  }

  function ciFailing(pr) {
    return FAILED_ROLLUP.includes(pr?.checks) || (pr?.checksList ?? []).some((one) => one.state === 'failed');
  }

  function patchRows(patch) {
    return String(patch ?? '')
      .split('\n')
      .map((line) => {
        if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(line)) return { tone: 'file', line };
        if (line.startsWith('@@')) return { tone: 'hunk', line };
        if (line.startsWith('+')) return { tone: 'add', line };
        if (line.startsWith('-')) return { tone: 'del', line };
        return { tone: '', line };
      });
  }

  function chosenReplies(items) {
    return items
      .filter((item) => item.on && (item.body.trim() || (item.kind === 'thread' && item.resolve)))
      .map((item) => ({ key: item.key, kind: item.kind, id: item.id, who: item.who, comments: item.comments, body: item.body.trim(), resolve: item.kind === 'thread' && item.resolve }));
  }

  /** The author's buttons and modals, plugged into the dashboard through a small API (see `Author.create` in media/dashboard.js). */
  function create(api) {
    const { h, icon, md, call, send, toast, openModal, closeModal } = api;
    let viewer;
    const running = new Map();
    const fixLogs = new Map();

    call('authorViewer')
      .then(({ login }) => {
        viewer = login;
        api.renderDetail();
      })
      .catch(() => undefined);

    window.addEventListener('message', (event) => {
      const message = event.data ?? {};
      if (message.type !== 'chatItem' && message.type !== 'chatLive') return;
      const log = fixLogs.get(message.url);
      if (!log) return;
      if (message.type === 'chatItem') log.items[message.index] = message.item;
      else log.live = message.text;
      log.draw?.();
    });

    function setRunning(url, kind) {
      if (kind) running.set(url, kind);
      else running.delete(url);
      api.renderDetail();
    }

    /** One author action per PR at a time; clicking while a fix runs reopens its log. */
    function claim(pr, kind) {
      const now = running.get(pr.url);
      if (!now) {
        setRunning(pr.url, kind);
        return true;
      }
      if (now === 'fix' || now === 'ci') showFixLog(pr);
      else toast('O Claude ainda está trabalhando nesta PR.', 'bad');
      return false;
    }

    function buttons(pr) {
      if (!pr || pr.state !== 'OPEN' || !isAuthorOf(pr, viewer)) return null;
      const now = running.get(pr.url);
      const open = (pr.threads ?? []).filter((one) => !one.resolved).length;
      const spinner = (kind) => now === kind && h('span', { class: 'spinner' });
      return h(
        'div',
        { class: 'claude-bar author-bar' },
        h('span', { class: 'tag', title: 'Ações do Claude para a PR que você abriu' }, icon('person'), 'Sua PR'),
        h(
          'button',
          { class: 'btn sm claude', title: 'O Claude sugere a resposta de cada conversa aberta; você revisa e publica', onClick: () => suggestReplies(pr) },
          spinner('replies') || icon('reply'),
          'Responder comentários',
          open ? h('span', { class: 'counter' }, open) : '',
        ),
        h(
          'button',
          { class: 'btn sm claude', title: 'O Claude corrige num worktree na branch da PR; você vê o diff antes de enviar', onClick: () => startFix(pr, 'requests') },
          spinner('fix') || icon('pencil'),
          'Corrigir o que pediram',
        ),
        ciFailing(pr) &&
          h(
            'button',
            { class: 'btn sm claude', title: 'O Claude lê o log do CI e corrige num worktree na branch da PR', onClick: () => startFix(pr, 'ci') },
            spinner('ci') || icon('workflow'),
            'Consertar o CI',
          ),
        h('button', { class: 'btn sm claude', title: 'Gerar ou melhorar a descrição a partir do diff, dos commits e da demanda', onClick: () => describe(pr) }, spinner('description') || icon('file'), 'Descrição'),
      );
    }

    async function suggestReplies(pr) {
      if (!claim(pr, 'replies')) return;
      api.openChat();
      const busy = toast('O Claude está lendo as conversas no head da PR…', 'busy');
      try {
        const result = await call('authorReplies', { pr: api.prRef(pr) });
        busy.remove();
        if (!result.items?.length) return toast(result.note ?? 'Nenhuma conversa aberta esperando resposta.');
        repliesModal(pr, result);
      } catch (error) {
        busy.remove();
        toast(`Não deu para sugerir as respostas: ${error.message}`, 'bad');
      } finally {
        setRunning(pr.url);
      }
    }

    function conversationView(item) {
      const last = item.comments[item.comments.length - 1];
      const where = item.kind === 'thread' ? `${item.path}${item.line ? `:${item.line}` : ''}` : item.review === 'CHANGES_REQUESTED' ? 'review pedindo mudanças' : 'comentário geral';
      return h(
        'div',
        { class: 'muted', style: { fontSize: '12px' } },
        h('code', { class: 'finding-loc' }, where),
        item.outdated ? ' (desatualizada)' : '',
        h('div', { style: { maxHeight: '140px', overflow: 'auto', margin: '4px 0', paddingLeft: '8px', borderLeft: '3px solid var(--border-default)' } }, h('strong', {}, `@${last.login}`), md(last.body)),
        item.comments.length > 1 ? `${item.comments.length} comentários na conversa` : '',
      );
    }

    function repliesModal(pr, { items: raw, error }) {
      const items = raw.map((item) => ({ ...item, on: Boolean(item.body) }));
      const submit = h('button', { class: 'btn primary' });
      const drawSubmit = () => {
        const count = chosenReplies(items).length;
        submit.disabled = !count;
        submit.replaceChildren(icon('reply'), count === 1 ? 'Publicar 1 resposta' : `Publicar ${count} respostas`);
      };
      const rows = items.map((item) => {
        const box = h('input', { type: 'checkbox', checked: item.on });
        const area = h('textarea', { rows: Math.min(10, Math.max(3, item.body.split('\n').length + 1)), value: item.body, placeholder: 'Sem resposta sugerida. Escreva a sua ou deixe desmarcado.' });
        const resolve = item.kind === 'thread' ? h('input', { type: 'checkbox', checked: item.resolve }) : undefined;
        const row = h('div', { class: `finding-item${item.on ? '' : ' off'}` });
        box.addEventListener('change', () => {
          item.on = box.checked;
          row.classList.toggle('off', !item.on);
          drawSubmit();
        });
        area.addEventListener('input', () => {
          item.body = area.value;
          if (item.body.trim() && !item.on) {
            item.on = box.checked = true;
            row.classList.remove('off');
          }
          drawSubmit();
        });
        resolve?.addEventListener('change', () => {
          item.resolve = resolve.checked;
          drawSubmit();
        });
        row.append(
          h(
            'div',
            { class: 'finding-item-head' },
            h('label', { class: 'finding-check' }, box, h('strong', {}, item.key), ` · @${item.who}`),
            h('span', { style: { flex: '1' } }),
            item.url && h('a', { href: '#', onClick: (event) => (event.preventDefault(), send('openExternal', { url: item.url })) }, icon('link-external')),
          ),
          conversationView(item),
          area,
          resolve && h('label', { class: 'muted', style: { display: 'flex', gap: '6px', alignItems: 'center' } }, resolve, 'Resolver a conversa depois de responder'),
        );
        return row;
      });
      drawSubmit();
      submit.addEventListener('click', async () => {
        const replies = chosenReplies(items);
        if (!replies.length) return;
        submit.disabled = true;
        const busy = toast('Publicando no GitHub…', 'busy');
        try {
          const { results } = await call('authorPublishReplies', { pr: api.prRef(pr), replies });
          busy.remove();
          const failed = results.filter((one) => !one.ok);
          if (failed.length) toast(`${failed.length} de ${results.length} não foram: ${failed.map((one) => `${one.key} (${one.error})`).join('; ')}`, 'bad');
          else toast(results.length === 1 ? 'Resposta publicada.' : `${results.length} respostas publicadas.`);
          closeModal();
          api.reload(pr.url);
        } catch (failure) {
          busy.remove();
          submit.disabled = false;
          toast(`O GitHub recusou: ${failure.message}`, 'bad');
        }
      });
      openModal({
        title: `Responder comentários · ${pr.repo} #${pr.number}`,
        wide: true,
        body: h(
          'div',
          { class: 'modal-body' },
          error && h('div', { class: 'chat-note fg-attention' }, icon('alert'), ` ${error} Escreva as respostas à mão ou peça de novo.`),
          h('div', { class: 'finding-list' }, rows),
          h('small', { class: 'muted' }, 'Sugestões do Claude, editáveis. Só sai o que estiver marcado, pela sua conta do GitHub: a resposta entra na conversa da linha (ou como comentário da PR, citando o original).'),
        ),
        footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), submit],
      });
    }

    async function describe(pr) {
      if (!claim(pr, 'description')) return;
      api.openChat();
      const busy = toast('O Claude está escrevendo a descrição…', 'busy');
      try {
        const result = await call('authorDescription', { pr: api.prRef(pr) });
        busy.remove();
        descriptionModal(pr, result);
      } catch (error) {
        busy.remove();
        toast(`Não deu para gerar a descrição: ${error.message}`, 'bad');
      } finally {
        setRunning(pr.url);
      }
    }

    function descriptionModal(pr, { body, error }) {
      const { tabs, body: editor, area } = api.writer({ value: body, rows: 18 });
      const save = async () => {
        const value = area.value.trim();
        if (!value) return area.focus();
        const busy = toast('Salvando a descrição…', 'busy');
        try {
          await call('action', { kind: 'editBody', payload: { url: pr.url, nameWithOwner: pr.nameWithOwner, number: pr.number, body: value } });
          busy.remove();
          toast('Descrição da PR atualizada.');
          closeModal();
          api.reload(pr.url);
        } catch (failure) {
          busy.remove();
          toast(`O GitHub recusou: ${failure.message}`, 'bad');
        }
      };
      openModal({
        title: `Descrição · ${pr.repo} #${pr.number}`,
        wide: true,
        body: h(
          'div',
          { class: 'modal-body' },
          error && h('div', { class: 'chat-note fg-attention' }, icon('alert'), ` ${error}`),
          h('div', { class: 'editor' }, tabs, editor),
          h('small', { class: 'muted' }, 'Texto do Claude, editável. Só grava na PR quando você salvar; a descrição atual é substituída.'),
        ),
        footer: [
          h('button', { class: 'btn invisible left', onClick: () => send('copy', { text: area.value }) }, icon('copy'), 'Copiar'),
          h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'),
          h('button', { class: 'btn primary', onClick: save }, icon('check'), 'Salvar descrição'),
        ],
      });
      area.focus();
    }

    const FIX_TEXT = {
      requests: ['Corrigir o que pediram', 'O Claude vai corrigir o que os revisores pediram nas conversas abertas.'],
      ci: ['Consertar o CI', 'O Claude vai ler os checks que falharam (gh pr checks e gh run view --log-failed) e corrigir.'],
    };

    function startFix(pr, kind) {
      if (running.has(pr.url)) return void claim(pr, kind);
      const [title, what] = FIX_TEXT[kind];
      openModal({
        title: `${title} · ${pr.repo} #${pr.number}`,
        body: h(
          'div',
          { class: 'modal-body' },
          h('p', {}, what),
          h('p', {}, 'Ele trabalha num worktree só desta correção, na branch ', h('code', {}, pr.head), ', com escrita liberada só dentro dele. Commit, push e qualquer escrita no GitHub ficam bloqueados; comandos de terminal pedem a sua permissão aqui.'),
          h('p', {}, 'No fim você vê o diff e escolhe: descartar, abrir no editor ou commitar e enviar para a branch da PR.'),
        ),
        footer: [h('button', { class: 'btn', onClick: closeModal }, 'Cancelar'), h('button', { class: 'btn claude solid', onClick: () => runFix(pr, kind) }, icon('sparkle-fill'), 'Começar')],
      });
    }

    async function runFix(pr, kind) {
      if (!claim(pr, kind === 'ci' ? 'ci' : 'fix')) return;
      const key = `${pr.url}${FIX_SUFFIX}`;
      fixLogs.set(key, { items: [], live: '' });
      showFixLog(pr);
      try {
        const result = await call('authorFix', { pr: api.prRef(pr), kind });
        fixLogs.delete(key);
        setRunning(pr.url);
        diffModal(pr, result);
      } catch (error) {
        fixLogs.delete(key);
        setRunning(pr.url);
        closeModal();
        toast(`A correção não rodou: ${error.message}`, 'bad');
      }
    }

    function showFixLog(pr) {
      const key = `${pr.url}${FIX_SUFFIX}`;
      const log = fixLogs.get(key);
      if (!log) return;
      const list = h('div', { class: 'chat-list', style: { maxHeight: '55vh', overflow: 'auto', display: 'grid', gap: '6px' } });
      log.draw = () => {
        if (!list.isConnected) return (log.draw = undefined);
        const views = log.items.filter(Boolean).map((item) => api.chatItemView(item, key));
        if (log.live) views.push(h('div', { class: 'chat-assistant' }, md(log.live)));
        if (!views.length) views.push(h('div', { class: 'muted' }, h('span', { class: 'spinner' }), ' Preparando o worktree na branch da PR…'));
        list.replaceChildren(...views);
        list.scrollTop = list.scrollHeight;
      };
      openModal({
        title: `Claude corrigindo · ${pr.repo} #${pr.number}`,
        wide: true,
        body: h('div', { class: 'modal-body' }, list, h('small', { class: 'muted' }, 'Pode fechar esta janela: a correção continua, e o diff abre quando terminar.')),
        footer: [
          h('button', { class: 'btn danger', onClick: () => send('chatStop', { url: key }) }, icon('stop'), 'Parar'),
          h('button', { class: 'btn', onClick: closeModal }, 'Esconder'),
        ],
      });
      log.draw();
    }

    function diffView(result) {
      return h(
        'div',
        { class: 'thread-hunk', style: { maxHeight: '45vh', overflow: 'auto', border: '1px solid var(--border-default)', borderRadius: '6px' } },
        patchRows(result.patch).map(({ tone, line }) => h('div', { class: tone === 'file' ? 'hunk' : tone, style: tone === 'file' ? { fontWeight: '600' } : undefined }, line || ' ')),
        result.truncated && h('div', { class: 'hunk' }, '… diff cortado; abra no editor para ver o resto.'),
      );
    }

    function diffModal(pr, result) {
      const hasChanges = result.files?.length > 0;
      const message = h('textarea', { rows: 3, value: result.message ?? '', style: { fontFamily: 'var(--mono)', fontSize: '12px' } });
      const act = async (type, busyText, done, extra) => {
        const busy = toast(busyText, 'busy');
        try {
          const answer = await call(type, { pr: api.prRef(pr), ...extra });
          busy.remove();
          if (done) toast(done(answer));
          return answer;
        } catch (error) {
          busy.remove();
          toast(error.message, 'bad');
          return undefined;
        }
      };
      const commit = async () => {
        if (!message.value.trim()) return message.focus();
        const answer = await act('authorFixCommit', `Enviando para ${pr.head}…`, (one) => `Commit ${one.sha.slice(0, 7)} enviado para ${one.branch}.`, { message: message.value });
        if (!answer) return;
        closeModal();
        api.reload(pr.url);
      };
      const discardButton = h('button', { class: 'btn danger left' }, icon('trash'), 'Descartar');
      let armed = !hasChanges;
      discardButton.addEventListener('click', async () => {
        if (!armed) {
          armed = true;
          discardButton.replaceChildren(icon('trash'), 'Confirmar: apagar as mudanças');
          return;
        }
        if (await act('authorFixDiscard', 'Descartando…', () => 'Correção descartada.')) closeModal();
      });
      openModal({
        title: `${hasChanges ? 'Diff da correção' : 'Correção sem mudanças'} · ${pr.repo} #${pr.number}`,
        wide: true,
        body: h(
          'div',
          { class: 'modal-body' },
          result.pending && h('div', { class: 'chat-note fg-attention' }, icon('alert'), ' Ficou uma correção anterior sem enviar nesta PR. Este é o diff dela; descarte para começar outra.'),
          result.failed && h('div', { class: 'chat-note fg-danger' }, icon('alert'), ' O Claude parou antes de terminar; confira o diff com cuidado.'),
          result.summary && h('details', { open: !hasChanges }, h('summary', {}, 'O que o Claude disse'), h('div', { style: { maxHeight: '25vh', overflow: 'auto' } }, md(result.summary))),
          hasChanges
            ? [
                h('pre', { class: 'chat-pre' }, result.stat),
                diffView(result),
                h('div', { class: 'field' }, h('label', {}, 'Mensagem do commit'), message),
                h('small', { class: 'muted' }, `Commitar e enviar faz git commit no worktree e git push para ${pr.head} (sem force). Nada foi enviado ainda.`),
              ]
            : h('p', {}, 'O Claude não mudou nenhum arquivo.'),
          h('small', { class: 'muted' }, 'Worktree: ', h('code', {}, result.folder)),
        ),
        footer: [
          discardButton,
          h('button', { class: 'btn', onClick: () => act('authorFixOpen', 'Abrindo o worktree…') }, icon('link-external'), 'Abrir no editor'),
          hasChanges && h('button', { class: 'btn primary', onClick: commit }, icon('git-commit'), 'Commitar e enviar'),
        ],
      });
    }

    return { buttons };
  }

  return { create, isAuthorOf, ciFailing, patchRows, chosenReplies };
});

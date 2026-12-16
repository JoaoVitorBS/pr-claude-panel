const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./fake-vscode');
const { waitFor } = require('./helpers');
const { BatchReview, Status } = require('../lib/batch');

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSession {
  constructor(url, world) {
    this.url = url;
    this.world = world;
    this.busy = false;
    this.listeners = new Set();
    this.sent = [];
    this.forgotten = [];
  }

  listen(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event) {
    for (const fn of [...this.listeners]) fn(event);
  }

  idle() {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => {
      const stop = this.listen((event) => {
        if (event.kind === 'busy' && !event.busy) {
          stop();
          resolve();
        }
      });
    });
  }

  async info() {
    if (this.world.infoFails) throw new Error('O Claude não respondeu a tempo.');
    return { commands: this.world.commands ?? [] };
  }

  forgetWorktree(folder) {
    this.forgotten.push(folder);
  }

  async send(text, options) {
    const behavior = this.world.behavior(this.url);
    this.sent.push({ text, options });
    this.busy = true;
    this.world.running++;
    this.world.peak = Math.max(this.world.peak, this.world.running);
    if (behavior.permission) {
      setTimeout(() => this.emit({ kind: 'permission' }), 5);
      setTimeout(() => this.emit({ kind: 'answered' }), behavior.answerAfter ?? 1000);
    }
    setTimeout(() => {
      this.world.running--;
      this.lastResult = behavior.result;
      this.busy = false;
      this.emit({ kind: 'busy', busy: false });
    }, behavior.ms ?? 20);
  }
}

function setup({ behavior = () => ({ result: { isError: false, text: 'ok\n\nVeredito: APROVAR', cost: 0.1, ms: 900 } }), prepare, worktrees, commands, infoFails } = {}) {
  const world = { running: 0, peak: 0, behavior, commands, infoFails };
  const sessions = new Map();
  const chats = {
    session: (url, pr) => {
      if (!sessions.has(url)) sessions.set(url, new FakeSession(url, world));
      sessions.get(url).pr = pr;
      return sessions.get(url);
    },
  };
  const snapshots = [];
  const recorded = [];
  const opened = [];
  const prompts = [];
  const batch = new BatchReview({
    chats,
    worktrees,
    post: (message) => snapshots.push(JSON.parse(JSON.stringify(message.items))),
    prepare: prepare ?? (async (ref) => ({ ...ref, rules: { groups: [{ files: ['AGENTS.md', 'CLAUDE.md'] }], adrs: 3 } })),
    prompt: (pr, template) => {
      prompts.push({ url: pr.url, template });
      return `${template ?? '/code-review ${url}'}`.replace('${url}', pr.url);
    },
    openPull: (url) => opened.push(url),
    reviews: { record: (url, entry) => recorded.push({ url, ...entry }) },
  });
  return { batch, world, chats, sessions, snapshots, recorded, opened, prompts };
}

const prs = (...numbers) => numbers.map((n) => ({ url: `https://github.com/o/r/pull/${n}`, number: n, repo: 'r', title: `PR ${n}`, headOid: `sha${n}` }));
const statuses = (batch) => Object.fromEntries([...batch.items].map(([url, item]) => [Number(url.split('/').pop()), item.status]));
const finished = (batch) => [...batch.items.values()].every((item) => [Status.Done, Status.Failed, Status.Canceled].includes(item.status)) && !batch.active;

test.beforeEach(() => fake.reset());

test('respeita a concorrência configurada e revisa todas as PRs', async () => {
  fake.configure({ batchConcurrency: 2 });
  const { batch, world, sessions } = setup();
  batch.start(prs(1, 2, 3, 4, 5));
  await waitFor(() => finished(batch), { label: 'lote terminar' });
  assert.equal(world.peak, 2);
  assert.deepEqual(statuses(batch), { 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'done' });
  assert.deepEqual([...sessions.values()].map((s) => s.sent.length), [1, 1, 1, 1, 1]);
});

test('a concorrência fica entre 1 e 4 mesmo com valor fora da faixa', async () => {
  const { batch } = setup();
  fake.configure({ batchConcurrency: 10 });
  assert.equal(batch.concurrency(), 4);
  fake.configure({ batchConcurrency: 0 });
  assert.equal(batch.concurrency(), 2);
  fake.configure({ batchConcurrency: -3 });
  assert.equal(batch.concurrency(), 1);
});

test('pedir de novo uma PR que ainda está no lote não a duplica', async () => {
  const { batch, sessions } = setup();
  batch.start(prs(1, 2, 3));
  batch.start(prs(1, 2));
  await waitFor(() => finished(batch));
  assert.deepEqual([...sessions.values()].map((s) => s.sent.length), [1, 1, 1]);
});

test('PR que pede permissão fica aguardando e volta a revisar quando a pessoa responde', async () => {
  const { batch, snapshots } = setup({
    behavior: (url) => (url.endsWith('/2') ? { permission: true, answerAfter: 30, ms: 60, result: { isError: false, text: 'Veredito: COMENTAR' } } : { ms: 10, result: { isError: false, text: 'Veredito: APROVAR' } }),
  });
  batch.start(prs(1, 2));
  await waitFor(() => finished(batch));
  const trail = snapshots.map((items) => items['https://github.com/o/r/pull/2'].status).filter((status, i, all) => status !== all[i - 1]);
  assert.deepEqual(trail, ['queued', 'preparing', 'running', 'waiting', 'running', 'done']);
});

test('falha do Claude e falha no preparo viram status de falha com o motivo', async () => {
  const { batch, recorded } = setup({
    behavior: (url) => (url.endsWith('/1') ? { result: { isError: true, text: 'limite de uso' } } : url.endsWith('/2') ? { result: undefined } : { result: { isError: false, text: 'Veredito: APROVAR' } }),
    prepare: async (ref) => {
      if (ref.number === 3) throw new Error('gh fora do ar');
      return ref;
    },
  });
  batch.start(prs(1, 2, 3));
  await waitFor(() => finished(batch));
  assert.deepEqual(statuses(batch), { 1: 'failed', 2: 'failed', 3: 'failed' });
  assert.equal(batch.items.get('https://github.com/o/r/pull/1').error, 'limite de uso');
  assert.equal(batch.items.get('https://github.com/o/r/pull/2').error, 'O Claude parou antes de terminar.');
  assert.equal(batch.items.get('https://github.com/o/r/pull/3').error, 'gh fora do ar');
  assert.deepEqual(recorded, [], 'revisão com falha não marca o head como revisado');
});

test('guarda veredito, custo e tempo e registra o head revisado', async () => {
  const { batch, recorded } = setup({ behavior: () => ({ result: { isError: false, text: 'Resumo\n\nVeredito: PEDIR MUDANÇAS', cost: 0.42, ms: 1234 } }) });
  batch.start(prs(7));
  await waitFor(() => finished(batch));
  const item = batch.items.get('https://github.com/o/r/pull/7');
  assert.equal(item.status, 'done');
  assert.equal(item.verdict, 'requestChanges');
  assert.equal(item.cost, 0.42);
  assert.equal(item.ms, 1234);
  assert.equal(item.seen, false);
  assert.equal(item.rules, 3, 'dois arquivos de regra e as ADRs');
  assert.deepEqual(recorded, [{ url: 'https://github.com/o/r/pull/7', oid: 'sha7', verdict: 'requestChanges', cost: 0.42, title: 'PR 7' }]);
  batch.markSeen('https://github.com/o/r/pull/7');
  assert.equal(item.seen, true);
});

test('o pedido vai como revisão só leitura e o resultado da revisão anterior não conta como o desta', async () => {
  const { batch, chats, sessions } = setup({ behavior: () => ({ result: undefined }) });
  chats.session('https://github.com/o/r/pull/1').lastResult = { isError: false, text: 'Veredito: APROVAR' };
  batch.start(prs(1));
  await waitFor(() => finished(batch));
  const [sent] = sessions.get('https://github.com/o/r/pull/1').sent;
  assert.deepEqual(sent.options, { review: true, worktree: undefined, wrapUp: true });
  assert.equal(batch.items.get('https://github.com/o/r/pull/1').status, 'failed');
});

test('comando escolhido que existe no repositório é usado', async () => {
  const { batch, prompts } = setup({ commands: [{ name: 'executar-review' }] });
  batch.start(prs(1), '/executar-review ${url}');
  await waitFor(() => finished(batch));
  assert.deepEqual(prompts, [{ url: 'https://github.com/o/r/pull/1', template: '/executar-review ${url}' }]);
  assert.equal(batch.items.get('https://github.com/o/r/pull/1').command, '/executar-review ${url}');
  assert.equal(batch.items.get('https://github.com/o/r/pull/1').note, undefined);
});

test('comando indisponível no repositório cai no padrão e deixa uma nota', async () => {
  const { batch, prompts } = setup({ commands: [{ name: 'code-review' }] });
  batch.start(prs(1), '/executar-review ${url}');
  await waitFor(() => finished(batch));
  assert.deepEqual(prompts, [{ url: 'https://github.com/o/r/pull/1', template: undefined }]);
  assert.equal(batch.items.get('https://github.com/o/r/pull/1').note, '/executar-review não existe em r; usei o comando padrão do repositório.');
});

test('sem conseguir listar os comandos, mantém o escolhido', async () => {
  const { batch, prompts } = setup({ infoFails: true });
  batch.start(prs(1), '/executar-review ${url}');
  await waitFor(() => finished(batch));
  assert.equal(prompts[0].template, '/executar-review ${url}');
});

test('com clone local, revisa num worktree e o remove no fim, mesmo com falha', async () => {
  const calls = [];
  const worktrees = {
    prepare: async (pr) => (calls.push(['prepare', pr.number]), { folder: `/wt/${pr.number}`, sha: `sha${pr.number}` }),
    remove: async (pr) => calls.push(['remove', pr.number]),
  };
  const { batch, sessions } = setup({ worktrees, behavior: (url) => ({ result: { isError: url.endsWith('/2'), text: 'Veredito: APROVAR' } }) });
  batch.start(prs(1, 2).map((pr) => ({ ...pr, path: '/clone' })));
  await waitFor(() => finished(batch));
  const first = sessions.get('https://github.com/o/r/pull/1');
  assert.deepEqual(first.sent[0].options.worktree, { folder: '/wt/1', sha: 'sha1' });
  assert.deepEqual(first.forgotten, ['/wt/1']);
  assert.deepEqual(sessions.get('https://github.com/o/r/pull/2').forgotten, ['/wt/2']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'remove').map(([, n]) => n).sort(), [1, 2]);
});

test('worktree que falha não impede a revisão e vira nota; sem clone nem tenta', async () => {
  const worktrees = {
    prepare: async () => {
      throw new Error('fetch recusado');
    },
    remove: async () => assert.fail('nada para remover'),
  };
  const { batch, sessions } = setup({ worktrees });
  batch.start([{ ...prs(1)[0], path: '/clone' }, prs(2)[0]]);
  await waitFor(() => finished(batch));
  assert.deepEqual(statuses(batch), { 1: 'done', 2: 'done' });
  assert.equal(batch.items.get('https://github.com/o/r/pull/1').note, 'Não consegui montar o worktree da PR (fetch recusado); o Claude leu a cópia local.');
  assert.equal(sessions.get('https://github.com/o/r/pull/1').sent[0].options.worktree, undefined);
  assert.equal(batch.items.get('https://github.com/o/r/pull/2').note, undefined);
});

test('reviewInWorktree desligado não monta worktree', async () => {
  fake.configure({ reviewInWorktree: false });
  const worktrees = { prepare: async () => assert.fail('não devia montar'), remove: async () => {} };
  const { batch } = setup({ worktrees });
  batch.start([{ ...prs(1)[0], path: '/clone' }]);
  await waitFor(() => finished(batch));
  assert.equal(batch.items.get('https://github.com/o/r/pull/1').status, 'done');
});

test('stop cancela o que ainda estava na fila e deixa terminar o que já começou', async () => {
  fake.configure({ batchConcurrency: 1 });
  const { batch } = setup({ behavior: () => ({ ms: 30, result: { isError: false, text: 'Veredito: APROVAR' } }) });
  batch.start(prs(1, 2, 3));
  await waitFor(() => batch.items.get('https://github.com/o/r/pull/1').status === 'running');
  batch.stop();
  await waitFor(() => finished(batch));
  assert.deepEqual(statuses(batch), { 1: 'done', 2: 'canceled', 3: 'canceled' });
  assert.equal(batch.isActive('https://github.com/o/r/pull/2'), false);
});

test('avisa uma vez no fim, com a contagem de falhas, e o botão abre o painel', async () => {
  fake.state.answers.push('Abrir o painel');
  const { batch, opened } = setup({ behavior: (url) => ({ result: { isError: url.endsWith('/3'), text: url.endsWith('/3') ? 'boom' : 'Veredito: APROVAR' } }) });
  batch.start(prs(1, 2, 3));
  await waitFor(() => fake.state.messages.info.length);
  await tick(20);
  assert.deepEqual(fake.state.messages.info, [
    { text: 'Revisão em lote concluída: 2 PR(s) revisada(s), 1 com falha. O resultado está no chat de cada PR.', items: ['Abrir o painel'] },
  ]);
  assert.equal(opened.length, 1);

  batch.finishIfDone();
  assert.equal(fake.state.messages.info.length, 1, 'não repete o aviso sem PR nova');
});

test('aviso sem falha não fala em falha', async () => {
  const { batch } = setup();
  batch.start(prs(1));
  await waitFor(() => fake.state.messages.info.length);
  assert.equal(fake.state.messages.info[0].text, 'Revisão em lote concluída: 1 PR(s) revisada(s). O resultado está no chat de cada PR.');
});

test('onChange avisa a cada mudança e o dispose para de avisar', async () => {
  const { batch } = setup();
  let calls = 0;
  const watch = batch.onChange(() => calls++);
  batch.start(prs(1));
  await waitFor(() => finished(batch));
  assert.ok(calls >= 4);
  watch.dispose();
  const before = calls;
  batch.broadcast();
  assert.equal(calls, before);
});

test('revisar de novo a mesma PR avisa de novo no fim', async () => {
  const { batch } = setup();
  batch.start(prs(1));
  await waitFor(() => fake.state.messages.info.length === 1);
  batch.start(prs(1));
  await waitFor(() => finished(batch) && batch.items.get('https://github.com/o/r/pull/1').status === 'done');
  await tick(20);
  assert.equal(fake.state.messages.info.length, 2);
});

test('o aviso de uma rodada nova conta só as PRs dessa rodada', async () => {
  const { batch } = setup();
  batch.start(prs(1));
  await waitFor(() => fake.state.messages.info.length === 1);
  batch.start(prs(2));
  await waitFor(() => fake.state.messages.info.length === 2);
  assert.match(fake.state.messages.info[1].text, /: 1 PR\(s\) revisada\(s\)/);
});

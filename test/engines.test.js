const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./fake-vscode');
const { waitFor } = require('./helpers');
const { runEngines, startChatReview, reviewEngines } = require('../lib/engines/review');
const { BatchReview, Status } = require('../lib/batch');

const answer = (findings, verdict) => ['Resumo.', '', '```achados', JSON.stringify(findings), '```', '', `Veredito: ${verdict}`].join('\n');
const at = (path, line, body) => ({ path, line, side: 'RIGHT', severity: 'média', body });

/** Sessão de chat falsa: guarda os itens como a ChatSession e simula a resposta do Claude. */
class FakeSession {
  constructor(claude = {}) {
    this.claude = claude;
    this.items = [];
    this.busy = false;
    this.listeners = new Set();
    this.sent = [];
    this.cwd = '/sem-clone';
    this.infoCalls = 0;
  }

  push(item) {
    this.items.push(item);
    return this.items.length - 1;
  }

  patch(index, changes) {
    this.items[index] = { ...this.items[index], ...changes };
  }

  listen(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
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
    this.infoCalls++;
    return { commands: [] };
  }

  forgetWorktree() {}

  async send(text, options) {
    this.sent.push({ text, options });
    this.push({ role: 'user', text });
    this.busy = true;
    setTimeout(() => {
      this.push({ role: 'assistant', text: this.claude.text ?? 'ok' });
      this.lastResult = { isError: Boolean(this.claude.isError), text: this.claude.text ?? 'ok', cost: 0.12, ms: 900 };
      this.push({ role: 'result', isError: Boolean(this.claude.isError) });
      this.busy = false;
      for (const fn of [...this.listeners]) fn({ kind: 'busy', busy: false });
    }, this.claude.ms ?? 15);
  }
}

function codexRunner(outcome, { ms = 10, commands = 2 } = {}) {
  const calls = [];
  return {
    calls,
    loadDiff: async () => 'diff --git a/src/cart.js b/src/cart.js',
    run: async (options) => {
      calls.push(options);
      for (let i = 0; i < commands; i++) options.onEvent({ type: 'item.started', item: { type: 'command_execution', command: 'ls' } });
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { usage: { input: 10, cached: 0, output: 5, reasoning: 0 }, ms: 1200, ...outcome };
    },
  };
}

const pr = { url: 'https://github.com/o/r/pull/3', number: 3, title: 'T', nameWithOwner: 'o/r', repo: 'r', owner: 'o', author: 'ana', head: 'h', base: 'main', path: '/clone', headOid: 'sha3' };

test.beforeEach(() => fake.reset());

test('reviewEngines lê prClaude.reviewEngines e o padrão é só o Claude', () => {
  assert.deepEqual(reviewEngines(), ['claude']);
  fake.configure({ reviewEngines: ['claude', 'codex'] });
  assert.deepEqual(reviewEngines(), ['claude', 'codex']);
  assert.deepEqual(reviewEngines(['codex']), ['codex']);
});

test('só o Codex: não chama o Claude, roda no worktree e devolve o veredito do Codex', async () => {
  const session = new FakeSession();
  const runner = codexRunner({ isError: false, text: answer([at('src/cart.js', 12, 'x')], 'PEDIR MUDANÇAS') });
  const worktree = { folder: '/wt/o-r-3', sha: 'abcdef1234567890' };
  const outcome = await runEngines({ session, pr, text: undefined, worktree, engines: ['codex'], runner });
  assert.equal(session.sent.length, 0);
  assert.equal(runner.calls[0].folder, '/wt/o-r-3');
  assert.ok(runner.calls[0].prompt.includes('diff --git a/src/cart.js'));
  assert.equal(session.items[0].role, 'user');
  assert.ok(session.items[0].text.includes('abcdef123456'));
  const card = session.items[1];
  assert.equal(card.role, 'codex');
  assert.equal(card.state, 'done');
  assert.equal(card.commands, 2);
  assert.deepEqual(card.usage, { input: 10, cached: 0, output: 5, reasoning: 0 });
  assert.deepEqual(outcome, { ok: true, verdict: 'requestChanges', cost: undefined, ms: 1200, usage: card.usage, error: undefined });
});

test('só o Codex sem worktree lê o clone local; sem clone, a pasta neutra do chat', async () => {
  const runner = codexRunner({ isError: false, text: 'Veredito: APROVAR' });
  await runEngines({ session: new FakeSession(), pr, engines: ['codex'], runner });
  await runEngines({ session: new FakeSession(), pr: { ...pr, path: undefined }, engines: ['codex'], runner });
  assert.deepEqual(
    runner.calls.map((one) => one.folder),
    ['/clone', '/sem-clone'],
  );
});

test('Claude + Codex rodam em paralelo e o turno fecha com o consenso', async () => {
  const session = new FakeSession({ text: answer([at('src/cart.js', 12, 'Desconto aplicado duas vezes.')], 'APROVAR'), ms: 40 });
  const runner = codexRunner({ isError: false, text: answer([at('src/cart.js', 13, 'Desconto aplicado duas vezes no total.')], 'APROVAR') }, { ms: 40 });
  const run = runner.run;
  let claudeBusyWhenCodexStarted;
  runner.run = (options) => {
    claudeBusyWhenCodexStarted = session.busy;
    return run(options);
  };
  const outcome = await runEngines({ session, pr, text: '/code-review url', engines: ['claude', 'codex'], runner });
  assert.equal(claudeBusyWhenCodexStarted, true, 'o Codex começa com o Claude ainda trabalhando');
  assert.equal(session.sent[0].text, '/code-review url');
  assert.equal(session.sent[0].options.review, true);
  assert.deepEqual(
    session.items.map((one) => one.role),
    ['user', 'codex', 'assistant', 'result', 'consensus'],
  );
  const consensus = session.items[session.items.length - 1];
  assert.equal(consensus.verdict, 'approve');
  assert.equal(consensus.groups.both.length, 1);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.verdict, 'approve');
  assert.equal(outcome.cost, 0.12);
});

test('Claude + Codex com o Codex não instalado: o Claude vale, o veredito vira comentar e o card explica', async () => {
  const session = new FakeSession({ text: answer([], 'APROVAR') });
  const runner = codexRunner({ isError: true, notInstalled: true, text: 'O Codex CLI não foi encontrado. Para usar o Codex, instale…' });
  const outcome = await runEngines({ session, pr, text: 'revise', engines: ['claude', 'codex'], runner });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.verdict, 'comment');
  const codexCard = session.items.find((one) => one.role === 'codex');
  assert.equal(codexCard.isError, true);
  assert.equal(codexCard.notInstalled, true);
  assert.equal(session.items[session.items.length - 1].engines.codex.ok, false);
});

test('os dois falhando: falha com os dois motivos', async () => {
  const session = new FakeSession({ isError: true, text: 'limite de uso' });
  const runner = codexRunner({ isError: true, text: 'O Codex não está logado.' });
  const outcome = await runEngines({ session, pr, text: 'revise', engines: ['claude', 'codex'], runner });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.verdict, undefined);
  assert.ok(outcome.error.includes('limite de uso') && outcome.error.includes('não está logado'));
});

test('startChatReview grava o veredito combinado no log de revisões', async () => {
  const session = new FakeSession({ text: answer([], 'APROVAR') });
  const recorded = [];
  const reviews = { record: (url, entry) => recorded.push({ url, ...entry }) };
  const runner = codexRunner({ isError: false, text: answer([], 'PEDIR MUDANÇAS') });
  await startChatReview({ session, pr, text: 'revise', engines: ['claude', 'codex'], reviews, url: pr.url, oid: 'sha3', runner });
  assert.deepEqual(recorded, [{ url: pr.url, oid: 'sha3', verdict: 'requestChanges' }]);
});

test('startChatReview transforma exceção em item de erro no chat', async () => {
  const session = new FakeSession();
  const runner = { loadDiff: async () => '', run: async () => Promise.reject(new Error('quebrou')) };
  const outcome = await startChatReview({ session, pr, engines: ['codex'], runner, url: pr.url, oid: 'x' });
  assert.equal(outcome.ok, false);
  assert.equal(session.items[session.items.length - 1].role, 'error');
});

function batchWith(sessions, runner) {
  const posted = [];
  const recorded = [];
  const batch = new BatchReview({
    chats: { session: (url) => sessions.get(url) },
    post: (message) => posted.push(message),
    prepare: async (ref) => ({ ...ref, path: undefined }),
    prompt: () => '/code-review url',
    openPull: () => {},
    reviews: { record: (url, entry) => recorded.push({ url, ...entry }) },
    codex: runner,
  });
  return { batch, recorded, posted };
}

test('lote com Claude + Codex: o badge mostra o veredito combinado e os motores', async () => {
  const sessions = new Map([[pr.url, new FakeSession({ text: answer([], 'APROVAR') })]]);
  const runner = codexRunner({ isError: false, text: answer([], 'APROVAR') });
  const { batch, recorded } = batchWith(sessions, runner);
  batch.start([pr], undefined, ['claude', 'codex']);
  assert.equal(batch.items.get(pr.url).engines, 'Claude + Codex');
  await waitFor(() => batch.items.get(pr.url).status === Status.Done && !batch.active, { label: 'lote terminar' });
  const item = batch.items.get(pr.url);
  assert.equal(item.verdict, 'approve');
  assert.equal(item.cost, 0.12);
  assert.deepEqual(recorded, [{ url: pr.url, oid: 'sha3', verdict: 'approve' }]);
});

test('lote só com o Codex: não abre o Claude e marca falha quando o Codex falha', async () => {
  const session = new FakeSession();
  const sessions = new Map([[pr.url, session]]);
  const runner = codexRunner({ isError: true, text: 'O Codex não está logado.' });
  const { batch, recorded } = batchWith(sessions, runner);
  batch.start([pr], '/code-review ${url}', ['codex']);
  await waitFor(() => [Status.Done, Status.Failed].includes(batch.items.get(pr.url).status) && !batch.active, { label: 'lote terminar' });
  const item = batch.items.get(pr.url);
  assert.equal(item.status, Status.Failed);
  assert.equal(item.error, 'O Codex não está logado.');
  assert.equal(session.infoCalls, 0, 'não pergunta ao Claude quais skills existem');
  assert.equal(session.sent.length, 0);
  assert.deepEqual(recorded, []);
});

test('lote sem motor escolhido continua só com o Claude', async () => {
  const session = new FakeSession({ text: 'Veredito: COMENTAR' });
  const runner = codexRunner({ isError: false, text: 'nunca' });
  const { batch } = batchWith(new Map([[pr.url, session]]), runner);
  batch.start([pr]);
  await waitFor(() => batch.items.get(pr.url).status === Status.Done && !batch.active, { label: 'lote terminar' });
  assert.equal(runner.calls.length, 0);
  assert.equal(batch.items.get(pr.url).verdict, 'comment');
  assert.equal(batch.items.get(pr.url).engines, 'Claude');
});

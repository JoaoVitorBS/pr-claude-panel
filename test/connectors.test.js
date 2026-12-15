const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./fake-vscode');
const { stubRun, memoryState, waitFor } = require('./helpers');

const gh = stubRun();
const claude = require('../lib/claude');
const { ReviewLog } = require('../lib/reviews');
const { Status } = require('../lib/batch');
const { TaskStages } = require('../lib/tasks');
const messages = require('../lib/connectors/messages');
const { Webhooks } = require('../lib/connectors/webhooks');
const { BatchSummary } = require('../lib/connectors/batch-summary');
const { PullWatcher, WatchEvent, STORE_KEY } = require('../lib/connectors/watcher');
const { RoadmapMover } = require('../lib/connectors/roadmap');
const { Connectors } = require('../lib/connectors');

const SLACK = 'https://hooks.slack.com/services/T000/B000/segredo';
const TEAMS = 'https://example.webhook.office.com/webhookb2/segredo';
const PR_URL = 'https://github.com/acme/api/pull/7';

function secretStore(initial = {}) {
  const memory = new Map(Object.entries(initial));
  return {
    memory,
    get: async (key) => memory.get(key),
    store: async (key, value) => {
      memory.set(key, value);
    },
    delete: async (key) => {
      memory.delete(key);
    },
  };
}

function fakeContext(secrets = {}) {
  return { secrets: secretStore(secrets), globalState: memoryState(), subscriptions: [] };
}

/** Troca o fetch global por um dublê que guarda cada chamada; a resposta sai de `respond`. */
function stubFetch(t, respond = () => reply(200, 'ok')) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body) });
    return respond(String(url), calls.length);
  });
  return calls;
}

function reply(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

function emitter() {
  const listeners = new Set();
  return {
    onChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire(...args) {
      for (const listener of listeners) listener(...args);
    },
  };
}

function setup({ secrets = { 'prClaude.connectors.slack': SLACK } } = {}) {
  const context = fakeContext(secrets);
  const batch = emitter();
  const reviews = new ReviewLog(context);
  const connectors = new Connectors({ context, hub: { batch, reviews }, notifier: undefined });
  return { context, batch, reviews, connectors, ready: connectors.start() };
}

function node({ number = 7, state = 'OPEN', checks = 'SUCCESS', oid = 'sha1', reviews = [], base = 'develop', head = 'feat/AX-12-tela', title = 'feat: AX-12 tela nova', author = 'eu', repo = 'acme/api', mergedAt = null }) {
  return {
    url: `https://github.com/${repo}/pull/${number}`,
    number,
    title,
    state,
    mergedAt,
    baseRefName: base,
    headRefName: head,
    headRefOid: oid,
    repository: { name: repo.split('/')[1], nameWithOwner: repo },
    author: { login: author },
    latestReviews: { nodes: reviews },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: checks } } }] },
  };
}

function answerSearch(results) {
  gh.handle(async (command, args) => {
    assert.equal(command, 'gh');
    const data = {};
    for (const arg of args) {
      const match = /^(mine|f\d+)=/.exec(arg);
      if (match) data[match[1]] = { nodes: results[match[1]] ?? [] };
    }
    return JSON.stringify({ data });
  });
}

test.beforeEach(() => {
  fake.reset();
  gh.calls.length = 0;
});

test('mensagem de revisão traz veredito, custo em US$ e o link da PR', () => {
  const message = messages.reviewDone({ url: PR_URL, verdict: 'requestChanges', cost: 0.4237, title: 'feat: tela' });
  assert.equal(message.headline, 'Claude terminou a revisão de api #7');
  assert.deepEqual(message.lines, ['feat: tela', 'Veredito: Pedir mudanças · US$ 0,42']);
  assert.equal(message.url, PR_URL);
  assert.deepEqual(messages.reviewDone({ url: PR_URL }).lines, ['Veredito: sem veredito']);
});

test('Slack recebe mrkdwn escapado, com link, sem prévia', () => {
  const payload = messages.slackPayload({ headline: 'A <b> & c', lines: ['x > y', { label: 'api #1', url: 'https://g/1', text: 'Aprovar' }], url: PR_URL, action: 'Abrir a PR' });
  assert.equal(payload.text, '*A &lt;b&gt; &amp; c*\nx &gt; y\n• <https://g/1|api #1> — Aprovar\n<https://github.com/acme/api/pull/7|Abrir a PR>');
  assert.equal(payload.unfurl_links, false);
});

test('Teams recebe um cartão adaptável com o botão da PR', () => {
  const payload = messages.teamsPayload({ headline: 'Título', lines: ['linha', { label: 'api #1', url: 'https://g/1', text: 'falhou' }], url: PR_URL, action: 'Abrir a PR' });
  assert.equal(payload.type, 'message');
  const card = payload.attachments[0];
  assert.equal(card.contentType, 'application/vnd.microsoft.card.adaptive');
  assert.equal(card.content.type, 'AdaptiveCard');
  assert.deepEqual(card.content.body.map((one) => one.text), ['Título', 'linha', '[api #1](https://g/1) — falhou']);
  assert.deepEqual(card.content.actions, [{ type: 'Action.OpenUrl', title: 'Abrir a PR', url: PR_URL }]);
  assert.deepEqual(messages.teamsPayload({ headline: 'só' }).attachments[0].content.actions, []);
});

test('resumo do lote conta vereditos, falhas e custo', () => {
  const message = messages.batchDone({
    items: [
      { url: 'https://github.com/a/r/pull/1', repo: 'r', number: 1, verdict: 'approve', cost: 0.5 },
      { url: 'https://github.com/a/r/pull/2', repo: 'r', number: 2, verdict: 'approve', cost: 0.25 },
      { url: 'https://github.com/a/r/pull/3', repo: 'r', number: 3, failed: true },
    ],
  });
  assert.equal(message.headline, 'Revisão em lote terminou: 3 PRs');
  assert.equal(message.lines[0], '2 aprovar · 1 com falha · US$ 0,75');
  assert.deepEqual(message.lines[3], { label: 'r #3', url: 'https://github.com/a/r/pull/3', text: 'falhou' });
});

test('conectar guarda a URL só no cofre de segredos, recusa http e desconectar apaga', async () => {
  const secrets = secretStore();
  const webhooks = new Webhooks(secrets);
  await assert.rejects(webhooks.connect({ kind: 'slack', url: 'http://hooks.slack.com/x' }), /https:\/\//);
  await assert.rejects(webhooks.connect({ kind: 'slack', url: 'não é url' }), /URL completa/);
  await webhooks.connect({ kind: 'slack', url: `  ${SLACK}  ` });
  assert.equal(secrets.memory.get('prClaude.connectors.slack'), SLACK);
  assert.deepEqual([...webhooks.connected], ['slack']);
  assert.deepEqual(fake.state.settings, {});
  await webhooks.disconnect('slack');
  assert.equal(secrets.memory.has('prClaude.connectors.slack'), false);
  assert.equal(webhooks.connected.size, 0);
});

test('envio vai a cada canal no formato dele, e a falha não vaza a URL', async (t) => {
  const calls = stubFetch(t, (url) => {
    if (url === TEAMS) throw new Error(`fetch failed: connect ECONNREFUSED ${TEAMS}`);
    return reply(200, 'ok');
  });
  const webhooks = new Webhooks(secretStore({ 'prClaude.connectors.slack': SLACK, 'prClaude.connectors.teams': TEAMS }));
  await webhooks.load();
  const results = await webhooks.send(messages.testMessage());
  assert.deepEqual(calls.map((one) => one.url).sort(), [SLACK, TEAMS].sort());
  assert.match(calls.find((one) => one.url === SLACK).body.text, /Aviso de teste/);
  assert.equal(calls.find((one) => one.url === TEAMS).body.type, 'message');
  const failure = results.find((one) => one.kind === 'teams');
  assert.match(failure.error, /ECONNREFUSED <webhook>/);
  assert.ok(!failure.error.includes('segredo'));
  assert.equal(results.find((one) => one.kind === 'slack').error, undefined);
});

test('resposta de erro do webhook vira mensagem com o status', async (t) => {
  stubFetch(t, () => reply(404, 'no_service'));
  const webhooks = new Webhooks(secretStore({ 'prClaude.connectors.slack': SLACK }));
  await webhooks.load();
  const [result] = await webhooks.send(messages.testMessage());
  assert.equal(result.error, 'HTTP 404 no_service');
});

test('comando Conectar o Slack pede a URL como senha e oferece o aviso de teste', async (t) => {
  const calls = stubFetch(t);
  const { context, ready } = setup({ secrets: {} });
  await ready;
  let asked;
  t.mock.method(fake.vscode.window, 'showInputBox', async (options) => {
    asked = options;
    return SLACK;
  });
  fake.state.answers.push('Enviar aviso de teste');
  await fake.vscode.commands.executeCommand('prClaude.connectSlack');
  assert.equal(asked.password, true);
  assert.equal(asked.validateInput('http://x'), 'O endereço do webhook precisa começar com https://.');
  assert.equal(context.secrets.memory.get('prClaude.connectors.slack'), SLACK);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SLACK);
  assert.ok(fake.state.messages.info.some((one) => one.text === 'Aviso de teste enviado: Slack.'));
  assert.ok(!JSON.stringify(fake.state.settings).includes('hooks.slack.com'));
});

test('aviso de teste sem canal conectado só orienta', async (t) => {
  const calls = stubFetch(t);
  const { ready } = setup({ secrets: {} });
  await ready;
  await fake.vscode.commands.executeCommand('prClaude.testConnectors');
  assert.equal(calls.length, 0);
  assert.match(fake.state.messages.info[0].text, /Conecte o Slack ou o Teams/);
});

test('desconectar pergunta qual canal e apaga do cofre', async () => {
  const { context, connectors, ready } = setup({ secrets: { 'prClaude.connectors.slack': SLACK, 'prClaude.connectors.teams': TEAMS } });
  await ready;
  fake.state.answers.push({ label: 'Teams', kind: 'teams' });
  await fake.vscode.commands.executeCommand('prClaude.disconnectConnector');
  assert.equal(context.secrets.memory.has('prClaude.connectors.teams'), false);
  assert.ok(context.secrets.memory.has('prClaude.connectors.slack'));
  assert.deepEqual([...connectors.webhooks.connected], ['slack']);
});

test('revisão registrada vira aviso com veredito e custo; evento desligado não envia', async (t) => {
  const calls = stubFetch(t);
  const { reviews, ready } = setup();
  await ready;
  reviews.record(PR_URL, { oid: 'abc', verdict: 'approve', cost: 1.5, title: 'feat: tela' });
  await waitFor(() => calls.length === 1, { label: 'aviso da revisão' });
  assert.equal(calls[0].body.text, '*Claude terminou a revisão de api #7*\nfeat: tela\nVeredito: Aprovar · US$ 1,50\n<https://github.com/acme/api/pull/7|Abrir a PR>');
  fake.configure({ 'connectors.events': ['ciFailed'] });
  reviews.record(PR_URL, { oid: 'def', verdict: 'comment' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
});

test('track do chat passa o custo da resposta para o aviso', async () => {
  const reviews = new ReviewLog({ globalState: memoryState() });
  const heard = [];
  reviews.onChange((all, detail) => heard.push(detail));
  reviews.track({ lastResult: { text: 'Veredito: APROVAR', cost: 0.3 }, idle: () => Promise.resolve() }, { url: PR_URL, oid: 'x' });
  await waitFor(() => heard.length === 1);
  assert.deepEqual(heard[0], { url: PR_URL, oid: 'x', verdict: 'approve', cost: 0.3, title: undefined });
});

test('lote de duas PRs manda um resumo só, sem o aviso de cada PR', async (t) => {
  const calls = stubFetch(t);
  const { batch, reviews, ready } = setup();
  await ready;
  const a = 'https://github.com/acme/api/pull/1';
  const b = 'https://github.com/acme/api/pull/2';
  const items = new Map([
    [a, { status: Status.Running, repo: 'api', number: 1, title: 'A' }],
    [b, { status: Status.Queued, repo: 'api', number: 2, title: 'B' }],
  ]);
  batch.fire(items);
  reviews.record(a, { oid: '1', verdict: 'approve', cost: 0.1 });
  Object.assign(items.get(a), { status: Status.Done, verdict: 'approve', cost: 0.1 });
  Object.assign(items.get(b), { status: Status.Running });
  batch.fire(items);
  reviews.record(b, { oid: '2', verdict: 'requestChanges', cost: 0.2 });
  Object.assign(items.get(b), { status: Status.Done, verdict: 'requestChanges', cost: 0.2 });
  batch.fire(items);
  batch.fire(items);
  await waitFor(() => calls.length === 1, { label: 'resumo do lote' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /^\*Revisão em lote terminou: 2 PRs\*\n1 aprovar · 1 pedir mudanças · US\$ 0,30\n/);
});

test('lote de uma PR só manda o aviso da revisão', async (t) => {
  const calls = stubFetch(t);
  const { batch, reviews, ready } = setup();
  await ready;
  const items = new Map([[PR_URL, { status: Status.Running, repo: 'api', number: 7 }]]);
  batch.fire(items);
  reviews.record(PR_URL, { oid: '1', verdict: 'approve' });
  items.get(PR_URL).status = Status.Done;
  batch.fire(items);
  await waitFor(() => calls.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(calls[0].body.text, /Claude terminou a revisão de api #7/);
  assert.equal(calls.length, 1);
});

test('BatchSummary ignora o que não terminou e recomeça a cada rodada', () => {
  const summary = new BatchSummary();
  assert.equal(summary.observe(new Map([['u', { status: Status.Canceled }]])), undefined);
  summary.observe(new Map([['u', { status: Status.Queued }]]));
  assert.equal(summary.observe(new Map([['u', { status: Status.Canceled }]])), undefined);
  assert.equal(summary.covers('u'), false);
});

test('watcher: a primeira rodada só tira a foto; depois avisa aprovação, CI e merge uma vez', async () => {
  const state = memoryState();
  const watcher = new PullWatcher({ state, needed: () => true });
  const heard = [];
  watcher.onEvent((event) => heard.push(event));
  answerSearch({ mine: [node({ number: 7 }), node({ number: 8 }), node({ number: 9 })] });
  assert.deepEqual(await watcher.check({ force: true }), []);
  assert.ok(state.memory[STORE_KEY].prs['https://github.com/acme/api/pull/7']);
  const query = gh.calls[0].args.find((arg) => arg.startsWith('mine='));
  assert.match(query, /^mine=is:pr author:@me updated:>=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z sort:updated-desc$/);

  const later = new Date(Date.now() + 1000).toISOString();
  answerSearch({
    mine: [
      node({ number: 7, reviews: [{ state: 'APPROVED', submittedAt: later, author: { login: 'ana' } }, { state: 'COMMENTED', submittedAt: later, author: { login: 'bia' } }] }),
      node({ number: 8, checks: 'FAILURE' }),
      node({ number: 9, state: 'MERGED', mergedAt: later }),
    ],
  });
  const events = await watcher.check({ force: true });
  assert.deepEqual(
    events.map((event) => [event.type, event.pr.number, event.kind, event.by]),
    [
      [WatchEvent.ReviewReceived, 7, 'approved', 'ana'],
      [WatchEvent.CiFailed, 8, undefined, undefined],
      [WatchEvent.Merged, 9, undefined, undefined],
    ],
  );
  assert.equal(heard.length, 3);
  assert.deepEqual(await watcher.check({ force: true }), [], 'a mesma foto não repete aviso');
});

test('watcher: CI que falha de novo num commit novo avisa de novo; pedido de mudança também conta', async () => {
  const state = memoryState();
  const watcher = new PullWatcher({ state, needed: () => true });
  answerSearch({ mine: [node({ checks: 'FAILURE', oid: 'a' })] });
  await watcher.check({ force: true });
  answerSearch({ mine: [node({ checks: 'ERROR', oid: 'b', reviews: [{ state: 'CHANGES_REQUESTED', submittedAt: new Date().toISOString(), author: { login: 'ana' } }] })] });
  const events = await watcher.check({ force: true });
  assert.deepEqual(events.map((event) => [event.type, event.kind]), [
    [WatchEvent.ReviewReceived, 'changesRequested'],
    [WatchEvent.CiFailed, undefined],
  ]);
});

test('watcher: não consulta sem necessidade nem duas vezes em menos de um minuto', async () => {
  let needed = false;
  const watcher = new PullWatcher({ state: memoryState(), needed: () => needed });
  answerSearch({ mine: [] });
  await watcher.check();
  assert.equal(gh.calls.length, 0);
  needed = true;
  await watcher.check();
  await watcher.check();
  assert.equal(gh.calls.length, 1);
});

test('watcher: segue a branch até o merge na base alvo, mesmo com outro autor', async () => {
  const state = memoryState();
  const watcher = new PullWatcher({ state, needed: () => true });
  answerSearch({ mine: [] });
  await watcher.check({ force: true });
  await watcher.follow({ nameWithOwner: 'acme/api', head: 'feat/AX-12-tela', until: ['homolog'] });
  answerSearch({ mine: [], f0: [node({ number: 50, state: 'MERGED', base: 'homolog', author: 'automacao[bot]', mergedAt: new Date(Date.now() + 1000).toISOString() })] });
  const events = await watcher.check({ force: true });
  assert.match(gh.calls.at(-1).args.find((arg) => arg.startsWith('f0=')), /^f0=is:pr repo:acme\/api head:feat\/AX-12-tela updated:>=\S+Z$/);
  assert.deepEqual(events.map((event) => [event.type, event.pr.number, event.pr.base]), [[WatchEvent.Merged, 50, 'homolog']]);
  assert.deepEqual(state.memory[STORE_KEY].follows, [], 'chegou na base alvo: para de seguir');
});

test('watcher: erro do gh não derruba nada', async () => {
  const watcher = new PullWatcher({ state: memoryState(), needed: () => true });
  gh.handle(async () => {
    throw new Error('gh: não autenticado');
  });
  assert.deepEqual(await watcher.check({ force: true }), []);
  assert.equal(watcher.error, 'gh: não autenticado');
});

const LINKS = { AX: 'https://tracker.example.com/${code}' };

function roadmapSpec(update) {
  return {
    url: 'https://api.example.com/rpc',
    body: { action: 'read', token: '${token}', codigo: '${code}' },
    login: { body: { action: 'login', user: '${env:TRACKER_USER}', pass: '${env:TRACKER_PASS}' }, token: 'token' },
    stage: 'item.stage',
    stageLabels: { review: 'Em validação' },
    update: { body: { action: 'move', token: '${token}', codigo: '${code}', etapa: '${stage}' }, stage: 'review', ...update },
  };
}

function mover(t, { update, respond } = {}) {
  process.env.TRACKER_USER = 'eu';
  process.env.TRACKER_PASS = 'senha-de-teste';
  t.after(() => {
    delete process.env.TRACKER_USER;
    delete process.env.TRACKER_PASS;
  });
  const followed = [];
  const stages = new TaskStages(() => ({}));
  const calls = stubFetch(t, respond ?? ((url, n) => reply(200, n === 1 ? { token: 'tok' } : { ok: true })));
  const roadmap = new RoadmapMover({ settings: () => ({ links: LINKS, api: { AX: roadmapSpec(update) } }), stages, follow: async (target) => followed.push(target) });
  return { roadmap, calls, followed, stages };
}

const merged = { url: PR_URL, number: 7, repo: 'api', nameWithOwner: 'acme/api', title: 'feat: AX-12 tela', head: 'feat/AX-12-tela', base: 'homolog' };

test('roadmap: merge pergunta antes e não escreve sem o sim', async (t) => {
  const { roadmap, calls } = mover(t);
  fake.state.answers.push('Agora não');
  await roadmap.onMerged(merged);
  assert.equal(fake.state.messages.info[0].text, 'A PR api #7 foi mergeada em homolog. Mover AX-12 para Em validação no roadmap?');
  assert.deepEqual(fake.state.messages.info[0].items, ['Mover', 'Agora não']);
  assert.equal(calls.length, 0);
  await roadmap.onMerged(merged);
  assert.equal(calls.length, 0, 'pergunta ignorada também não escreve');
});

test('roadmap: com o sim faz login e chama o update com código, token e etapa', async (t) => {
  const { roadmap, calls, stages } = mover(t);
  stages.cache.set('AX-12', { at: Date.now(), value: { stage: 'Em andamento' } });
  fake.state.answers.push('Mover');
  await roadmap.onMerged(merged);
  assert.deepEqual(calls.map((one) => one.body), [
    { action: 'login', user: 'eu', pass: 'senha-de-teste' },
    { action: 'move', token: 'tok', codigo: 'AX-12', etapa: 'review' },
  ]);
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].url, 'https://api.example.com/rpc');
  assert.equal(stages.peek('AX-12'), undefined, 'esquece a etapa guardada para reler');
  assert.equal(fake.state.messages.info.at(-1).text, 'AX-12 movida para Em validação no roadmap.');
});

test('roadmap: recusa da API aparece com o detalhe', async (t) => {
  const { roadmap } = mover(t, { respond: (url, n) => (n === 1 ? reply(200, { token: 'tok' }) : reply(400, { error: 'horas_realizadas', detail: 'Informe as horas.' })) });
  fake.state.answers.push('Mover');
  await roadmap.onMerged(merged);
  assert.equal(fake.state.messages.error[0].text, 'Não consegui mover AX-12 no roadmap: HTTP 400 horas_realizadas — Informe as horas.');
});

test('roadmap: ok:false com 200 também é recusa', async (t) => {
  const { roadmap } = mover(t, { respond: (url, n) => (n === 1 ? reply(200, { token: 'tok' }) : reply(200, { ok: false, error: 'nao_sua' })) });
  fake.state.answers.push('Mover');
  await roadmap.onMerged(merged);
  assert.match(fake.state.messages.error[0].text, /nao_sua/);
});

test('roadmap: merge fora das branches alvo segue a branch e não pergunta', async (t) => {
  const { roadmap, calls, followed } = mover(t, { update: { branches: ['homolog'] } });
  await roadmap.onMerged({ ...merged, base: 'develop' });
  assert.deepEqual(followed, [{ nameWithOwner: 'acme/api', head: 'feat/AX-12-tela', until: ['homolog'] }]);
  assert.equal(fake.state.messages.info.length, 0);
  assert.equal(calls.length, 0);
  fake.state.answers.push('Agora não');
  await roadmap.onMerged(merged);
  assert.equal(fake.state.messages.info.length, 1);
});

test('roadmap: card já na etapa de destino não pergunta; sem update não faz nada', async (t) => {
  const { roadmap, stages } = mover(t);
  stages.cache.set('AX-12', { at: Date.now(), value: { stage: 'Em validação' } });
  await roadmap.onMerged(merged);
  assert.equal(fake.state.messages.info.length, 0);
  const plain = new RoadmapMover({ settings: () => ({ links: LINKS, api: { AX: { url: 'https://a', stage: 's' } } }), stages });
  await plain.onMerged(merged);
  assert.equal(fake.state.messages.info.length, 0);
});

test('conectores: CI falhou na sua PR chega ao Slack pela consulta de notificações', async (t) => {
  const calls = stubFetch(t);
  const context = fakeContext({ 'prClaude.connectors.slack': SLACK });
  let poll;
  const notifier = {
    subscribe(listener) {
      poll = listener;
      return { dispose() {} };
    },
  };
  const connectors = new Connectors({ context, hub: { batch: emitter(), reviews: new ReviewLog(context) }, notifier });
  await connectors.start();
  answerSearch({ mine: [node({ checks: 'SUCCESS' })] });
  await connectors.watcher.check({ force: true });
  answerSearch({ mine: [node({ checks: 'FAILURE', oid: 'sha2' })] });
  connectors.watcher.last = 0;
  poll({ items: [] });
  await waitFor(() => calls.length === 1, { label: 'aviso de CI' });
  assert.match(calls[0].body.text, /^\*CI falhou na sua PR api #7\*\nfeat: AX-12 tela nova\n/);
});

test('conectores: sem canal e sem update no roadmap o watcher nem consulta', async () => {
  const context = fakeContext({});
  const connectors = new Connectors({ context, hub: { batch: emitter(), reviews: new ReviewLog(context) }, notifier: undefined });
  await connectors.start();
  assert.equal(connectors.watchNeeded(), false);
  fake.configure({ taskApi: { AX: { url: 'https://a', stage: 's', update: { stage: 'x' } } } });
  assert.equal(connectors.watchNeeded(), true);
});

test('Diagnosticar CI acrescenta a dica de observabilidade só quando preenchida', () => {
  const pr = { url: PR_URL, number: 7, title: 't', repo: 'api', owner: 'acme' };
  assert.ok(!claude.promptFor('ci', pr).includes('Loki'));
  fake.configure({ observabilityHint: '  Consulte o Loki pelo MCP no intervalo do run de ${repo}#${number}.  ' });
  assert.ok(claude.promptFor('ci', pr).endsWith('\n\nConsulte o Loki pelo MCP no intervalo do run de api#7.'));
  assert.ok(!claude.promptFor('summary', pr).includes('Loki'));
});

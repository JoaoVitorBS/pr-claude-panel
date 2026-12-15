const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const fake = require('./fake-vscode');
const { tempDir } = require('./helpers');
const { taskCodes, taskLinks, withTasks, TaskStages } = require('../lib/tasks');

const links = { AX: 'https://roadmap.example.com/demanda/${code}?p=${prefix}&n=${number}', 'CR.X': 'https://cr.example.com/${code}' };

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** Troca o fetch global por um dublê que responde por URL e guarda cada chamada. */
function stubFetch(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options, body: options.body === undefined ? undefined : JSON.parse(options.body) });
    return respond(url, options, calls.length);
  });
  return calls;
}

test.beforeEach(() => fake.reset());

test('taskCodes acha o código no título e na branch, sem repetir', () => {
  const pr = { title: 'hotfix: AX-2277 informar link da rede', head: 'hotfix/AX-2277-informar-link-rede' };
  assert.deepEqual(taskCodes({ pr, links }), [{ code: 'AX-2277', prefix: 'AX', number: '2277' }]);
});

test('taskCodes normaliza o prefixo, acha vários e ignora prefixo dentro de outra palavra', () => {
  const pr = { title: 'feat: ax-12 e AX-13 (MAX-14, TAX-15)', head: 'feat/AX-12a_AX-130' };
  assert.deepEqual(
    taskCodes({ pr, links }).map((one) => one.code),
    ['AX-12', 'AX-13', 'AX-130'],
  );
});

test('taskCodes escapa o prefixo com caractere de regex e ignora link que não é texto', () => {
  assert.deepEqual(
    taskCodes({ pr: { title: 'CR.X-9 e CRAX-9', head: '' }, links }).map((one) => one.code),
    ['CR.X-9'],
  );
  assert.deepEqual(taskCodes({ pr: { title: 'AX-1' }, links: { AX: 42 } }), []);
  assert.deepEqual(taskCodes({ pr: { title: 'AX-1' }, links: {} }), []);
  assert.deepEqual(taskCodes({ pr: { title: 'AX-1' }, links: undefined }), []);
});

test('taskLinks monta a URL com as variáveis codificadas', () => {
  const [link] = taskLinks({ pr: { title: 'AX-7', head: '' }, links });
  assert.equal(link.url, 'https://roadmap.example.com/demanda/AX-7?p=AX&n=7');
  const [odd] = taskLinks({ pr: { title: 'X Y-1' }, links: { 'X Y': 'https://t/${code}' } });
  assert.equal(odd.url, 'https://t/X%20Y-1');
});

test('withTasks lê os links da configuração', () => {
  fake.configure({ taskLinks: { AX: 'https://r/${code}' } });
  assert.deepEqual(withTasks({ title: 'AX-5 x', head: 'h' }).tasks, [{ code: 'AX-5', prefix: 'AX', number: '5', url: 'https://r/AX-5' }]);
  fake.configure({ taskLinks: {} });
  assert.deepEqual(withTasks({ title: 'AX-5 x', head: 'h' }).tasks, []);
});

test('lookup lê a etapa pelo caminho, troca pelo rótulo e guarda o título', async (t) => {
  const calls = stubFetch(t, async () => json(200, { issue: { status: { name: 'IN_PROGRESS' }, title: 'Informar link' } }));
  const stages = new TaskStages(() => ({ api: { AX: { url: 'https://api.example.com/issues/${code}', stage: 'issue.status.name', title: 'issue.title', stageLabels: { IN_PROGRESS: 'Em andamento' } } } }));
  const result = await stages.lookup([{ code: 'AX-1', prefix: 'AX', number: '1' }]);
  assert.deepEqual(result, { changed: true, stages: { 'AX-1': { stage: 'Em andamento', title: 'Informar link' } } });
  assert.equal(calls[0].url, 'https://api.example.com/issues/AX-1');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.Accept, 'application/json');
  assert.equal(stages.peek('AX-1').stage, 'Em andamento');
});

test('lookup usa o cache dentro de 5 minutos e consulta de novo depois', async (t) => {
  const calls = stubFetch(t, async () => json(200, { stage: 'Dev' }));
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const stages = new TaskStages(() => ({ api: { AX: { url: 'https://a/${code}', stage: 'stage' } } }));
  const tasks = [{ code: 'AX-1', prefix: 'AX', number: '1' }];
  await stages.lookup(tasks);
  const cached = await stages.lookup(tasks);
  assert.equal(cached.changed, false);
  assert.deepEqual(cached.stages, { 'AX-1': { stage: 'Dev', title: undefined } });
  assert.equal(calls.length, 1);
  now += 5 * 60 * 1000 + 1;
  assert.equal((await stages.lookup(tasks)).changed, true);
  assert.equal(calls.length, 2);
  stages.clear();
  assert.equal(stages.peek('AX-1'), undefined);
});

test('lookup ao mesmo tempo para o mesmo card faz uma consulta só', async (t) => {
  const calls = stubFetch(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return json(200, { stage: 'QA' });
  });
  const stages = new TaskStages(() => ({ api: { AX: { url: 'https://a/${code}', stage: 'stage' } } }));
  const tasks = [{ code: 'AX-1', prefix: 'AX', number: '1' }, { code: 'AX-1', prefix: 'AX', number: '1' }];
  const [a, b] = await Promise.all([stages.lookup(tasks), stages.lookup(tasks)]);
  assert.equal(calls.length, 1);
  assert.equal(a.stages['AX-1'].stage, 'QA');
  assert.equal(b.stages['AX-1'].stage, 'QA');
});

test('lookup ignora prefixo sem API configurada e devolve erro do HTTP como valor', async (t) => {
  const calls = stubFetch(t, async () => json(500, { error: 'boom' }));
  const stages = new TaskStages(() => ({ api: { AX: { url: 'https://a/${code}', stage: 'stage' } } }));
  const result = await stages.lookup([
    { code: 'AX-1', prefix: 'AX', number: '1' },
    { code: 'ZZ-1', prefix: 'ZZ', number: '1' },
  ]);
  assert.deepEqual(result.stages, { 'AX-1': { error: 'HTTP 500 boom' } });
  assert.equal(calls.length, 1);
});

test('etapa vazia na resposta não vira etapa', async (t) => {
  stubFetch(t, async () => json(200, { stage: '', title: 'T' }));
  const stages = new TaskStages(() => ({ api: { AX: { url: 'https://a/${code}', stage: 'stage', title: 'title' } } }));
  const result = await stages.lookup([{ code: 'AX-1', prefix: 'AX', number: '1' }]);
  assert.deepEqual(result.stages['AX-1'], { title: 'T' });
});

test('com login, pega o token uma vez, manda no corpo e renova num 401', async (t) => {
  let tokens = 0;
  let expired = false;
  const calls = stubFetch(t, async (url, options) => {
    if (url.endsWith('/login')) return json(200, { data: { token: `tok-${++tokens}` } });
    const body = JSON.parse(options.body);
    if (expired && body.token === 'tok-1') return json(401, { error: 'expirado' });
    return json(200, { card: { stage: `etapa de ${body.code}` } });
  });
  const spec = {
    url: 'https://api.example.com/cards',
    body: { code: '${code}', token: '${token}' },
    stage: 'card.stage',
    login: { url: 'https://api.example.com/login', body: { user: 'u' }, token: 'data.token' },
  };
  const stages = new TaskStages(() => ({ api: { AX: spec } }));
  await stages.lookup([
    { code: 'AX-1', prefix: 'AX', number: '1' },
    { code: 'AX-2', prefix: 'AX', number: '2' },
  ]);
  assert.equal(tokens, 1, 'um login para os dois cards');
  assert.equal(calls.find((call) => call.url.endsWith('/cards')).method, 'POST');

  expired = true;
  stages.cache.clear();
  const result = await stages.lookup([{ code: 'AX-3', prefix: 'AX', number: '3' }]);
  assert.equal(tokens, 2, 'renovou o token depois do 401');
  assert.equal(result.stages['AX-3'].stage, 'etapa de AX-3');
});

test('variável ${env:NOME} vem do ambiente ou do envFile, e a ausente vira erro', async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, '# comentário\r\nexport TASK_TOKEN="segredo do arquivo"\r\nOUTRA=1\r\n');
  const calls = stubFetch(t, async () => json(200, { stage: 'ok' }));
  const spec = { url: 'https://a/${code}', headers: { Authorization: 'Bearer ${env:TASK_TOKEN}' }, stage: 'stage', envFile };
  const stages = new TaskStages(() => ({ api: { AX: spec, BX: { ...spec, headers: { Authorization: '${env:NAO_EXISTE_PR_CLAUDE}' } } } }));

  await stages.lookup([{ code: 'AX-1', prefix: 'AX', number: '1' }]);
  assert.equal(calls[0].headers.Authorization, 'Bearer segredo do arquivo');

  process.env.TASK_TOKEN = 'do ambiente';
  t.after(() => delete process.env.TASK_TOKEN);
  stages.clear();
  await stages.lookup([{ code: 'AX-1', prefix: 'AX', number: '1' }]);
  assert.equal(calls[1].headers.Authorization, 'Bearer do ambiente');

  const missing = await stages.lookup([{ code: 'BX-1', prefix: 'BX', number: '1' }]);
  assert.match(missing.stages['BX-1'].error, /variável NAO_EXISTE_PR_CLAUDE ausente/);
});

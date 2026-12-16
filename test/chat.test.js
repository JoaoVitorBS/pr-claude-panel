const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { EventEmitter, PassThrough } = require('stream');

const fake = require('./fake-vscode');
const { memoryState, tempDir, waitFor } = require('./helpers');

/** Processo do Claude falso: guarda os args e o que a sessão escreve no stdin, e devolve linhas stream-json. */
class FakeClaude extends EventEmitter {
  constructor(args, options) {
    super();
    this.args = args;
    this.options = options;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.written = [];
    this.killed = false;
    this.stdin = { write: (line) => this.written.push(JSON.parse(line)), end() {} };
  }

  say(...messages) {
    this.stdout.write(messages.map((one) => `${JSON.stringify(one)}\n`).join(''));
  }

  async exit(code, stderr = '') {
    if (stderr) this.stderr.write(stderr);
    await new Promise((resolve) => setImmediate(resolve));
    this.emit('exit', code);
  }

  kill() {
    this.killed = true;
  }
}

/** O control() arma um prazo de 30 s que não é desarmado na resposta; sem unref o processo de teste esperaria por ele. */
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  if (ms >= 30000) timer.unref?.();
  return timer;
};

const spawned = [];
cp.spawn = (command, args, options) => {
  const child = new FakeClaude(args, options);
  spawned.push(child);
  return child;
};

const { ChatManager, turnCost, sameDriveCase } = require('../lib/chat');

const URL = 'https://github.com/o/r/pull/1';
const storage = tempDir('pr-claude-chat-');
const pr = { url: URL, number: 1, title: 'teste', nameWithOwner: 'o/r', repo: 'r', owner: 'o', author: 'ana', head: 'feat/x', base: 'main', path: storage };

function setup(saved = {}) {
  const globalState = memoryState(saved);
  const posted = [];
  const manager = new ChatManager({ globalState, globalStorageUri: { fsPath: storage } }, (message) => posted.push(message));
  return { manager, posted, globalState, session: manager.session(URL, pr) };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const result = (overrides = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 1200, session_id: 'sess-1', ...overrides });

test.beforeEach(() => {
  fake.reset();
  spawned.length = 0;
});

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('turnCost é a diferença do total acumulado no processo', () => {
  assert.equal(turnCost(0.1, 0), 0.1);
  assert.ok(Math.abs(turnCost(0.25, 0.1) - 0.15) < 1e-12);
  assert.equal(turnCost(0.3, undefined), 0.3);
  assert.equal(turnCost(0.05, 0.1), 0, 'nunca negativo');
  assert.equal(turnCost(undefined, 0.1), undefined);
});

test('sameDriveCase põe a letra do drive em minúscula e não mexe no resto', () => {
  assert.equal(sameDriveCase('C:\\Users\\Ana\\Repo'), 'c:\\Users\\Ana\\Repo');
  assert.equal(sameDriveCase('d:/x'), 'd:/x');
  assert.equal(sameDriveCase('/home/ana/Repo'), '/home/ana/Repo');
});

test('a pasta da conversa sai com a letra do drive em minúscula', async () => {
  const globalState = memoryState();
  const manager = new ChatManager({ globalState, globalStorageUri: { fsPath: storage } }, () => {});
  await manager.session('u-drive',{ ...pr, url: 'u-drive', path: 'C:\\Repos\\api' }).send('oi');
  assert.equal(spawned[0].options.cwd, 'c:\\Repos\\api');
});

test('uma conversa: args do CLI, mensagem no stdin e leitura do stream-json', async () => {
  const { session, posted, globalState } = setup();
  await session.send('Explique a PR');
  const [child] = spawned;
  assert.deepEqual(child.args.slice(0, 9), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio']);
  assert.ok(child.args.includes('--permission-mode'), 'modo auto do padrão');
  assert.ok(!child.args.includes('--disallowedTools'));
  assert.ok(!child.args.includes('--resume'));
  assert.ok(child.args[child.args.indexOf('--append-system-prompt') + 1].includes(URL));
  assert.deepEqual(child.written, [{ type: 'user', message: { role: 'user', content: 'Explique a PR' } }]);
  assert.equal(session.busy, true);

  const lines = [
    { type: 'system', subtype: 'init', session_id: 'sess-1' },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Olá' } } },
    { type: 'stream_event', parent_tool_use_id: 'sub', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'de subagente' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Olá, vou ler.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gh pr view 1' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'título: teste' }], is_error: false }] } },
    result({ result: 'Pronto.\n\nVeredito: APROVAR', total_cost_usd: 0.1 }),
  ];
  const text = lines.map((one) => JSON.stringify(one)).join('\n');
  child.stdout.write(text.slice(0, 50));
  child.stdout.write('{isto não é json}\n');
  child.stdout.write(`${text.slice(50)}\n`);
  await flush();

  assert.equal(session.sessionId, 'sess-1');
  assert.equal(globalState.memory['prClaude.chats'][URL].sessionId, 'sess-1', 'a sessão fica salva para retomar');
  assert.deepEqual(
    session.items.map((item) => item.role),
    ['user', 'assistant', 'tool', 'result'],
  );
  assert.equal(session.items[2].result, 'título: teste');
  assert.equal(session.items[2].isError, false);
  assert.ok(posted.some((message) => message.type === 'chatLive' && message.text === 'Olá'));
  assert.ok(!posted.some((message) => message.type === 'chatLive' && message.text.includes('subagente')));
  assert.equal(session.busy, false);
  assert.deepEqual(session.lastResult, { isError: false, text: 'Pronto.\n\nVeredito: APROVAR', cost: 0.1, ms: 1200 });
});

test('o custo de cada resposta é a diferença do total do processo, e zera num processo novo', async () => {
  const { session } = setup();
  await session.send('primeira');
  spawned[0].say(result({ total_cost_usd: 0.1 }));
  await flush();
  await session.send('segunda');
  spawned[0].say(result({ total_cost_usd: 0.25 }));
  await flush();
  assert.ok(Math.abs(session.lastResult.cost - 0.15) < 1e-12);
  assert.ok(Math.abs(session.items.at(-1).cost - 0.15) < 1e-12);

  await session.send('revisão', { review: true });
  assert.equal(spawned.length, 2, 'revisão só leitura reinicia o processo');
  spawned[1].say(result({ total_cost_usd: 0.04 }));
  await flush();
  assert.equal(session.lastResult.cost, 0.04);
});

test('revisão roda só leitura com --resume e a próxima pergunta livre volta ao normal', async () => {
  const { session } = setup({ 'prClaude.chats': { [URL]: { sessionId: 'sess-old', items: [] } } });
  await session.send('/code-review x', { review: true, worktree: { folder: storage, sha: '0123456789abcdef' } });
  const [review] = spawned;
  assert.ok(review.args.includes('--disallowedTools'));
  assert.equal(review.args[review.args.indexOf('--resume') + 1], 'sess-old');
  assert.equal(review.args[review.args.indexOf('--add-dir') + 1], storage);
  const sent = review.written[0].message.content;
  assert.ok(sent.startsWith('/code-review x\n\nO código da PR no head (0123456789ab) está em '));
  assert.ok(sent.endsWith('Comandos de escrita estão bloqueados nesta sessão.'));
  assert.equal(session.snapshot().readOnly, true);

  review.say(result());
  await flush();
  await session.send('e agora?');
  assert.equal(spawned.length, 2);
  assert.ok(review.killed);
  assert.ok(!spawned[1].args.includes('--disallowedTools'));
  assert.equal(spawned[1].written[0].message.content, 'e agora?');
});

test('revisão com readOnlyReview desligado não bloqueia nada', async () => {
  fake.configure({ readOnlyReview: false });
  const { session } = setup();
  await session.send('/code-review x', { review: true });
  assert.ok(!spawned[0].args.includes('--disallowedTools'));
  assert.equal(spawned[0].written[0].message.content, '/code-review x');
});

test('pedido de permissão avisa quem escuta e a resposta volta ao CLI', async () => {
  const { session } = setup();
  const events = [];
  session.listen((event) => events.push(event.kind));
  await session.send('edite');
  const [child] = spawned;
  child.say({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'a.txt' }, permission_suggestions: [{ type: 'addRules' }] } });
  await flush();
  const asked = session.items.at(-1);
  assert.equal(asked.role, 'permission');
  assert.equal(asked.tool, 'Edit');
  assert.equal(asked.canAlways, true);

  session.answerPermission({ requestId: 'req-1', allow: true, always: true });
  assert.deepEqual(child.written.at(-1), {
    type: 'control_response',
    response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'allow', updatedInput: { file_path: 'a.txt' }, updatedPermissions: [{ type: 'addRules' }] } },
  });
  assert.equal(session.items.at(-1).decided, 'always');
  assert.deepEqual(events.filter((kind) => kind !== 'busy'), ['permission', 'answered']);

  session.answerPermission({ requestId: 'req-1', allow: false });
  assert.equal(child.written.length, 2, 'resposta repetida é ignorada');

  child.say({ type: 'control_request', request_id: 'req-2', request: { subtype: 'outra_coisa' } });
  await flush();
  assert.equal(child.written.at(-1).response.subtype, 'error');
});

test('info lê os comandos do initialize', async () => {
  const { session } = setup();
  const pending = session.info();
  const [child] = spawned;
  const request = child.written[0];
  assert.equal(request.request.subtype, 'initialize');
  child.say({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { commands: [{ name: 'code-review', argumentHint: '<pr>' }], models: [] } } });
  const info = await pending;
  assert.deepEqual(info.commands, [{ name: 'code-review', description: '', hint: '<pr>', builtin: false }]);
});

test('processo que cai no meio da resposta vira erro na conversa', async () => {
  const { session } = setup();
  await session.send('oi');
  await spawned[0].exit(1, 'falta de memória');
  assert.equal(session.busy, false);
  assert.deepEqual(session.items.at(-1), { role: 'error', text: 'O Claude parou (código 1). falta de memória' });
});

test('conversa perdida no --resume começa uma nova com o mesmo pedido, uma vez só', async () => {
  const { session, globalState } = setup({ 'prClaude.chats': { [URL]: { sessionId: 'sess-perdida', items: [] } } });
  await session.send('Resuma a PR');
  const [lost] = spawned;
  assert.equal(lost.args[lost.args.indexOf('--resume') + 1], 'sess-perdida');

  await lost.exit(1, 'Error: No conversation found with session ID: sess-perdida');
  assert.equal(spawned.length, 2, 'abriu um processo novo');
  const [, retry] = spawned;
  assert.ok(!retry.args.includes('--resume'));
  assert.deepEqual(retry.written, [{ type: 'user', message: { role: 'user', content: 'Resuma a PR' } }]);
  assert.equal(session.busy, true);
  assert.equal(globalState.memory['prClaude.chats'][URL].sessionId, undefined, 'esqueceu a sessão perdida');
  assert.match(session.items.at(-1).text, /não achou a conversa anterior.*Comecei uma conversa nova com o mesmo pedido\./);

  retry.say(result({ session_id: 'sess-nova', result: 'resumo' }));
  await flush();
  assert.equal(session.sessionId, 'sess-nova');
  assert.equal(session.lastResult.text, 'resumo');
});

test('conversa perdida avisada no result também é recuperada; a segunda falha vira erro', async () => {
  const { session } = setup({ 'prClaude.chats': { [URL]: { sessionId: 'sess-perdida', items: [] } } });
  await session.send('Resuma a PR');
  spawned[0].say(result({ is_error: true, result: undefined, subtype: 'error_during_execution', errors: ['No conversation found with session ID: sess-perdida'] }));
  await flush();
  assert.equal(spawned.length, 2);
  assert.ok(spawned[0].killed);

  spawned[1].say({ type: 'system', session_id: 'sess-nova' });
  spawned[1].say(result({ is_error: true, result: 'No conversation found with session ID: sess-nova', session_id: 'sess-nova' }));
  await flush();
  assert.equal(spawned.length, 2, 'não tenta de novo');
  assert.equal(session.busy, false);
  assert.equal(session.lastResult.isError, true);
  assert.equal(session.items.at(-1).role, 'result');
});

test('erro do CLI sem result em texto mostra a lista de erros, não "undefined"', async () => {
  const { session } = setup();
  await session.send('oi');
  spawned[0].say(result({ is_error: true, result: undefined, errors: ['limite de uso', 'tente mais tarde'] }));
  await flush();
  assert.equal(session.lastResult.text, 'limite de uso · tente mais tarde');
  assert.equal(session.items.at(-1).text, 'limite de uso · tente mais tarde');
});

test('info de conversa perdida tenta de novo sem o --resume', async () => {
  const { session } = setup({ 'prClaude.chats': { [URL]: { sessionId: 'sess-perdida', items: [] } } });
  const pending = session.info();
  await spawned[0].exit(1, 'No conversation found with session ID: sess-perdida');
  await waitFor(() => spawned[1]?.written.length, { label: 'o initialize no processo novo' });
  const request = spawned[1].written[0];
  assert.ok(!spawned[1].args.includes('--resume'));
  spawned[1].say({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { commands: [] } } });
  assert.deepEqual((await pending).commands, []);
  assert.equal(session.busy, false);
});

test('reset esquece a conversa salva e mata o processo', async () => {
  const { manager, session, globalState } = setup();
  await session.send('oi');
  spawned[0].say(result());
  await flush();
  manager.reset(URL);
  assert.ok(spawned[0].killed);
  assert.equal(globalState.memory['prClaude.chats'][URL], undefined);
  assert.notEqual(manager.session(URL, pr), session);
});

test('o histórico guardado corta o resultado longo de ferramenta', async () => {
  const { session, globalState } = setup();
  await session.send('oi');
  spawned[0].say(
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(10_000) }] } },
  );
  await flush();
  assert.ok(session.items.at(-1).result.length < 6100, 'na tela, até 6000 caracteres');
  const stored = globalState.memory['prClaude.chats'][URL].items.at(-1).result;
  assert.ok(stored.length < 2100 && stored.endsWith('caracteres cortados)'), 'salvo, até 2000');
  assert.ok(path.isAbsolute(storage));
});

test('depois de uma revisão fora do formato, a sessão pede a consolidação e só fica livre no fim, somando custo e tempo', async () => {
  const { session } = setup();
  await session.send('/code-review https://github.com/o/r/pull/1', { review: true, wrapUp: true });
  const child = spawned.at(-1);
  child.say({ type: 'assistant', message: { content: [{ type: 'text', text: '10 findings, most severe first' }] } }, result({ total_cost_usd: 1, duration_ms: 1000 }));
  await waitFor(() => child.written.length === 2);
  assert.equal(session.busy, true);
  assert.match(child.written[1].message.content, /## Veredito/);
  assert.equal(session.items.filter((item) => item.auto).length, 1);
  const final = '## Veredito: PEDIR MUDANÇAS\nporque sim\n\n## Achados por severidade\n| Severidade | Onde | O que está errado | Regra |\n\n```achados\n[]\n```\nVeredito: PEDIR MUDANÇAS';
  child.say({ type: 'assistant', message: { content: [{ type: 'text', text: final }] } }, result({ total_cost_usd: 1.5, duration_ms: 500, result: final }));
  await waitFor(() => session.busy === false);
  assert.equal(child.written.length, 2);
  assert.equal(session.lastResult.cost, 1.5);
  assert.equal(session.lastResult.ms, 1500);
});

test('revisão que já sai no formato do painel não pede consolidação, nem pergunta livre', async () => {
  const { session } = setup();
  const ready = '## Veredito: APROVAR\nok\n\n## Achados por severidade\n| Severidade | Onde | O que está errado | Regra |\n\n```achados\n[]\n```\nVeredito: APROVAR';
  await session.send('/code-review x', { review: true, wrapUp: true });
  let child = spawned.at(-1);
  child.say({ type: 'assistant', message: { content: [{ type: 'text', text: ready }] } }, result());
  await waitFor(() => session.busy === false);
  assert.equal(child.written.filter((one) => one.type === 'user').length, 1);
  await session.send('e agora?');
  child = spawned.at(-1);
  child.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'resposta livre' }] } }, result());
  await waitFor(() => session.busy === false);
  assert.equal(child.written.filter((one) => one.type === 'user').length >= 1, true);
  assert.equal(session.items.filter((item) => item.auto).length, 0);
});

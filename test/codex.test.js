const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter, PassThrough } = require('stream');

const fake = require('./fake-vscode');
const codex = require('../lib/engines/codex');
const { VERDICT_RULE } = require('../lib/claude');

const JSONL = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-exec.jsonl'), 'utf8');

/** Dublê do processo do Codex CLI: guarda args, opções e o prompt do stdin; devolve JSONL. */
class FakeCodex extends EventEmitter {
  constructor(command, args, options) {
    super();
    this.command = command;
    this.args = args;
    this.options = options;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.prompt = undefined;
    this.killed = false;
    this.stdin = { end: (text) => (this.prompt = text), on() {} };
  }

  async finish({ lines = '', stderr = '', code = 0 } = {}) {
    if (lines) this.stdout.write(lines);
    if (stderr) this.stderr.write(stderr);
    await new Promise((resolve) => setImmediate(resolve));
    this.emit('close', code);
  }

  kill() {
    this.killed = true;
  }
}

function spawner(behavior) {
  const spawned = [];
  const spawn = (command, args, options) => {
    if (behavior?.throws) throw behavior.throws;
    const child = new FakeCodex(command, args, options);
    spawned.push(child);
    setImmediate(() => {
      if (behavior?.error) child.emit('error', behavior.error);
      else child.finish(behavior ?? { lines: JSONL });
    });
    return child;
  };
  return { spawn, spawned };
}

const pr = { url: 'https://github.com/o/r/pull/7', number: 7, title: 'Carrinho', nameWithOwner: 'o/r', repo: 'r', owner: 'o', author: 'ana', head: 'feat/cart', base: 'main', path: '/tmp/repo' };

test.beforeEach(() => fake.reset());

test('CodexEvents lê o JSONL do codex exec: resposta final, tokens, thread e comandos', () => {
  const events = new codex.CodexEvents();
  const seen = [];
  events.onEvent = (event) => seen.push(event.type);
  for (const piece of JSONL.match(/[\s\S]{1,37}/g)) events.feed(piece);
  events.end();
  const outcome = events.outcome({ code: 0, stderr: '' });
  assert.equal(outcome.isError, false);
  assert.equal(outcome.threadId, '0199a213-81c0-7800-8aa1-bbab2a035a53');
  assert.ok(outcome.text.startsWith('Conferi `src/cart.js`'));
  assert.ok(outcome.text.trim().endsWith('Veredito: PEDIR MUDANÇAS'));
  assert.deepEqual(outcome.usage, { input: 24763, cached: 24448, output: 122, reasoning: 0 });
  assert.equal(events.commands, 2);
  assert.equal(events.errors.length, 0, 'erro com severity warning não derruba a revisão');
  assert.equal(seen[0], 'thread.started');
  assert.equal(seen[seen.length - 1], 'turn.completed');
});

test('CodexEvents prefere a mensagem com phase final_answer e ignora linhas que não são JSON', () => {
  const events = new codex.CodexEvents();
  events.feed('aviso solto no stdout\n');
  events.feed(`${JSON.stringify({ type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'final', phase: 'final_answer' } })}\n`);
  events.feed(`${JSON.stringify({ type: 'item.completed', item: { id: 'b', type: 'agent_message', text: 'nota depois', phase: 'commentary' } })}\n`);
  events.feed(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } })}`);
  events.end();
  const outcome = events.outcome({ code: 0 });
  assert.equal(outcome.text, 'final');
  assert.deepEqual(outcome.usage, { input: 1, cached: 0, output: 2, reasoning: 0 });
});

test('turn.failed vira erro com a mensagem do Codex', () => {
  const events = new codex.CodexEvents();
  events.feed('{"type":"thread.started","thread_id":"t"}\n{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"stream disconnected before completion"}}\n');
  const outcome = events.outcome({ code: 1, stderr: '' });
  assert.equal(outcome.isError, true);
  assert.equal(outcome.text, 'stream disconnected before completion');
});

test('erro de login aponta o codex login', () => {
  const events = new codex.CodexEvents();
  events.feed('{"type":"error","message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication in header"}\n');
  const outcome = events.outcome({ code: 1 });
  assert.equal(outcome.isError, true);
  assert.ok(outcome.text.startsWith(codex.LOGIN_HINT));
});

test('sem turn.completed nem mensagem, usa a última linha do stderr', () => {
  const events = new codex.CodexEvents();
  const outcome = events.outcome({ code: 2, stderr: 'linha 1\nerror: unexpected argument --foo\n' });
  assert.equal(outcome.text, 'error: unexpected argument --foo');
});

test('codexArgs: exec não interativo, JSONL, sandbox só leitura e prompt pelo stdin', () => {
  assert.deepEqual(codex.codexArgs({ folder: '/w/pr', model: '' }), ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '--cd', '/w/pr', '-']);
  const withModel = codex.codexArgs({ folder: '/w', model: 'gpt-5-codex' });
  assert.deepEqual(withModel.slice(withModel.indexOf('--model'), withModel.indexOf('--model') + 2), ['--model', 'gpt-5-codex']);
  assert.ok(!withModel.includes('workspace-write') && !withModel.includes('danger-full-access'));
  assert.equal(withModel[withModel.length - 1], '-');
});

test('resolveCommand acha o shim .cmd do npm no Windows e só então usa shell', () => {
  const files = new Set(['C:\\npm\\codex.cmd']);
  const exists = (file) => files.has(file);
  assert.deepEqual(codex.resolveCommand('codex', { platform: 'win32', env: { PATH: 'C:\\Windows;"C:\\npm"' }, exists }), { command: 'C:\\npm\\codex.cmd', shell: true });
  files.add('C:\\bin\\codex.exe');
  assert.deepEqual(codex.resolveCommand('codex', { platform: 'win32', env: { PATH: 'C:\\bin;C:\\npm' }, exists }), { command: 'C:\\bin\\codex.exe', shell: false });
  assert.deepEqual(codex.resolveCommand('codex', { platform: 'win32', env: { PATH: 'C:\\nada' }, exists }), { command: 'codex', shell: false });
  assert.deepEqual(codex.resolveCommand('D:\\tools\\codex.cmd', { platform: 'win32', env: {}, exists }), { command: 'D:\\tools\\codex.cmd', shell: true });
  assert.deepEqual(codex.resolveCommand('codex', { platform: 'linux', env: { PATH: '/usr/bin' }, exists: () => true }), { command: 'codex', shell: false });
});

test('quoteForCmd põe aspas em caminho com espaço e deixa o resto', () => {
  assert.equal(codex.quoteForCmd('C:\\Users\\Ana Maria\\w'), '"C:\\Users\\Ana Maria\\w"');
  assert.equal(codex.quoteForCmd('read-only'), 'read-only');
});

test('runCodex roda o processo na pasta do worktree, manda o prompt pelo stdin e devolve a resposta', async () => {
  fake.configure({ codexExecutable: 'codex-teste', codexModel: 'gpt-5-codex' });
  const { spawn, spawned } = spawner();
  const events = [];
  const outcome = await codex.runCodex({ prompt: 'revise', folder: '/w/pr', spawn, platform: 'linux', onEvent: (event) => events.push(event.type) });
  const child = spawned[0];
  assert.equal(child.command, 'codex-teste');
  assert.equal(child.options.cwd, '/w/pr');
  assert.equal(child.options.shell, undefined);
  assert.deepEqual(child.args.slice(0, 4), ['exec', '--json', '--sandbox', 'read-only']);
  assert.ok(child.args.includes('gpt-5-codex'));
  assert.equal(child.prompt, 'revise');
  assert.equal(outcome.isError, false);
  assert.ok(outcome.text.includes('```achados'));
  assert.equal(outcome.usage.output, 122);
  assert.equal(typeof outcome.ms, 'number');
  assert.ok(events.includes('item.started'));
});

test('runCodex pelo shim .cmd monta uma linha de comando com aspas', async () => {
  const { spawn, spawned } = spawner();
  const exists = (file) => file === 'C:\\npm\\codex.cmd';
  const outcome = await codex.runCodex({ prompt: 'p', folder: 'C:\\Users\\Ana Maria\\w', spawn, platform: 'win32', env: { PATH: 'C:\\npm' }, exists });
  const child = spawned[0];
  assert.equal(child.options.shell, true);
  assert.deepEqual(child.args, []);
  assert.ok(child.command.startsWith('C:\\npm\\codex.cmd exec --json --sandbox read-only'));
  assert.ok(child.command.includes('--cd "C:\\Users\\Ana Maria\\w" -'));
  assert.equal(child.prompt, 'p');
  assert.equal(outcome.isError, false);
});

test('runCodex pelo shim sem o comando no PATH do cmd explica a instalação', async () => {
  const { spawn } = spawner({ stderr: "'codex' is not recognized as an internal or external command", code: 1 });
  const exists = (file) => file === 'C:\\npm\\codex.cmd';
  const outcome = await codex.runCodex({ prompt: 'p', folder: 'C:\\w', spawn, platform: 'win32', env: { PATH: 'C:\\npm' }, exists });
  assert.equal(outcome.notInstalled, true);
});

test('runCodex sem o CLI instalado explica como instalar e logar', async () => {
  const error = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
  const { spawn } = spawner({ error });
  const outcome = await codex.runCodex({ prompt: 'p', folder: '/w', spawn, platform: 'linux' });
  assert.equal(outcome.isError, true);
  assert.equal(outcome.notInstalled, true);
  assert.ok(outcome.text.includes('npm i -g @openai/codex'));
  assert.ok(outcome.text.includes('codex login'));
});

test('runCodex com spawn que lança também devolve erro, sem rejeitar', async () => {
  const { spawn } = spawner({ throws: Object.assign(new Error('nope'), { code: 'ENOENT' }) });
  const outcome = await codex.runCodex({ prompt: 'p', folder: '/w', spawn, platform: 'linux' });
  assert.equal(outcome.notInstalled, true);
});

test('runCodex interrompe o processo no limite de tempo', async () => {
  const spawned = [];
  const spawn = (command, args, options) => {
    const child = new FakeCodex(command, args, options);
    spawned.push(child);
    return child;
  };
  const outcome = await codex.runCodex({ prompt: 'p', folder: '/w', spawn, platform: 'linux', timeout: 20 });
  assert.equal(outcome.isError, true);
  assert.ok(spawned[0].killed);
});

test('codexPrompt leva o worktree, as regras, o idioma, o veredito, os achados e o diff', () => {
  const prompt = codex.codexPrompt({ ...pr, rules: { text: 'REGRAS DO REPO: use 2 espaços.' } }, { worktree: { folder: '/w/pr', sha: 'abcdef1234567890' }, diff: 'diff --git a/src/cart.js b/src/cart.js' });
  assert.ok(prompt.includes('https://github.com/o/r/pull/7'));
  assert.ok(prompt.includes('abcdef123456'));
  assert.ok(prompt.includes('REGRAS DO REPO'));
  assert.ok(prompt.includes('pt-BR'));
  assert.ok(prompt.includes(VERDICT_RULE));
  assert.ok(prompt.includes('```achados'));
  assert.ok(prompt.includes('```diff\ndiff --git'));
  assert.ok(/só leitura/.test(prompt));
});

test('codexPrompt sem diff manda comparar pelo git', () => {
  const prompt = codex.codexPrompt(pr, {});
  assert.ok(prompt.includes('Não consegui baixar o diff'));
});

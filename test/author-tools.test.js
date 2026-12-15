const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const cp = require('child_process');
const { EventEmitter, PassThrough } = require('stream');

const fake = require('./fake-vscode');
const { stubRun } = require('./helpers');

/** Processo do Claude falso, só para ver com que argumentos e em que pasta a sessão o inicia. */
const spawned = [];
cp.spawn = (command, args, options) => {
  const child = new EventEmitter();
  Object.assign(child, { command, args, options, stdout: new PassThrough(), stderr: new PassThrough(), written: [], kill() {} });
  child.stdin = { write: (line) => child.written.push(JSON.parse(line)), end() {} };
  spawned.push(child);
  return child;
};

const gh = stubRun();
const { ChatSession } = require('../lib/chat');
const { AuthorTools, fixDenyRules, guardSettings, fixKey } = require('../lib/author');
const { resetViewer } = require('../lib/author/viewer');

const URL = 'https://github.com/acme/api/pull/7';

function detail(overrides = {}) {
  return {
    url: URL,
    number: 7,
    title: 'feat: cache',
    nameWithOwner: 'acme/api',
    repo: 'api',
    author: 'ana',
    head: 'feat/cache',
    base: 'main',
    state: 'OPEN',
    body: 'Antiga',
    commitList: [],
    checksList: [{ name: 'test', state: 'failed', runId: 9 }],
    threads: [{ id: 'T1', resolved: false, path: 'src/a.js', line: 3, comments: [{ login: 'bia', body: 'Trate o null.', url: 'https://x/t1' }] }],
    timeline: [{ type: 'IssueComment', id: 'IC1', actor: { login: 'caio' }, body: 'Separa em dois commits?', at: '2026-01-01T10:00:00Z' }],
    ...overrides,
  };
}

/** Sessão de chat falsa: guarda o que recebeu e responde com o texto programado. */
function fakeSession(answer) {
  return {
    sent: [],
    pushed: [],
    disposed: false,
    lastResult: undefined,
    idle: async () => {},
    push(item) {
      this.pushed.push(item);
    },
    async send(text, options) {
      this.sent.push({ text, options });
      this.lastResult = typeof answer === 'function' ? answer(text, this) : { isError: false, text: answer };
    },
    dispose() {
      this.disposed = true;
    },
  };
}

function setup({ pr = detail(), answer = '', login = 'ana', branches, createSession } = {}) {
  resetViewer();
  gh.calls.length = 0;
  gh.handle(async (command, args) => (args.join(' ') === 'api user --jq .login' ? `${login}\n` : ''));
  const posted = [];
  const actions = [];
  const session = fakeSession(answer);
  const chats = { sessions: new Map(), session: () => session };
  const github = {
    loadDetail: async () => JSON.parse(JSON.stringify(pr)),
    runAction: async (kind, payload) => {
      actions.push({ kind, payload });
      if ((payload?.body ?? payload?.variables?.body) === 'falha') throw new Error('recusado');
    },
  };
  const tools = new AuthorTools({
    chats,
    post: (message) => posted.push(message),
    worktrees: { prepare: async () => ({ folder: '/wt/head', sha: 'abc123' }) },
    prepare: async (one) => ({ ...one, owner: 'acme', repo: 'api', path: '/clone' }),
    github,
    withTasks: (one) => ({ ...one, tasks: [] }),
    branches,
    createSession,
    openFolder: async () => {},
  });
  const ask = async (message) => {
    await tools.handle({ requestId: 1, ...message });
    return posted.at(-1);
  };
  return { tools, posted, actions, session, chats, ask };
}

test.beforeEach(() => {
  fake.reset();
  spawned.length = 0;
});

test('o login do gh é pedido uma vez e fica guardado', async () => {
  const { ask } = setup({ login: 'Ana' });
  assert.equal((await ask({ type: 'authorViewer' })).login, 'Ana');
  assert.equal((await ask({ type: 'authorViewer' })).login, 'Ana');
  assert.equal(gh.calls.filter((one) => one.args.join(' ') === 'api user --jq .login').length, 1);
});

test('quem não é o autor da PR é recusado em toda ação', async () => {
  const { ask, actions, session } = setup({ login: 'bia' });
  for (const type of ['authorReplies', 'authorDescription', 'authorFix', 'authorPublishReplies', 'authorFixCommit']) {
    await assert.rejects(ask({ type, pr: { url: URL }, replies: [{ kind: 'thread', id: 'T1', body: 'x' }], message: 'fix: x' }), /Só o autor da PR \(@ana\)/);
  }
  assert.equal(actions.length, 0);
  assert.equal(session.sent.length, 0);
});

test('sugerir respostas roda o Claude só leitura no head e não publica nada', async () => {
  const answer = '```respostas\n[{"id":"c1","body":"Trato, sim.","resolve":true},{"id":"c2","body":"Separo."}]\n```';
  const { ask, actions, session } = setup({ answer });
  const reply = await ask({ type: 'authorReplies', pr: { url: URL } });
  assert.equal(session.sent.length, 1);
  assert.deepEqual(session.sent[0].options, { review: true, readOnly: true, worktree: { folder: '/wt/head', sha: 'abc123' } });
  assert.match(session.sent[0].text, /### c1 · src\/a\.js:3/);
  assert.deepEqual(
    reply.items.map((one) => [one.key, one.kind, one.body, one.resolve]),
    [
      ['c1', 'thread', 'Trato, sim.', true],
      ['c2', 'comment', 'Separo.', false],
    ],
  );
  assert.equal(actions.length, 0, 'nada vai ao GitHub antes do clique');
});

test('sem conversa aberta não chama o Claude', async () => {
  const { ask, session } = setup({ pr: detail({ threads: [], timeline: [] }) });
  const reply = await ask({ type: 'authorReplies', pr: { url: URL } });
  assert.deepEqual(reply.items, []);
  assert.match(reply.note, /Nenhuma conversa/);
  assert.equal(session.sent.length, 0);
});

test('Claude que falha vira erro, não lista vazia', async () => {
  const { ask } = setup({ answer: () => ({ isError: true, text: 'limite' }) });
  await assert.rejects(ask({ type: 'authorReplies', pr: { url: URL } }), /não terminou: limite/);
});

test('publicar manda só o que veio marcado: resposta e resolução na conversa, comentário citando o geral', async () => {
  const { ask, actions } = setup();
  const reply = await ask({
    type: 'authorPublishReplies',
    pr: { url: URL },
    replies: [
      { key: 'c1', kind: 'thread', id: 'T1', body: 'Trato, sim.', resolve: true },
      { key: 'c2', kind: 'comment', id: 'IC1', who: 'caio', comments: [{ body: 'Separa em dois commits?' }], body: 'Separo.' },
      { key: 'c3', kind: 'thread', id: 'T9', body: 'falha' },
      { key: 'c4', kind: 'thread', id: 'T8', body: '', resolve: true },
    ],
  });
  assert.deepEqual(
    actions.map((one) => one.kind),
    ['replyThread', 'resolveThread', 'comment', 'replyThread', 'resolveThread'],
  );
  assert.deepEqual(actions[0].payload, { variables: { id: 'T1', body: 'Trato, sim.' } });
  assert.deepEqual(actions[2].payload, { url: URL, body: '@caio\n\n> Separa em dois commits?\n\nSeparo.' });
  assert.deepEqual(actions[4].payload, { variables: { id: 'T8' } });
  assert.deepEqual(
    reply.results.map((one) => [one.key, one.ok]),
    [
      ['c1', true],
      ['c2', true],
      ['c3', false],
      ['c4', true],
    ],
  );
  assert.match(reply.results[2].error, /recusado/);
});

test('a descrição volta do bloco e não é gravada na PR', async () => {
  const { ask, actions, session } = setup({ answer: '````descricao\n## Por quê\n\nCache.\n````' });
  const reply = await ask({ type: 'authorDescription', pr: { url: URL } });
  assert.equal(reply.body, '## Por quê\n\nCache.');
  assert.equal(session.sent[0].options.readOnly, true);
  assert.match(session.sent[0].text, /Descrição atual, para melhorar/);
  assert.equal(actions.length, 0);
});

function fakeBranches({ pending = false } = {}) {
  const calls = [];
  return {
    calls,
    folderFor: () => '/fix/fix-acme-api-7',
    prepareBranch: async (pr) => (calls.push(['prepare', pr.head]), { folder: '/fix/fix-acme-api-7', sha: 'def', pending }),
    changes: async () => (calls.push(['changes']), { folder: '/fix/fix-acme-api-7', files: ['src/a.js'], stat: ' 1 file changed', patch: '+x', truncated: false }),
    commitAndPush: async (pr, message) => (calls.push(['commit', message]), { sha: 'f00', branch: pr.head }),
    removeFix: async () => calls.push(['remove']),
  };
}

test('corrigir roda uma sessão de escrita no worktree da branch, cercada, e devolve o diff sem enviar', async () => {
  const branches = fakeBranches();
  let created;
  let registeredDuringRun;
  const { ask, chats } = setup({
    branches,
    createSession: (options) => {
      created = { options, session: fakeSession((text) => {
        registeredDuringRun = chats.sessions.get(fixKey(URL)) === created.session;
        return { isError: false, text: `Feito c1.\n\n\`\`\`commit\nfix: trata null\n\nCo-Authored-By: Claude <x@y>\n\`\`\`` };
      }) };
      return created.session;
    },
  });
  const reply = await ask({ type: 'authorFix', pr: { url: URL }, kind: 'requests' });

  assert.equal(created.options.url, `${URL}#fix`);
  assert.equal(created.options.cwd, '/fix/fix-acme-api-7');
  assert.match(created.options.context, /Edite só arquivos dentro dela/);
  assert.equal(created.session.permissionMode, 'acceptEdits');
  const args = created.session.extraArgs;
  assert.equal(args[0], '--disallowedTools');
  for (const rule of ['Bash(git push *)', 'Bash(git * push *)', 'Bash(git commit *)', 'Bash(gh pr merge *)', 'Bash(gh pr review *)', 'Bash(gh pr comment *)', 'PowerShell(git push *)']) assert.ok(args[1].split(',').includes(rule), rule);
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const hook = settings.hooks.PreToolUse[0];
  assert.match(hook.matcher, /Edit\|Write/);
  assert.match(hook.matcher, /Bash/);
  assert.ok(hook.hooks[0].command.includes('lib/author/guard.js'));
  assert.ok(hook.hooks[0].command.endsWith('"/fix/fix-acme-api-7"'));
  assert.equal(created.session.sent[0].options, undefined, 'é escrita: sem revisão só leitura');
  assert.match(created.session.sent[0].text, /Trate o null/);
  assert.equal(registeredDuringRun, true, 'as permissões e o Parar do painel chegam à sessão');
  assert.equal(chats.sessions.size, 0, 'e ela sai do mapa no fim');
  assert.equal(created.session.disposed, true);

  assert.equal(reply.message, 'fix: trata null');
  assert.equal(reply.summary, 'Feito c1.');
  assert.deepEqual(reply.files, ['src/a.js']);
  assert.equal(reply.failed, false);
  assert.ok(!branches.calls.some(([kind]) => kind === 'commit'), 'nada é commitado nem enviado sem o clique');
});

test('consertar o CI pede o log dos checks que falharam', async () => {
  let prompt;
  const { ask } = setup({
    branches: fakeBranches(),
    createSession: () => {
      const session = fakeSession((text) => ((prompt = text), { isError: false, text: 'ok' }));
      return session;
    },
  });
  const reply = await ask({ type: 'authorFix', pr: { url: URL }, kind: 'ci' });
  assert.match(prompt, /- test \(run 9\)/);
  assert.match(prompt, /--log-failed/);
  assert.equal(reply.message, 'fix: corrige o CI da PR #7');
});

test('correção anterior sem enviar volta como pendente, sem rodar o Claude de novo', async () => {
  let created = false;
  const { ask } = setup({ branches: fakeBranches({ pending: true }), createSession: () => ((created = true), fakeSession('')) });
  const reply = await ask({ type: 'authorFix', pr: { url: URL }, kind: 'requests' });
  assert.equal(reply.pending, true);
  assert.deepEqual(reply.files, ['src/a.js']);
  assert.equal(created, false);
});

test('corrigir sem conversa aberta para antes do worktree', async () => {
  const branches = fakeBranches();
  const { ask } = setup({ pr: detail({ threads: [], timeline: [] }), branches });
  await assert.rejects(ask({ type: 'authorFix', pr: { url: URL }, kind: 'requests' }), /Não há conversa aberta/);
  assert.equal(branches.calls.length, 0);
});

test('duas correções ao mesmo tempo na mesma PR: a segunda é recusada', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const branches = fakeBranches();
  branches.prepareBranch = async () => (await gate, { folder: '/fix/x', pending: false });
  const { tools } = setup({ branches, createSession: () => fakeSession('ok') });
  const first = tools.fix({ url: URL }, 'ci');
  await assert.rejects(tools.fix({ url: URL }, 'ci'), /Já tem uma correção rodando/);
  release();
  await first;
  await tools.fix({ url: URL }, 'ci');
});

test('commitar e descartar só acontecem pelas mensagens do clique', async () => {
  const branches = fakeBranches();
  const { ask } = setup({ branches });
  const sent = await ask({ type: 'authorFixCommit', pr: { url: URL }, message: 'fix: x' });
  assert.deepEqual(sent, { type: 'authorFixCommit', requestId: 1, sha: 'f00', branch: 'feat/cache' });
  await ask({ type: 'authorFixDiscard', pr: { url: URL } });
  assert.deepEqual(branches.calls, [['commit', 'fix: x'], ['remove']]);
});

test('handles reconhece só as mensagens do autor', () => {
  const { tools } = setup();
  assert.equal(tools.handles('authorFix'), true);
  assert.equal(tools.handles('chatSend'), false);
});

test('regras de bloqueio cobrem Bash e PowerShell e o hook aponta para a pasta da correção', () => {
  const rules = fixDenyRules();
  assert.ok(rules.includes('Bash(gh api graphql*mutation*)'));
  assert.ok(rules.includes('PowerShell(gh pr merge *)'));
  const command = guardSettings('C:\\x\\fix-a').hooks.PreToolUse[0].hooks[0].command;
  assert.ok(command.endsWith('"C:/x/fix-a"'));
});

test('ChatSession leva os argumentos extras, o modo de permissão e a pasta para o processo do Claude', async () => {
  const session = new ChatSession({ url: `${URL}#fix`, store: { get: () => undefined, set() {} }, post: () => {}, cwd: path.join('C:', 'fix'), context: 'ctx' });
  session.permissionMode = 'acceptEdits';
  session.extraArgs = ['--disallowedTools', 'Bash(git push *)', '--settings', '{}'];
  await session.send('corrija');
  const child = spawned.at(-1);
  assert.equal(child.options.cwd, path.join('C:', 'fix'));
  assert.equal(child.args[child.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.ok(child.args.includes('Bash(git push *)'));
  assert.equal(child.args[child.args.indexOf('--settings') + 1], '{}');
  assert.ok(!child.args.includes('--add-dir'), 'sem pasta extra além do worktree');
});

test('send com readOnly força a revisão só leitura mesmo com a opção desligada', async () => {
  fake.configure({ readOnlyReview: false });
  const session = new ChatSession({ url: URL, store: { get: () => undefined, set() {} }, post: () => {}, cwd: path.join('C:', 'clone'), context: 'ctx' });
  await session.send('responda', { review: true, readOnly: true });
  assert.equal(session.readOnly, true);
  assert.ok(spawned.at(-1).args.includes('--disallowedTools'));
  const other = new ChatSession({ url: `${URL}/2`, store: { get: () => undefined, set() {} }, post: () => {}, cwd: path.join('C:', 'clone'), context: 'ctx' });
  await other.send('revise', { review: true });
  assert.equal(other.readOnly, false, 'sem o readOnly explícito vale a opção');
});

const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./fake-vscode');
const { stubRun, waitFor } = require('./helpers');

const proc = stubRun();
const github = require('../lib/github');
let search = async () => [];
github.searchPullRequests = (...args) => search(...args);
const { PullRequestTree, registerTree, expandQuery } = require('../lib/tree');
const { stages } = require('../lib/tasks');

const URL = 'https://github.com/o/r/pull/1006';

function pull(overrides = {}) {
  return {
    url: URL,
    number: 1006,
    title: 'hotfix: AX-2277 informar link da rede',
    head: 'hotfix/AX-2277-informar-link-rede',
    base: 'main',
    author: 'joao',
    nameWithOwner: 'o/r',
    review: 'REVIEW_REQUIRED',
    checks: 'SUCCESS',
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    comments: 1,
    headOid: 'sha-new',
    ...overrides,
  };
}

function describe(tree, pr) {
  return tree.getTreeItem({ kind: 'pr', pr: { tasks: [], ...pr }, key: `k:${pr.url}` });
}

function hub({ items = {}, reviews = {} } = {}) {
  return { batch: { items: new Map(Object.entries(items)) }, reviews: { get: (url) => reviews[url] } };
}

test.beforeEach(() => {
  fake.reset();
  stages.clear();
});

test('descrição da PR junta autor, rascunho, conflito e review', () => {
  const tree = new PullRequestTree();
  assert.equal(describe(tree, pull()).description, '@joao');
  assert.equal(describe(tree, pull({ isDraft: true, hasConflict: true, review: 'CHANGES_REQUESTED' })).description, '@joao · rascunho · conflito · mudanças pedidas');
  assert.equal(describe(tree, pull({ review: 'APPROVED' })).description, '@joao · aprovada');
});

test('status do lote aparece na descrição, com o veredito quando a revisão fica pronta', () => {
  const cases = [
    ['queued', undefined, '@joao · na fila do Claude'],
    ['running', undefined, '@joao · revisando…'],
    ['waiting', undefined, '@joao · aguardando sua permissão'],
    ['failed', undefined, '@joao · revisão falhou'],
    ['done', 'requestChanges', '@joao · revisão pronta · sugere pedir mudanças'],
    ['done', undefined, '@joao · revisão pronta'],
    ['canceled', undefined, '@joao'],
  ];
  for (const [status, verdict, expected] of cases) {
    const tree = new PullRequestTree(hub({ items: { [URL]: { status, verdict } } }));
    assert.equal(describe(tree, pull()).description, expected, status);
  }
});

test('revisão registrada no mesmo head aparece como revisada, com o veredito', () => {
  const tree = new PullRequestTree(hub({ reviews: { [URL]: { oid: 'sha-new', verdict: 'approve' } } }));
  const item = describe(tree, pull());
  assert.equal(item.description, '@joao · revisada · sugere aprovar');
  assert.ok(item.tooltip.value.endsWith('\n\nClaude: revisada · sugere aprovar'));
  const plain = new PullRequestTree(hub({ reviews: { [URL]: { oid: 'sha-new' } } }));
  assert.equal(describe(plain, pull()).description, '@joao · revisada pelo Claude');
});

test('head novo depois da revisão avisa que mudou, menos enquanto revisa de novo', () => {
  const reviews = { [URL]: { oid: 'sha-old', verdict: 'approve' } };
  assert.equal(describe(new PullRequestTree(hub({ reviews })), pull()).description, '@joao · mudou desde a revisão');
  assert.equal(describe(new PullRequestTree(hub({ reviews, items: { [URL]: { status: 'running' } } })), pull()).description, '@joao · revisando…');
  assert.equal(describe(new PullRequestTree(hub({ reviews, items: { [URL]: { status: 'queued' } } })), pull()).description, '@joao · na fila do Claude · mudou desde a revisão');
});

test('ícone e cor seguem rascunho e CI; contexto muda quando há demanda', () => {
  const tree = new PullRequestTree();
  const ok = describe(tree, pull());
  assert.equal(ok.iconPath.id, 'git-pull-request');
  assert.equal(ok.iconPath.color.id, 'charts.green');
  assert.equal(ok.contextValue, 'prClaudePr');
  assert.deepEqual(ok.command, { command: 'prClaude.openPull', title: 'Abrir no painel', arguments: [URL] });
  const draft = describe(tree, pull({ isDraft: true, checks: 'FAILURE' }));
  assert.equal(draft.iconPath.id, 'git-pull-request-draft');
  assert.equal(draft.iconPath.color.id, 'charts.red');
  assert.equal(describe(tree, pull({ checks: 'PENDING' })).iconPath.color.id, 'charts.yellow');
  assert.equal(describe(tree, pull({ checks: undefined })).iconPath.color, undefined);
  assert.equal(describe(tree, pull({ tasks: [{ code: 'AX-1', url: 'u' }] })).contextValue, 'prClaudePr.task');
});

test('a lista busca as PRs, liga a demanda e mostra a etapa quando a consulta volta', async (t) => {
  fake.configure({ taskLinks: { AX: 'https://roadmap.example.com/${code}' }, taskApi: { AX: { url: 'https://api.example.com/${code}', stage: 'status', title: 'title' } } });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: async () => ({ status: 'Em andamento', title: 'Informar link' }) }));
  search = async (query) => {
    assert.equal(query, 'repo:o/r is:open');
    return [pull(), pull({ url: 'https://github.com/o/r/pull/7', number: 7, title: 'chore: sem código', head: 'chore/x' })];
  };
  const tree = new PullRequestTree();
  const nodes = await tree.pullRequests({ key: 'o/r#0', search: 'repo:o/r is:open', repo: { owner: 'o', repo: 'r' } });
  assert.equal(nodes.length, 2);
  assert.equal(tree.results.get('o/r#0'), 2);
  assert.deepEqual(nodes[0].pr.tasks, [{ code: 'AX-2277', prefix: 'AX', number: '2277', url: 'https://roadmap.example.com/AX-2277' }]);
  assert.equal(tree.getTreeItem(nodes[0]).description, '@joao · AX-2277');

  await waitFor(() => tree.changed.fired.includes(nodes[0]), { label: 'a árvore ser avisada da etapa' });
  assert.ok(!tree.changed.fired.includes(nodes[1]), 'só a PR com demanda é redesenhada');
  const item = tree.getTreeItem(nodes[0]);
  assert.equal(item.description, '@joao · AX-2277 · Em andamento');
  assert.ok(item.tooltip.value.includes('[AX-2277](https://roadmap.example.com/AX-2277) · Em andamento — Informar link'));
  assert.equal(tree.getTreeItem(nodes[1]).description, '@joao');
});

test('lista vazia e erro de busca viram um item de aviso', async () => {
  const tree = new PullRequestTree();
  search = async () => [];
  assert.deepEqual(await tree.pullRequests({ key: 'a', search: 'x' }), [{ kind: 'empty', label: 'Nenhuma PR' }]);
  search = async () => {
    throw new Error('gh não está logado');
  };
  const [error] = await tree.pullRequests({ key: 'b', search: 'x' });
  assert.deepEqual(error, { kind: 'error', label: 'Falha ao buscar: gh não está logado' });
  assert.equal(tree.getTreeItem(error).iconPath.id, 'warning');
});

test('repositórios do workspace saem do remote origin, sem repetir', async () => {
  fake.vscode.workspace.workspaceFolders = [{ uri: fake.uri('/a') }, { uri: fake.uri('/b') }, { uri: fake.uri('/c') }, { uri: fake.uri('/d') }];
  proc.handle(async (command, args, cwd) => {
    if (cwd === '/a') return 'https://github.com/Acme/API.git\n';
    if (cwd === '/b') return 'git@github.com:acme/api.git\n';
    if (cwd === '/c') return 'https://gitlab.com/acme/web.git\n';
    throw new Error('sem remote');
  });
  const tree = new PullRequestTree();
  assert.deepEqual(await tree.repositories(), [{ kind: 'repo', owner: 'Acme', repo: 'API', path: '/a' }]);
  const children = await tree.getChildren();
  assert.deepEqual(
    children.map((node) => [node.label, node.search]),
    [
      ['Esperando minha review', 'repo:Acme/API review-requested:@me'],
      ['Minhas', 'repo:Acme/API author:@me'],
      ['Todas abertas', 'repo:Acme/API'],
    ],
  );
});

test('expandQuery troca as variáveis e calcula a data relativa', (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 11, 15, 12));
  assert.equal(expandQuery({ query: 'default', owner: 'o', repo: 'r' }), 'repo:o/r');
  assert.equal(
    expandQuery({ query: 'repo:${owner}/${repository} author:${user} updated:>${today-3d} created:<${today}', owner: 'o', repo: 'r' }),
    'repo:o/r author:@me updated:>2026-12-12 created:<2026-12-15',
  );
});

test('a categoria configurada pelo usuário vale sobre o padrão', async () => {
  fake.configure({ 'tree.queries': [{ label: 'Hoje', query: 'repo:${owner}/${repository} updated:${today}' }] });
  const tree = new PullRequestTree();
  const [node] = tree.queryNodes({ owner: 'o', repo: 'r' });
  assert.equal(node.label, 'Hoje');
  assert.match(node.search, /^repo:o\/r updated:\d{4}-\d{2}-\d{2}$/);
});

test('badge da árvore conta revisões prontas não vistas e as que esperam permissão', async () => {
  const listeners = [];
  const items = new Map();
  const batch = { items, onChange: (fn) => (listeners.push(fn), { dispose() {} }) };
  const context = { subscriptions: [] };
  registerTree(context, () => {}, { batch });
  try {
    const [view] = fake.state.treeViews;
    const notify = () => listeners.forEach((fn) => fn(items));

    items.set('a', { status: 'running' });
    notify();
    assert.equal(view.badge, undefined);

    items.set('b', { status: 'done', seen: false });
    items.set('c', { status: 'done', seen: true });
    items.set('d', { status: 'waiting' });
    notify();
    assert.deepEqual(view.badge, { value: 2, tooltip: '1 revisão(ões) do Claude pronta(s) para ler · 1 aguardando a sua permissão' });

    items.set('d', { status: 'running' });
    notify();
    assert.deepEqual(view.badge, { value: 1, tooltip: '1 revisão(ões) do Claude pronta(s) para ler' });
  } finally {
    for (const one of context.subscriptions) one.dispose();
  }
});

test('comandos da árvore abrem a PR, copiam a URL e abrem o card', async () => {
  const context = { subscriptions: [] };
  const opened = [];
  registerTree(context, (url) => opened.push(url));
  try {
    const node = { pr: { url: URL, number: 1006, tasks: [{ code: 'AX-1', url: 'https://r/AX-1' }] } };
    await fake.vscode.commands.executeCommand('prClaude.openPull', URL);
    await fake.vscode.commands.executeCommand('prClaude.copyPullUrl', node);
    await fake.vscode.commands.executeCommand('prClaude.openPullOnGithub', node);
    await fake.vscode.commands.executeCommand('prClaude.openTask', node);
    assert.deepEqual(opened, [URL]);
    assert.equal(fake.state.clipboard, URL);
    assert.deepEqual(fake.state.opened, [URL, 'https://r/AX-1']);
  } finally {
    for (const one of context.subscriptions) one.dispose();
  }
});

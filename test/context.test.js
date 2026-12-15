const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./fake-vscode');
const { stubRun } = require('./helpers');

const proc = stubRun();
const { repoContext } = require('../lib/context');

const TREE = [
  'AGENTS.md',
  'CLAUDE.md',
  'CONTEXT.md',
  'README.md',
  'BRANCHING.md',
  'CONTRIBUTING.md',
  '.github/pull_request_template.md',
  '.github/copilot-instructions.md',
  '.agents/rules/backend.md',
  '.cursor/rules/front.mdc',
  '.claude/rules/naming.md',
  'docs/glossary-credito.md',
  'docs/architecture-overview.md',
  'docs/adr/ADR-001-kafka.md',
  'docs/adr/ADR-002-prisma.md',
  'docs/adr/ADR-003-keycloak.md',
  'server/CLAUDE.md',
  'server/apps/billing/AGENTS.md',
  'server/apps/billing/CONTEXT.md',
  'server/apps/billing/src/invoice.ts',
  'web/CLAUDE.md',
  'web/src/app.tsx',
  '.tasks/prd-ax-123-faturas/prd.md',
  '.tasks/prd-ax-999-outra/prd.md',
];

const CHANGED = ['server/apps/billing/src/invoice.ts', 'README.md'];

let seq = 0;
function pull(overrides = {}) {
  seq += 1;
  return {
    url: `https://github.com/acme/repo${seq}/pull/7`,
    nameWithOwner: `acme/repo${seq}`,
    repo: `repo${seq}`,
    number: 7,
    title: 'feat: AX-123 faturas',
    base: 'main',
    head: 'feat/AX-123-faturas',
    ...overrides,
  };
}

function github({ tree = TREE, changed = CHANGED } = {}) {
  return async (command, args) => {
    if (command === 'gh' && args[0] === 'api') return `${tree.join('\n')}\n`;
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') return `${changed.join('\n')}\n`;
    throw new Error(`chamada inesperada: ${command} ${args.join(' ')}`);
  };
}

const group = (ctx, id) => ctx.groups.find((one) => one.id === id)?.files;

test.beforeEach(() => {
  fake.reset();
  proc.calls.length = 0;
});

test('sem clone, lê a árvore pelo gh e classifica os arquivos de regra pelos alterados', async () => {
  proc.handle(github());
  const pr = pull();
  const ctx = await repoContext(pr);

  assert.deepEqual(group(ctx, 'rules'), ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md', '.agents/rules/backend.md', '.cursor/rules/front.mdc', '.claude/rules/naming.md']);
  assert.deepEqual(group(ctx, 'dirs'), ['server/CLAUDE.md', 'server/apps/billing/AGENTS.md']);
  assert.deepEqual(group(ctx, 'flow'), ['BRANCHING.md', 'CONTRIBUTING.md', '.github/pull_request_template.md']);
  assert.deepEqual(group(ctx, 'domain'), ['CONTEXT.md', 'server/apps/billing/CONTEXT.md', 'docs/glossary-credito.md', 'docs/architecture-overview.md']);
  assert.deepEqual(group(ctx, 'specs'), ['.tasks/prd-ax-123-faturas/prd.md']);
  assert.equal(ctx.groups.find((one) => one.id === 'specs').label, 'Especificação da AX-123');
  assert.equal(ctx.code, 'AX-123');
  assert.equal(ctx.adrs, 3);
  assert.equal(ctx.adrDir, 'docs/adr');
  assert.equal(ctx.changed, 2);
  assert.equal(ctx.local, false);
  assert.ok(!group(ctx, 'dirs').includes('web/CLAUDE.md'), 'regra de diretório sem arquivo alterado fica de fora');

  const api = proc.calls.find((call) => call.args[0] === 'api');
  assert.equal(api.args[1], `repos/${pr.nameWithOwner}/git/trees/main?recursive=1`);
});

test('o texto gerado manda ler pela API na base e lista grupos e ADRs', async () => {
  proc.handle(github());
  const pr = pull();
  const { text } = await repoContext(pr);
  const lines = text.split('\n');
  assert.match(lines[0], new RegExp(`^Regras e contexto de ${pr.nameWithOwner}, tirados da branch base \`main\``));
  assert.ok(lines[1].includes(`gh api "repos/${pr.nameWithOwner}/contents/<arquivo>?ref=main" -H "Accept: application/vnd.github.raw"`));
  assert.ok(lines.includes('- Regras dos diretórios alterados: server/CLAUDE.md, server/apps/billing/AGENTS.md'));
  assert.ok(lines.includes('- Decisões de arquitetura: 3 ADRs em docs/adr/ — leia as que tocam os arquivos alterados.'));
});

test('com clone, lê a árvore e a especificação pelo git na origin/<base>', async () => {
  proc.handle(async (command, args) => {
    if (command === 'git' && args[0] === 'fetch') return '';
    if (command === 'git' && args[0] === 'ls-tree') return TREE.join('\n');
    if (command === 'git' && args[0] === 'grep') return 'origin/develop:docs/specs/faturas.md\norigin/develop:.tasks/prd-ax-123-faturas/prd.md\n';
    if (command === 'gh') return CHANGED.join('\n');
    throw new Error(`chamada inesperada: ${command} ${args.join(' ')}`);
  });
  const pr = pull({ base: 'develop', path: '/clone' });
  const ctx = await repoContext(pr);
  assert.equal(ctx.local, true);
  assert.deepEqual(group(ctx, 'specs'), ['.tasks/prd-ax-123-faturas/prd.md', 'docs/specs/faturas.md']);
  assert.ok(ctx.text.includes('git show origin/develop:<arquivo>'));
  assert.ok(!proc.calls.some((call) => call.command === 'gh' && call.args[0] === 'api'), 'não precisou da API');
  const lsTree = proc.calls.find((call) => call.args[0] === 'ls-tree');
  assert.deepEqual(lsTree.args, ['ls-tree', '-r', '--name-only', 'origin/develop']);
  assert.equal(lsTree.cwd, '/clone');
});

test('com clone, mas sem a base no git, cai na API', async () => {
  proc.handle(async (command, args) => {
    if (command === 'git' && args[0] === 'fetch') throw new Error('sem rede');
    if (command === 'git' && args[0] === 'ls-tree') throw new Error('origin/main não existe');
    if (command === 'git') return '';
    return github()(command, args);
  });
  const ctx = await repoContext(pull({ path: '/clone' }));
  assert.ok(group(ctx, 'rules').includes('AGENTS.md'));
  assert.ok(proc.calls.some((call) => call.command === 'gh' && call.args[0] === 'api'));
});

test('repositório sem arquivo de regra gera o aviso para revisar pelo código', async () => {
  proc.handle(github({ tree: ['src/index.js', 'README.md'] }));
  const pr = pull({ title: 'chore: sem código', head: 'chore/x' });
  const ctx = await repoContext(pr);
  assert.deepEqual(ctx.groups, []);
  assert.equal(ctx.code, undefined);
  assert.equal(ctx.text, `O repositório ${pr.nameWithOwner} não tem arquivos de regra (CLAUDE.md, AGENTS.md, CONTEXT.md, glossário) na branch main. Revise pelo código e pelo histórico da branch.`);
});

test('contexto extra do repositório entra no texto com as variáveis preenchidas', async () => {
  proc.handle(github({ tree: ['src/index.js'] }));
  const pr = pull();
  fake.configure({ repoContext: { [pr.repo]: 'As regras de deploy estão no AGENTS.md do repositório principal (PR #${number}, base ${base}, ${desconhecida}).' } });
  const ctx = await repoContext(pr);
  assert.equal(ctx.text.split('\n').at(-1), 'As regras de deploy estão no AGENTS.md do repositório principal (PR #7, base main, ${desconhecida}).');
});

test('a árvore da mesma base e o contexto da mesma PR ficam em cache', async () => {
  proc.handle(github());
  const pr = pull();
  const first = await repoContext(pr);
  const calls = proc.calls.length;
  const again = await repoContext(pr);
  assert.equal(again, first);
  assert.equal(proc.calls.length, calls, 'nenhuma chamada nova');

  await repoContext({ ...pr, url: `${pr.url}0`, number: 70 });
  assert.equal(proc.calls.filter((call) => call.args[0] === 'api').length, 1, 'árvore reaproveitada para outra PR da mesma base');
});

test('PR sem nameWithOwner ou base não tem contexto', async () => {
  assert.equal(await repoContext(undefined), undefined);
  assert.equal(await repoContext({ url: 'u', nameWithOwner: 'a/b' }), undefined);
  assert.equal(proc.calls.length, 0);
});

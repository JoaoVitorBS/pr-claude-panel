const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { tempDir } = require('./helpers');

const base = tempDir('pr-claude-fix-');
const emptyConfig = path.join(base, 'gitconfig');
fs.writeFileSync(emptyConfig, '');
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Teste',
  GIT_AUTHOR_EMAIL: 'teste@example.com',
  GIT_COMMITTER_NAME: 'Teste',
  GIT_COMMITTER_EMAIL: 'teste@example.com',
});

const { BranchWorktrees } = require('../lib/author/branch');

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(repo, file, content, message) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  git(['add', '-A'], repo);
  git(['commit', '--quiet', '-m', message], repo);
  return git(['rev-parse', 'HEAD'], repo);
}

/** "origin" bare com main e uma branch de PR por número, e um clone com a branch da PR 1 em uso (como o autor costuma ter). */
let shared;
function repos() {
  if (shared) return shared;
  const origin = path.join(base, 'origin.git');
  git(['init', '--quiet', '--bare', '-b', 'main', origin], base);
  const seed = path.join(base, 'seed');
  git(['clone', '--quiet', origin, seed], base);
  commit(seed, 'README.md', 'base\n', 'base');
  git(['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], seed);
  for (const number of [1, 2, 3, 4, 5, 6]) {
    git(['checkout', '--quiet', '-B', `feat/pr-${number}`, 'origin/main'], seed);
    commit(seed, `src/feature-${number}.js`, `module.exports = ${number};\n`, `feature ${number}`);
    git(['push', '--quiet', 'origin', `feat/pr-${number}`], seed);
  }
  const clone = path.join(base, 'clone');
  git(['clone', '--quiet', origin, clone], base);
  git(['checkout', '--quiet', 'feat/pr-1'], clone);
  fs.writeFileSync(path.join(clone, 'local-uncommitted.txt'), 'não mexa\n');
  shared = { origin, seed, clone };
  return shared;
}

let roots = 0;
function fixer(options) {
  roots += 1;
  return new BranchWorktrees(path.join(base, `storage-${roots}`, 'fix-worktrees'), { canPush: async () => true, ...options });
}

const pr = (number, extra) => ({ owner: 'acme', repo: 'api', nameWithOwner: 'acme/api', headRepo: 'acme/api', number, head: `feat/pr-${number}`, path: repos().clone, ...extra });
const remoteHead = (number) => git(['rev-parse', `refs/heads/feat/pr-${number}`], repos().origin);
const snapshot = (repo) => ({ branch: git(['branch', '--show-current'], repo), head: git(['rev-parse', 'HEAD'], repo), status: git(['status', '--porcelain'], repo) });

test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

test('prepareBranch põe o worktree na branch da PR, não destacado, mesmo com a branch em uso no clone', async () => {
  const { clone } = repos();
  const branches = fixer();
  const before = snapshot(clone);
  const result = await branches.prepareBranch(pr(1));

  assert.equal(result.pending, false);
  assert.equal(path.basename(result.folder), 'fix-acme-api-1');
  assert.ok(branches.inside(result.folder));
  assert.equal(result.sha, remoteHead(1));
  assert.equal(git(['rev-parse', 'HEAD'], result.folder), remoteHead(1));
  assert.equal(git(['branch', '--show-current'], result.folder), 'pr-claude/fix-1', 'numa branch, não em HEAD destacado');
  assert.deepEqual(snapshot(clone), before, 'o clone continua na mesma branch, no mesmo commit e com os mesmos arquivos');
  await branches.removeFix(pr(1));
});

test('changes mostra o diff com arquivo novo e não envia nada', async () => {
  const branches = fixer();
  const { folder } = await branches.prepareBranch(pr(2));
  const head = remoteHead(2);
  fs.writeFileSync(path.join(folder, 'src', 'feature-2.js'), 'module.exports = 22;\n');
  fs.writeFileSync(path.join(folder, 'src', 'novo.js'), 'novo\n');

  const changes = await branches.changes(pr(2));
  assert.deepEqual(changes.files.sort(), ['src/feature-2.js', 'src/novo.js']);
  assert.match(changes.patch, /\+module\.exports = 22;/);
  assert.match(changes.patch, /\+novo/);
  assert.match(changes.stat, /2 files changed/);
  assert.equal(remoteHead(2), head, 'nada foi para o origin');

  const again = await branches.prepareBranch(pr(2));
  assert.equal(again.pending, true, 'mudança não enviada é mantida e avisada');
  assert.ok(fs.existsSync(path.join(folder, 'src', 'novo.js')));
  await branches.removeFix(pr(2));
  assert.ok(!fs.existsSync(folder));
  assert.equal(remoteHead(2), head);
});

test('commitAndPush commita sem coautoria, envia para a branch da PR e limpa o worktree', async () => {
  const { clone } = repos();
  const branches = fixer();
  const old = remoteHead(3);
  const { folder } = await branches.prepareBranch(pr(3));
  fs.writeFileSync(path.join(folder, 'src', 'feature-3.js'), 'module.exports = 33;\n');

  const result = await branches.commitAndPush(pr(3), 'fix: ajusta o 3\n\nCorpo.\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  assert.equal(result.branch, 'feat/pr-3');
  assert.equal(remoteHead(3), result.sha);
  assert.equal(git(['rev-parse', `${result.sha}^`], repos().origin), old, 'fast-forward em cima do head antigo');
  const message = git(['log', '-1', '--format=%B', result.sha], repos().origin);
  assert.equal(message, 'fix: ajusta o 3\n\nCorpo.');
  assert.doesNotMatch(message, /co-authored-by/i);
  assert.ok(!fs.existsSync(folder), 'o worktree some depois do envio');
  assert.equal(git(['branch', '--list', 'pr-claude/fix-3'], clone), '', 'a branch local da correção também');
});

test('commitAndPush sem mudança ou sem mensagem não envia', async () => {
  const branches = fixer();
  const head = remoteHead(4);
  await branches.prepareBranch(pr(4));
  await assert.rejects(branches.commitAndPush(pr(4), 'fix: nada'), /Não há mudança/);
  await assert.rejects(branches.commitAndPush(pr(4), 'Co-Authored-By: x <y@z>'), /mensagem do commit/);
  assert.equal(remoteHead(4), head);
  await branches.removeFix(pr(4));
});

test('push recusado quando a branch andou no remoto: sem force, nada é sobrescrito', async () => {
  const { seed } = repos();
  const branches = fixer();
  const { folder } = await branches.prepareBranch(pr(5));
  git(['checkout', '--quiet', 'feat/pr-5'], seed);
  const moved = commit(seed, 'src/outro.js', 'x\n', 'commit de outra pessoa');
  git(['push', '--quiet', 'origin', 'feat/pr-5'], seed);
  fs.writeFileSync(path.join(folder, 'src', 'feature-5.js'), 'module.exports = 55;\n');

  await assert.rejects(branches.commitAndPush(pr(5), 'fix: 5'), /rejected|fetch first|non-fast-forward|recusad/i);
  assert.equal(remoteHead(5), moved);
  await branches.removeFix(pr(5));
});

test('sem permissão de push na branch (fork) avisa e para antes de criar o worktree', async () => {
  const branches = fixer({ canPush: async (repo) => repo !== 'ana/api' });
  await assert.rejects(branches.prepareBranch(pr(6, { headRepo: 'ana/api' })), /permissão de push no fork ana\/api/);
  await assert.rejects(branches.commitAndPush(pr(6, { headRepo: 'ana/api' }), 'fix: x'), /permissão de push/);
  assert.ok(!fs.existsSync(branches.folderFor(pr(6))));
  const failing = fixer({ canPush: async () => Promise.reject(new Error('gh fora do ar')) });
  await assert.rejects(failing.prepareBranch(pr(6)), /Não consegui conferir.*gh fora do ar/);
});

test('sem clone local não dá para corrigir', async () => {
  const branches = fixer();
  await assert.rejects(branches.prepareBranch({ ...pr(6), path: undefined }), /não tem clone aberto/);
});

test('fork com remote no clone usa esse remote; sem remote usa a URL do GitHub', async () => {
  const { clone } = repos();
  const branches = fixer();
  assert.equal(await branches.source(pr(1)), 'origin');
  assert.equal(await branches.source(pr(1, { headRepo: 'ana/api' })), 'https://github.com/ana/api.git');
  git(['remote', 'add', 'ana', 'git@github.com:Ana/API.git'], clone);
  try {
    assert.equal(await branches.source(pr(1, { headRepo: 'ana/api' })), 'ana');
  } finally {
    git(['remote', 'remove', 'ana'], clone);
  }
});

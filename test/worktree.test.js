const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { tempDir } = require('./helpers');

const base = tempDir('pr-claude-wt-');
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

const { Worktrees } = require('../lib/worktree');

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(repo, file, content, message) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  git(['add', '-A'], repo);
  git(['commit', '--quiet', '-m', message], repo);
  return git(['rev-parse', 'HEAD'], repo);
}

/** Um "origin" local com main e refs/pull/<n>/head, como o GitHub expõe, e um clone dele, criados uma vez. */
let shared;
function repos() {
  if (shared) return shared;
  const origin = path.join(base, 'origin');
  fs.mkdirSync(origin, { recursive: true });
  git(['init', '--quiet', '-b', 'main'], origin);
  const main = commit(origin, 'README.md', 'base\n', 'base');
  const heads = {};
  for (const number of [1, 2, 3, 4, 5]) {
    git(['checkout', '--quiet', '--detach', main], origin);
    heads[number] = commit(origin, `src/feature-${number}.js`, `module.exports = ${number};\n`, `feature ${number}`);
    git(['update-ref', `refs/pull/${number}/head`, heads[number]], origin);
  }
  git(['checkout', '--quiet', 'main'], origin);
  const clone = path.join(base, 'clone');
  git(['clone', '--quiet', origin, clone], base);
  fs.writeFileSync(path.join(clone, 'local-uncommitted.txt'), 'não mexa\n');
  shared = { origin, clone, heads };
  return shared;
}

let roots = 0;
function worktreesRoot() {
  roots += 1;
  return new Worktrees(path.join(base, `storage-${roots}`, 'worktrees'));
}

function snapshot(repo) {
  return { branch: git(['branch', '--show-current'], repo), head: git(['rev-parse', 'HEAD'], repo), status: git(['status', '--porcelain'], repo) };
}

function worktreeCount(clone) {
  return git(['worktree', 'list', '--porcelain'], clone)
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length;
}

const pr = (number) => ({ owner: 'acme', repo: 'api', number, path: repos().clone });

test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

test('prepare monta o head da PR num worktree destacado sem mexer no clone', async () => {
  const { clone, heads } = repos();
  const worktrees = worktreesRoot();
  const before = snapshot(clone);
  const result = await worktrees.prepare(pr(1));

  assert.equal(result.sha, heads[1]);
  assert.ok(worktrees.inside(result.folder), 'o worktree fica dentro da raiz da extensão');
  assert.equal(path.basename(result.folder), 'acme-api-1');
  assert.equal(git(['rev-parse', 'HEAD'], result.folder), heads[1]);
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], result.folder), 'HEAD', 'HEAD destacado');
  assert.ok(fs.existsSync(path.join(result.folder, 'src', 'feature-1.js')));
  assert.deepEqual(snapshot(clone), before, 'branch, head e arquivos do clone continuam iguais');
  await worktrees.remove(pr(1));
});

test('prepare de novo reaproveita o worktree, volta ao head da PR e limpa a sujeira', async () => {
  const { origin, heads } = repos();
  const worktrees = worktreesRoot();
  const first = await worktrees.prepare(pr(2));
  fs.writeFileSync(path.join(first.folder, 'sujeira.txt'), 'x');
  fs.writeFileSync(path.join(first.folder, 'README.md'), 'editado\n');

  const again = await worktrees.prepare(pr(2));
  assert.equal(again.folder, first.folder);
  assert.equal(git(['rev-parse', 'HEAD'], again.folder), heads[2]);
  assert.ok(!fs.existsSync(path.join(again.folder, 'sujeira.txt')));
  assert.equal(git(['status', '--porcelain'], again.folder), '');

  git(['checkout', '--quiet', '--detach', heads[2]], origin);
  const pushed = commit(origin, 'src/feature-2.js', 'module.exports = 22;\n', 'novo commit na PR');
  git(['update-ref', 'refs/pull/2/head', pushed], origin);
  git(['checkout', '--quiet', 'main'], origin);
  const moved = await worktrees.prepare(pr(2));
  assert.equal(moved.sha, pushed);
  assert.equal(git(['rev-parse', 'HEAD'], moved.folder), pushed);
  await worktrees.remove(pr(2));
});

test('dois prepare ao mesmo tempo no mesmo clone são serializados', async () => {
  const { heads } = repos();
  const worktrees = worktreesRoot();
  const [a, b] = await Promise.all([worktrees.prepare(pr(3)), worktrees.prepare(pr(3))]);
  assert.equal(a.sha, heads[3]);
  assert.equal(b.sha, heads[3]);
  assert.equal(a.folder, b.folder);
  await worktrees.remove(pr(3));
});

test('remove apaga a pasta e tira o worktree da lista do clone', async () => {
  const { clone } = repos();
  const worktrees = worktreesRoot();
  const { folder } = await worktrees.prepare(pr(4));
  assert.equal(worktreeCount(clone), 2);
  await worktrees.remove(pr(4));
  assert.ok(!fs.existsSync(folder));
  assert.equal(worktreeCount(clone), 1);
});

test('sweep apaga só o que passou de um dia', async () => {
  const { clone } = repos();
  const worktrees = worktreesRoot();
  const { folder } = await worktrees.prepare(pr(5));
  const recent = path.join(worktrees.root, 'recente-sem-git');
  const staleLoose = path.join(worktrees.root, 'antiga-sem-git');
  fs.mkdirSync(recent, { recursive: true });
  fs.mkdirSync(staleLoose, { recursive: true });
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(folder, old, old);
  fs.utimesSync(staleLoose, old, old);

  await worktrees.sweep();
  assert.ok(!fs.existsSync(folder), 'worktree de dois dias apagado');
  assert.ok(!fs.existsSync(staleLoose), 'pasta solta antiga apagada');
  assert.ok(fs.existsSync(recent), 'pasta recente mantida');
  assert.equal(worktreeCount(clone), 1);
});

test('nunca apaga fora da raiz dos worktrees', async () => {
  const { clone, origin } = repos();
  const worktrees = worktreesRoot();
  const sibling = path.join(path.dirname(worktrees.root), 'vizinha');
  fs.mkdirSync(sibling, { recursive: true });
  fs.mkdirSync(worktrees.root, { recursive: true });

  for (const target of [clone, origin, base, sibling, worktrees.root, path.join(worktrees.root, '..'), path.join(worktrees.root, '..', 'vizinha')]) {
    await worktrees.discard(target, clone);
    assert.ok(fs.existsSync(target), `${target} continua lá`);
  }
  assert.ok(fs.existsSync(path.join(clone, 'local-uncommitted.txt')));
  assert.equal(worktrees.inside(clone), false);
  assert.equal(worktrees.inside(worktrees.root), false);
  assert.equal(worktrees.inside(path.join(worktrees.root, 'acme-api-1')), true);
});

test('o nome da pasta não escapa da raiz mesmo com dono ou repo estranhos', () => {
  const worktrees = worktreesRoot();
  for (const odd of [{ owner: '../..', repo: 'x' }, { owner: 'a/b', repo: '..\\c' }, { owner: '', repo: '' }]) {
    const folder = worktrees.folderFor({ ...odd, number: 9 });
    assert.equal(path.dirname(folder), worktrees.root, `${JSON.stringify(odd)} → ${folder}`);
  }
});

test('prepare e remove sem clone ou sem número não fazem nada', async () => {
  const worktrees = worktreesRoot();
  assert.equal(await worktrees.prepare({ owner: 'a', repo: 'b', number: 1 }), undefined);
  assert.equal(await worktrees.prepare({ owner: 'a', repo: 'b', path: base }), undefined);
  assert.equal(await worktrees.remove({ owner: 'a', repo: 'b' }), undefined);
  assert.ok(!fs.existsSync(worktrees.root));
});

test('remoteFor escolhe o remote que aponta para o repositório da PR e cai no origin', async () => {
  const { clone } = repos();
  const worktrees = worktreesRoot();
  assert.equal(await worktrees.remoteFor(pr(1)), 'origin');
  git(['remote', 'add', 'upstream', 'https://github.com/Acme/API.git'], clone);
  git(['remote', 'add', 'fork', 'git@github.com:ana/api.git'], clone);
  try {
    assert.equal(await worktrees.remoteFor(pr(1)), 'upstream');
    assert.equal(await worktrees.remoteFor({ ...pr(1), owner: 'ana' }), 'fork');
  } finally {
    git(['remote', 'remove', 'upstream'], clone);
    git(['remote', 'remove', 'fork'], clone);
  }
});

test(
  'sweep apaga pasta solta antiga também em caminho com acento',
  async () => {
    const worktrees = new Worktrees(path.join(base, 'usuário-joão', 'worktrees'));
    const stale = path.join(worktrees.root, 'antiga');
    fs.mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    await worktrees.sweep();
    assert.ok(!fs.existsSync(stale));
  },
);

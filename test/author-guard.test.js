const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { tempDir } = require('./helpers');
const { decide } = require('../lib/author/guard');

const base = tempDir('pr-claude-guard-');
const root = path.join(base, 'fix-acme-api-7');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });

test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const edit = (file) => decide({ root, tool: 'Edit', input: { file_path: file } });
const bash = (command) => decide({ root, tool: 'Bash', input: { command } });

test('escrita dentro do worktree passa, inclusive caminho relativo e arquivo novo em pasta nova', () => {
  assert.equal(edit(path.join(root, 'src', 'a.js')).allow, true);
  assert.equal(edit('src/a.js').allow, true);
  assert.equal(decide({ root, tool: 'Write', input: { file_path: path.join(root, 'novo', 'pasta', 'b.js') } }).allow, true);
  assert.equal(decide({ root, tool: 'NotebookEdit', input: { notebook_path: path.join(root, 'n.ipynb') } }).allow, true);
});

test('escrita fora do worktree é bloqueada, com .. ou com caminho vizinho de prefixo igual', () => {
  assert.equal(edit(path.join(base, 'fora.js')).allow, false);
  assert.equal(edit(path.join(root, '..', 'fora.js')).allow, false);
  assert.equal(edit('../fora.js').allow, false);
  assert.equal(edit(`${root}-vizinho${path.sep}x.js`).allow, false);
  assert.match(decide({ root, tool: 'MultiEdit', input: { file_path: path.join(base, 'x') } }).reason, /fora da pasta de trabalho/);
});

test('sem a raiz informada, escrita de arquivo é bloqueada', () => {
  assert.equal(decide({ root: '', tool: 'Write', input: { file_path: path.join(root, 'a.js') } }).allow, false);
});

test('link dentro do worktree apontando para fora não abre passagem', (t) => {
  const outside = path.join(base, 'fora');
  fs.mkdirSync(outside, { recursive: true });
  const link = path.join(root, 'atalho');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    t.skip('o sistema não deixou criar o link');
    return;
  }
  assert.equal(edit(path.join(link, 'x.js')).allow, false);
});

test('push, commit e escrita no GitHub são bloqueados no shell', () => {
  for (const command of [
    'git push',
    'git push origin HEAD:refs/heads/x',
    'git -C . push',
    'git -c core.x=1 push --force',
    'cd src && git commit -m x',
    'git worktree add ../x',
    'git remote set-url origin https://example.com/x.git',
    'git reset --hard HEAD~1',
    'gh pr merge 7 --squash',
    'gh pr review 7 --approve',
    'gh pr comment 7 --body oi',
    'gh api -X POST repos/a/b/issues/1/comments',
    'gh api repos/a/b/pulls/1/comments -f body=x',
    'gh api --method PATCH repos/a/b',
  ]) {
    assert.equal(bash(command).allow, false, command);
    assert.equal(decide({ root, tool: 'PowerShell', input: { command } }).allow, false, `PowerShell: ${command}`);
  }
});

test('leitura e testes no shell passam', () => {
  for (const command of ['git status', 'git diff', 'git remote -v', 'git worktree list', 'git branch -a', 'git log --grep push','git log --oneline -5', 'npm test', 'gh pr checks 7', 'gh run view 42 --log-failed -R a/b', 'gh pr view 7 --json body', 'gh api repos/a/b/pulls/7']) {
    assert.equal(bash(command).allow, true, command);
  }
  assert.equal(decide({ root, tool: 'Read', input: { file_path: path.join(base, 'x') } }).allow, true, 'ler fora é permitido');
});

test('como hook, sai com 2 e explica no stderr quando bloqueia', () => {
  const script = path.join(__dirname, '..', 'lib', 'author', 'guard.js');
  const blocked = spawnSync(process.execPath, [script, root], { input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(base, 'x.js') } }), encoding: 'utf8' });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /fora da pasta de trabalho/);
  const allowed = spawnSync(process.execPath, [script, root], { input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'x.js') } }), encoding: 'utf8' });
  assert.equal(allowed.status, 0);
  const push = spawnSync(process.execPath, [script, root], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push' } }), encoding: 'utf8' });
  assert.equal(push.status, 2);
});

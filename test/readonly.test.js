const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./fake-vscode');
const { readOnlyRules, readOnlyArgs, readOnlyReview } = require('../lib/readonly');

/**
 * Aproximação do casamento de regra do Claude Code: `*` casa qualquer trecho e o ` *` final também
 * casa o comando sem argumentos. Serve para conferir a lista; a prova contra o CLI já foi feita à mão.
 */
function matches(rule, command) {
  const pattern = rule
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
    .replace(/ \.\*$/, '(?: .*)?');
  return new RegExp(`^${pattern}$`).test(command);
}

function blocked(tool, command) {
  const prefix = `${tool}(`;
  return readOnlyRules().some((rule) => rule.startsWith(prefix) && matches(rule.slice(prefix.length, -1), command));
}

test.beforeEach(() => fake.reset());

test('bloqueia as ferramentas de edição de arquivo', () => {
  const rules = readOnlyRules();
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) assert.ok(rules.includes(tool), tool);
  for (const tool of ['Read', 'Grep', 'Glob', 'Bash', 'PowerShell']) assert.ok(!rules.includes(tool), `${tool} continua liberado`);
});

test('cada regra de comando existe para Bash e para PowerShell', () => {
  const rules = readOnlyRules();
  const bash = rules.filter((rule) => rule.startsWith('Bash(')).map((rule) => rule.slice(5));
  const shell = new Set(rules.filter((rule) => rule.startsWith('PowerShell(')).map((rule) => rule.slice(11)));
  assert.ok(bash.length > 50);
  for (const rule of bash) assert.ok(shell.has(rule), `PowerShell(${rule}`);
  assert.equal(new Set(rules).size, rules.length, 'sem regra repetida');
});

test('comandos de escrita de git, gh e arquivo ficam bloqueados', () => {
  const writes = [
    'git commit -m x',
    'git commit --allow-empty -m r1',
    'git -C . checkout -b nova',
    'git -C /repo commit -am x',
    'git push origin HEAD',
    'git push',
    'git stash',
    'git reset --hard HEAD~1',
    'git branch -D feat/x',
    'git worktree add ../x',
    'git add .',
    'git cherry-pick abc',
    'gh pr review 1 --approve --repo foo/bar',
    'gh pr merge 1 --squash',
    'gh pr comment 1 -b oi',
    'gh issue close 3',
    'gh api -X POST repos/foo/bar/issues/1/comments -f body=x',
    'gh api -XPATCH repos/foo/bar/pulls/1',
    'gh api --method DELETE repos/foo/bar/git/refs/heads/x',
    'gh api --method=put repos/foo/bar/pulls/1/merge',
    'gh api repos/foo/bar/issues/1/comments -f body=x',
    'gh api repos/foo/bar/pulls/1/reviews --input review.json',
    'gh api graphql -f query=mutation { addComment }',
    'rm -rf src',
    'sed -i s/a/b/ file.txt',
  ];
  for (const command of writes) assert.ok(blocked('Bash', command), `Bash: ${command}`);
  for (const command of ['Remove-Item -Recurse x', 'Set-Content a.txt x', 'git push']) assert.ok(blocked('PowerShell', command), `PowerShell: ${command}`);
});

test('comandos de leitura que a revisão usa continuam liberados', () => {
  const reads = [
    'git log --oneline -1',
    'git show origin/main:AGENTS.md',
    'git diff origin/main...HEAD',
    'git diff abc..def -- lib/batch.js',
    'git status',
    'git blame lib/chat.js',
    'git ls-tree -r --name-only origin/main',
    'git rev-parse HEAD',
    'git branch --show-current',
    'git worktree list',
    'gh pr view 1 --json title,body',
    'gh pr diff 1 --name-only',
    'gh pr checks 1',
    'gh run view 123 --log-failed',
    'gh api repos/foo/bar/pulls/1/files --paginate',
    'gh api repos/foo/bar/compare/abc...def',
    'gh api "repos/foo/bar/contents/AGENTS.md?ref=main" -H "Accept: application/vnd.github.raw"',
    'gh --version',
    'cat README.md',
    'ls -la',
  ];
  for (const command of reads) assert.ok(!blocked('Bash', command), `Bash: ${command}`);
  assert.ok(!blocked('PowerShell', 'Get-Content README.md'));
});

test('readOnlyArgs passa tudo num único --disallowedTools separado por vírgula', () => {
  const args = readOnlyArgs();
  assert.equal(args.length, 2);
  assert.equal(args[0], '--disallowedTools');
  assert.deepEqual(args[1].split(','), readOnlyRules());
  assert.ok(readOnlyRules().every((rule) => !rule.includes(',')), 'nenhuma regra tem vírgula, que quebraria a lista');
});

test('readOnlyReview vem ligado por padrão e só desliga com false', () => {
  assert.equal(readOnlyReview(), true);
  fake.configure({ readOnlyReview: false });
  assert.equal(readOnlyReview(), false);
  fake.configure({ readOnlyReview: undefined });
  assert.equal(readOnlyReview(), true);
});

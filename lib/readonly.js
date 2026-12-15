const vscode = require('vscode');

const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

const GIT_WRITES = [
  'commit',
  'push',
  'pull',
  'checkout',
  'switch',
  'reset',
  'rebase',
  'merge',
  'stash',
  'restore',
  'clean',
  'add',
  'rm',
  'mv',
  'cherry-pick',
  'revert',
  'am',
  'apply',
  'update-ref',
  'branch -D',
  'branch -d',
  'branch --delete',
  'branch -m',
  'branch -M',
  'branch --move',
  'tag -d',
  'worktree add',
  'worktree remove',
];

const GH_WRITES = [
  'pr merge',
  'pr review',
  'pr comment',
  'pr close',
  'pr edit',
  'pr ready',
  'pr reopen',
  'pr checkout',
  'pr create',
  'pr lock',
  'issue comment',
  'issue close',
  'issue edit',
  'issue create',
  'issue reopen',
  'issue delete',
];

const HTTP_WRITES = ['POST', 'PATCH', 'PUT', 'DELETE'];
const BODY_FLAGS = ['-f', '-F', '--field', '--raw-field', '--input'];
const FILE_WRITES = ['rm', 'rmdir', 'mv', 'sed -i'];
const POWERSHELL_FILE_WRITES = ['Remove-Item', 'Move-Item', 'New-Item', 'Set-Content', 'Add-Content', 'Out-File'];

/** Deny rules are case-sensitive and match by word, so `git -C x commit` needs its own rule and `-x post` its own casing. */
function commandRules() {
  const methods = HTTP_WRITES.flatMap((method) => [method, method.toLowerCase()]);
  return [
    ...GIT_WRITES.flatMap((sub) => [`git ${sub} *`, `git * ${sub} *`]),
    ...GH_WRITES.map((sub) => `gh ${sub} *`),
    ...methods.flatMap((method) => [`gh api *-X ${method}*`, `gh api *-X${method}*`, `gh api *--method ${method}*`, `gh api *--method=${method}*`]),
    ...BODY_FLAGS.flatMap((flag) => [`gh api *repos/* ${flag} *`, `gh api * ${flag} *repos/*`]),
    'gh api graphql*mutation*',
    ...FILE_WRITES.map((command) => `${command} *`),
  ];
}

function readOnlyRules() {
  const commands = commandRules();
  return [
    ...WRITE_TOOLS,
    ...commands.map((rule) => `Bash(${rule})`),
    ...commands.map((rule) => `PowerShell(${rule})`),
    ...POWERSHELL_FILE_WRITES.map((command) => `PowerShell(${command} *)`),
  ];
}

function readOnlyArgs() {
  return ['--disallowedTools', readOnlyRules().join(',')];
}

function readOnlyReview() {
  return vscode.workspace.getConfiguration('prClaude').get('readOnlyReview') !== false;
}

const READ_ONLY_NOTE =
  'Esta revisão é só leitura: não edite arquivos, não faça commit, push, checkout nem stash, e não comente, aprove, feche nem faça merge no GitHub. Leia com Read, Grep, Glob, git show/log/diff e gh pr view/diff/checks. Comandos de escrita estão bloqueados nesta sessão.';

module.exports = { readOnlyRules, readOnlyArgs, readOnlyReview, READ_ONLY_NOTE };

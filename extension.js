const vscode = require('vscode');

const { config, sendToClaude, buildPrompt, gitApi, findRepositoryPath } = require('./lib/claude');
const { openDashboard, setNotifier, createHub, disposeHub, autoReview } = require('./lib/dashboard');
const { Notifier } = require('./lib/notifications');
const { registerTree } = require('./lib/tree');
const { run } = require('./lib/process');
const { Worktrees, worktreeRoot } = require('./lib/worktree');
const { registerConnectors } = require('./lib/connectors');

let worktrees;

const PR_URL = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i;

function activate(context) {
  const register = (id, handler) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (node) => {
        try {
          const pr = await resolvePullRequest(node);
          if (pr) await handler(pr);
        } catch (error) {
          vscode.window.showErrorMessage(`PR com Claude: ${error.message ?? error}`);
        }
      }),
    );

  register('prClaude.review', (pr) => sendToClaude(pr, 'review'));
  register('prClaude.reviewInTerminal', (pr) => sendToClaude(pr, 'review', undefined, 'terminal'));
  register('prClaude.summarize', (pr) => sendToClaude(pr, 'summary'));
  register('prClaude.diagnoseCi', (pr) => sendToClaude(pr, 'ci'));
  register('prClaude.gitflow', (pr) => sendToClaude(pr, 'gitflow'));
  register('prClaude.ask', async (pr) => {
    const question = await vscode.window.showInputBox({
      title: `PR #${pr.number}${pr.title ? ` — ${pr.title}` : ''}`,
      prompt: 'O que você quer saber sobre esta PR?',
      ignoreFocusOut: true,
    });
    if (question) await sendToClaude(pr, 'ask', question);
  });
  register('prClaude.copyPrompt', async (pr) => {
    await vscode.env.clipboard.writeText(buildPrompt('review', pr));
    vscode.window.setStatusBarMessage(`Comando de review da PR #${pr.number} copiado`, 3000);
  });

  const hub = createHub(context);
  context.subscriptions.push(vscode.commands.registerCommand('prClaude.openDashboard', () => openDashboard(context)));
  const notifier = new Notifier(context);
  notifier.openPull = (url) => openDashboard(context, url);
  notifier.onReviewRequested = (items) => autoReview(items);
  setNotifier(notifier);
  notifier.start();
  registerConnectors(context, { hub, notifier });
  context.subscriptions.push(vscode.commands.registerCommand('prClaude.checkNotifications', () => notifier.poll()));
  registerTree(context, (url) => openDashboard(context, url), hub);
  context.subscriptions.push(vscode.window.registerUriHandler({ handleUri: () => openDashboard(context) }));

  startReviewCounter(context);

  worktrees = new Worktrees(worktreeRoot(context));
  worktrees.sweep();
}

async function resolvePullRequest(node) {
  if (node?.kind === 'pr' && node.pr) {
    const { pr, repo } = node;
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      author: pr.author,
      owner: repo.owner,
      repo: repo.repo,
      path: repo.path ?? (await findRepositoryPath(repo.owner, repo.repo)),
    };
  }
  const model = node?.pullRequestModel;
  if (model) {
    const owner = model.remote?.owner;
    const repo = model.remote?.repositoryName;
    return {
      number: model.number,
      title: model.title ?? '',
      url: model.html_url,
      author: model.author?.login ?? '',
      owner,
      repo,
      path: node._folderReposManager?.repository?.rootUri?.fsPath ?? (await findRepositoryPath(owner, repo)),
    };
  }
  return (await checkedOutPullRequest()) ?? askForPullRequest();
}

async function checkedOutPullRequest() {
  const api = await gitApi();
  if (!api) return undefined;
  const activeFile = vscode.window.activeTextEditor?.document.uri;
  const repository =
    (activeFile && api.getRepository(activeFile)) ?? (api.repositories.length === 1 ? api.repositories[0] : undefined);
  if (!repository) return undefined;
  const root = repository.rootUri.fsPath;
  try {
    const view = JSON.parse(await run('gh', ['pr', 'view', '--json', 'number,title,url,author'], root));
    const [, owner, repo] = PR_URL.exec(view.url);
    return { number: view.number, title: view.title, url: view.url, author: view.author?.login ?? '', owner, repo, path: root };
  } catch {
    return undefined;
  }
}

async function askForPullRequest() {
  const input = await vscode.window.showInputBox({
    title: 'PR com Claude',
    prompt: 'URL da PR (https://github.com/<dono>/<repo>/pull/<número>)',
    ignoreFocusOut: true,
    validateInput: (value) => (PR_URL.test(value) ? undefined : 'Cole a URL completa da PR.'),
  });
  if (!input) return undefined;
  const [, owner, repo, number] = PR_URL.exec(input);
  return {
    number: Number(number),
    title: '',
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
    author: '',
    owner,
    repo,
    path: await findRepositoryPath(owner, repo),
  };
}

function startReviewCounter(context) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  item.command = 'prClaude.openDashboard';
  context.subscriptions.push(item);

  const refresh = async () => {
    if (config().get('statusBar') === false) return item.hide();
    const owner = config().get('statusBarOwner');
    try {
      const out = await run('gh', ['search', 'prs', '--review-requested=@me', '--state=open', ...(owner ? [`--owner=${owner}`] : []), '--json=url,title,repository', '--limit=50']);
      const list = JSON.parse(out);
      item.text = `$(git-pull-request) ${list.length}`;
      item.tooltip = list.length
        ? `PRs esperando sua review (clique para abrir o painel):\n${list.map((pr) => `• ${pr.repository.name} — ${pr.title}`).join('\n')}`
        : 'Nenhuma PR esperando sua review. Clique para abrir o painel.';
      item.backgroundColor = list.length ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      item.show();
    } catch (error) {
      item.text = '$(git-pull-request) ?';
      item.tooltip = `Falha ao consultar o GitHub: ${error.message}`;
      item.show();
    }
  };

  refresh();
  const timer = setInterval(refresh, 5 * 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  context.subscriptions.push(vscode.commands.registerCommand('prClaude.refreshCounter', refresh));
}

function deactivate() {
  disposeHub();
  return worktrees?.sweep();
}

module.exports = { activate, deactivate };

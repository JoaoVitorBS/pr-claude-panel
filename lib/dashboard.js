const vscode = require('vscode');
const crypto = require('crypto');

const github = require('./github');
const { ChatManager } = require('./chat');
const { BatchReview } = require('./batch');
const { ReviewLog } = require('./reviews');
const { Worktrees, worktreeRoot } = require('./worktree');
const { repoContext } = require('./context');
const { config, buildPrompt, deliver, sendToClaude, findRepositoryPath } = require('./claude');
const { withTasks, stages } = require('./tasks');
const { usesCodex, startChatReview } = require('./engines');
const listing = require('./listing');
const { loadMetrics } = require('./metrics');
const { AuthorTools } = require('./author');
const flow = require('./flow');

const SETTING_KEYS = [
  'sections',
  'reviewPrompts',
  'summaryPrompt',
  'ciPrompt',
  'gitflowPrompt',
  'checkoutPrompt',
  'conflictPrompt',
  'extraContext',
  'claudeTarget',
  'claudeConfirm',
  'appearance',
  'mergeMethod',
  'refreshMinutes',
  'chatModel',
  'chatPermissionMode',
  'batchConcurrency',
  'repoContext',
  'readOnlyReview',
  'reviewInWorktree',
  'reviewEngines',
  'codexExecutable',
  'codexModel',
  'savedFilters',
];

let current;
let notifier;
let hub;

function setNotifier(value) {
  notifier = value;
}

function createHub(context) {
  if (hub) return hub;
  const post = (message) => current?.webview.postMessage(message);
  const reviews = new ReviewLog(context);
  const chats = new ChatManager(context, post);
  const worktrees = new Worktrees(worktreeRoot(context));
  const batch = new BatchReview({ chats, post, reviews, worktrees, prepare: withRules, prompt: (pr, template) => buildPrompt('review', pr, template, 'chat'), openPull: (url) => openDashboard(context, url) });
  const watch = reviews.onChange((heads) => post({ type: 'reviewed', heads }));
  const author = new AuthorTools({ chats, post, worktrees, prepare: withRules, context });
  hub = {
    context,
    reviews,
    chats,
    batch,
    worktrees,
    author,
    dispose() {
      watch.dispose();
      batch.dispose();
      chats.dispose();
      hub = undefined;
    },
  };
  return hub;
}

function disposeHub() {
  hub?.dispose();
}

async function autoReview(items) {
  if (!hub || !config().get('autoReview')) return;
  for (const item of items) {
    try {
      const pr = await github.loadPullRef(item.url);
      if (pr.state !== 'OPEN' || hub.batch.isActive(pr.url) || hub.reviews.get(pr.url)?.oid === pr.headOid) continue;
      hub.batch.start([pr]);
      vscode.window.showInformationMessage(`Revisão automática começou: ${pr.repo} #${pr.number}`, 'Abrir no painel').then((choice) => {
        if (choice) openDashboard(hub.context, pr.url);
      });
    } catch (error) {
      vscode.window.showWarningMessage(`Revisão automática de ${item.repo}: ${error.message ?? error}`);
    }
  }
}

function readSettings() {
  const cfg = config();
  return Object.fromEntries(SETTING_KEYS.map((key) => [key, cfg.get(key)]));
}

async function writeSettings(settings) {
  const cfg = config();
  for (const key of SETTING_KEYS) {
    if (key in settings) await cfg.update(key, settings[key], vscode.ConfigurationTarget.Global);
  }
}

function openDashboard(context, selectUrl) {
  if (current) {
    current.reveal();
    if (selectUrl) current.webview.postMessage({ type: 'select', url: selectUrl });
    return;
  }
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const panel = vscode.window.createWebviewPanel('prClaude.dashboard', 'PRs', vscode.ViewColumn.One, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [media],
  });
  panel.iconPath = new vscode.ThemeIcon('git-pull-request');
  panel.webview.html = html(panel.webview, media);
  current = panel;

  const post = (message) => panel.webview.postMessage(message);
  const { chats, batch, worktrees } = createHub(context);
  const notifications = notifier?.subscribe((snapshot) => post({ type: 'notifications', ...snapshot }));
  if (selectUrl) setTimeout(() => post({ type: 'select', url: selectUrl }), 1500);
  let timer;
  const schedule = () => {
    clearInterval(timer);
    const minutes = Math.max(1, Number(config().get('refreshMinutes')) || 5);
    timer = setInterval(() => loadBoard(post), minutes * 60 * 1000);
  };
  schedule();

  const watcher = vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration('prClaude')) return;
    post({ type: 'settings', settings: readSettings() });
    schedule();
    if (event.affectsConfiguration('prClaude.taskLinks') || event.affectsConfiguration('prClaude.taskApi')) {
      stages.clear();
      loadBoard(post);
    }
  });

  panel.onDidDispose(() => {
    clearInterval(timer);
    watcher.dispose();
    notifications?.dispose();
    current = undefined;
  });

  panel.webview.onDidReceiveMessage(async (message) => {
    try {
      await handle(message, post, chats, batch, worktrees);
    } catch (error) {
      post({ type: 'error', scope: message.type, requestId: message.requestId, message: error.message ?? String(error) });
    }
  });
}

async function loadBoard(post) {
  post({ type: 'loading', scope: 'board' });
  const sections = config().get('sections') ?? [];
  const results = await Promise.all(
    sections.map(async (section) => {
      try {
        const queries = String(section.query)
          .split('||')
          .map((one) => one.trim())
          .filter(Boolean);
        const lists = await Promise.all(queries.map((query) => github.searchPullRequests(query)));
        const seen = new Set();
        const items = lists
          .flat()
          .filter((pr) => (seen.has(pr.url) ? false : seen.add(pr.url)))
          .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
          .map(withTasks);
        return { id: section.id, title: section.title, items };
      } catch (error) {
        return { id: section.id, title: section.title, items: [], error: error.message };
      }
    }),
  );
  post({ type: 'board', sections: results, fetchedAt: Date.now() });
  postStages(post, results.flatMap((section) => section.items.flatMap((pr) => pr.tasks)));
  flow.annotate({ post, items: results.flatMap((section) => section.items) }).catch(() => undefined);
}

function postStages(post, tasks) {
  if (!tasks.length) return;
  stages
    .lookup(tasks)
    .then(({ stages: found }) => Object.keys(found).length && post({ type: 'taskStages', stages: found }))
    .catch(() => undefined);
}

async function withPath(pr) {
  const [owner, repo] = (pr.nameWithOwner ?? '').split('/');
  return { ...pr, owner, repo: repo ?? pr.repo, path: await findRepositoryPath(owner, repo ?? pr.repo) };
}

async function withRules(ref) {
  const pr = await withPath(ref);
  try {
    pr.rules = await repoContext(pr);
  } catch {
    pr.rules = undefined;
  }
  return pr;
}

function rulesSummary(rules) {
  if (!rules) return undefined;
  return { base: rules.base, code: rules.code, groups: rules.groups, adrs: rules.adrs, adrDir: rules.adrDir, adrMatches: rules.adrMatches, local: rules.local, extra: Boolean(rules.extra) };
}

function outsideChat(target) {
  return (target ?? config().get('claudeTarget') ?? 'chat') !== 'chat';
}

async function reviewWorktree(pr, session, worktrees) {
  if (!pr.path || config().get('reviewInWorktree') === false) return undefined;
  try {
    return await worktrees.prepare(pr);
  } catch (error) {
    session.push({ role: 'error', text: `Não consegui montar o worktree da PR (${error.message ?? error}); o Claude vai ler a cópia local.` });
    return undefined;
  }
}

async function handle(message, post, chats, batch, worktrees) {
  switch (message.type) {
    case 'batchStart':
      batch.start(message.prs, message.command, message.engines);
      return post({ type: 'ok', requestId: message.requestId });
    case 'batchStop':
      return batch.stop();
    case 'batchState':
      return batch.broadcast();
    case 'batchSeen':
      return batch.markSeen(message.url);
    case 'notifRead':
      return notifier?.markRead(message.id);
    case 'notifReadAll':
      return notifier?.markAllRead();
    case 'notifRefresh':
      return notifier?.poll();
    case 'chatHistory':
      return post({ type: 'chatHistory', requestId: message.requestId, url: message.url, history: chats.history(message.url, await withPath(message.pr)) });
    case 'chatSend': {
      const pr = await withRules(message.pr);
      const session = chats.session(message.url, pr);
      const worktree = message.review ? await reviewWorktree(pr, session, worktrees) : undefined;
      if (message.review && usesCodex(message.engines)) {
        startChatReview({ session, pr, text: message.text, worktree, engines: message.engines, reviews: hub.reviews, url: message.url, oid: message.pr?.headOid });
        return post({ type: 'ok', requestId: message.requestId });
      }
      if (message.review) session.lastResult = undefined;
      await session.send(message.text, { review: Boolean(message.review), worktree, wrapUp: Boolean(message.review) });
      if (message.review) hub.reviews.track(session, { url: message.url, oid: message.pr?.headOid });
      return post({ type: 'ok', requestId: message.requestId });
    }
    case 'chatPermission':
      return chats.session(message.url).answerPermission(message);
    case 'chatInfo': {
      const pr = await withRules(message.pr);
      const info = await chats.session(message.url, pr).info();
      return post({ type: 'chatInfo', requestId: message.requestId, info: { ...info, rules: rulesSummary(pr.rules), cwd: chats.session(message.url).cwd } });
    }
    case 'chatModel':
      await config().update('chatModel', message.model === 'default' ? '' : message.model, vscode.ConfigurationTarget.Global);
      return chats.setModel(message.model);
    case 'chatMode':
      await config().update('chatPermissionMode', message.mode, vscode.ConfigurationTarget.Global);
      return chats.setMode(message.mode);
    case 'chatStop':
      return chats.session(message.url).interrupt();
    case 'chatReset':
      chats.reset(message.url);
      return post({ type: 'ok', requestId: message.requestId });
    case 'chatTerminal':
      return chats.openInTerminal(message.url, await withPath(message.pr));
    case 'ready':
      post({ type: 'settings', settings: readSettings() });
      post({ type: 'reviewed', heads: hub.reviews.all() });
      for (const url of chats.busyUrls()) post({ type: 'chatBusy', url, busy: true });
      batch.broadcast();
      return loadBoard(post);
    case 'refresh':
      return loadBoard(post);
    case 'detail': {
      const detail = withTasks(await github.loadDetail(message.url));
      postStages(post, detail.tasks);
      flow.annotate({ post, items: [detail] }).catch(() => undefined);
      return post({ type: 'detail', requestId: message.requestId, detail });
    }
    case 'flow':
      return post({ type: 'flow', requestId: message.requestId, ...(await flow.request(message)) });
    case 'files': {
      const files = await github.loadFiles(message.url, message.nameWithOwner, message.number);
      return post({ type: 'files', requestId: message.requestId, url: message.url, files });
    }
    case 'viewer':
      return post({ type: 'viewer', requestId: message.requestId, login: await listing.viewerLogin() });
    case 'failedRuns':
      return post({ type: 'failedRuns', requestId: message.requestId, runIds: await listing.failedRunIds(message.url) });
    case 'metrics':
      return post({ type: 'metrics', requestId: message.requestId, metrics: await loadMetrics(message) });
    case 'repoMeta': {
      const meta = await github.loadRepoMeta(message.nameWithOwner);
      return post({ type: 'repoMeta', requestId: message.requestId, meta });
    }
    case 'action': {
      await github.runAction(message.kind, message.payload);
      return post({ type: 'actionDone', requestId: message.requestId, kind: message.kind });
    }
    case 'claude': {
      const pr = outsideChat(message.target) ? await withRules(message.pr) : await withPath(message.pr);
      if (pr.rules) pr.rulesText = pr.rules.text;
      if (message.prompt) return deliver(pr, message.prompt, message.target, { review: message.kind === 'review' });
      return sendToClaude(pr, message.kind, message.question, message.target);
    }
    case 'previewPrompt': {
      const pr = outsideChat(message.target) ? await withRules(message.pr) : await withPath(message.pr);
      if (pr.rules) pr.rulesText = pr.rules.text;
      return post({ type: 'promptPreview', requestId: message.requestId, prompt: buildPrompt(message.kind, pr, message.question, message.target) });
    }
    case 'saveSettings':
      await writeSettings(message.settings);
      return post({ type: 'saved', requestId: message.requestId });
    case 'resetSettings': {
      const cfg = config();
      for (const key of SETTING_KEYS) await cfg.update(key, undefined, vscode.ConfigurationTarget.Global);
      return post({ type: 'saved', requestId: message.requestId });
    }
    case 'openExternal':
      return vscode.env.openExternal(vscode.Uri.parse(message.url));
    case 'copy':
      await vscode.env.clipboard.writeText(message.text);
      return vscode.window.setStatusBarMessage('Copiado', 2000);
    case 'openSettingsJson':
      return vscode.commands.executeCommand('workbench.action.openSettings', 'prClaude');
    default:
      if (hub.author.handles(message.type)) return hub.author.handle(message);
      throw new Error(`mensagem desconhecida: ${message.type}`);
  }
}

function html(webview, media) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'dashboard.css'));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'dashboard.js'));
  const icons = webview.asWebviewUri(vscode.Uri.joinPath(media, 'octicons.js'));
  const ui = webview.asWebviewUri(vscode.Uri.joinPath(media, 'ui.js'));
  const findings = webview.asWebviewUri(vscode.Uri.joinPath(media, 'findings.js'));
  const consensus = webview.asWebviewUri(vscode.Uri.joinPath(media, 'consensus.js'));
  const extras = ['filters.js', 'filterbar.js', 'bulk.js', 'metrics.js'].map((name) => webview.asWebviewUri(vscode.Uri.joinPath(media, name)));
  const toolsCss = webview.asWebviewUri(vscode.Uri.joinPath(media, 'tools.css'));
  const author = webview.asWebviewUri(vscode.Uri.joinPath(media, 'author.js'));
  const flowJs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'flow.js'));
  const flowCss = webview.asWebviewUri(vscode.Uri.joinPath(media, 'flow.css'));
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https://avatars.githubusercontent.com https: data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}">
<link rel="stylesheet" href="${toolsCss}">
<link rel="stylesheet" href="${flowCss}">
<title>PRs</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${icons}"></script>
<script nonce="${nonce}" src="${ui}"></script>
<script nonce="${nonce}" src="${findings}"></script>
<script nonce="${nonce}" src="${consensus}"></script>
${extras.map((src) => `<script nonce="${nonce}" src="${src}"></script>`).join('')}
<script nonce="${nonce}" src="${author}"></script>
<script nonce="${nonce}" src="${flowJs}"></script>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}

module.exports = { openDashboard, setNotifier, createHub, disposeHub, autoReview };

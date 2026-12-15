const vscode = require('vscode');

const { searchPullRequests } = require('./github');
const { run } = require('./process');
const { withTasks, stages } = require('./tasks');
const { changedSince } = require('./reviews');

const BATCH_TEXT = {
  queued: 'na fila do Claude',
  preparing: 'revisando…',
  running: 'revisando…',
  waiting: 'aguardando sua permissão',
  done: 'revisão pronta',
  failed: 'revisão falhou',
};
const VERDICT_TEXT = { approve: 'sugere aprovar', requestChanges: 'sugere pedir mudanças', comment: 'sugere comentar' };

const REMOTE = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

const DEFAULT_QUERIES = [
  { label: 'Esperando minha review', query: 'repo:${owner}/${repository} review-requested:${user}' },
  { label: 'Minhas', query: 'repo:${owner}/${repository} author:${user}' },
  { label: 'Todas abertas', query: 'default' },
];

function treeQueries() {
  const own = vscode.workspace.getConfiguration('prClaude').inspect('tree.queries');
  const custom = own?.workspaceFolderValue ?? own?.workspaceValue ?? own?.globalValue;
  if (Array.isArray(custom) && custom.length) return custom;
  const legacy = vscode.workspace.getConfiguration('githubPullRequests').get('queries');
  if (Array.isArray(legacy) && legacy.length) return legacy;
  return DEFAULT_QUERIES;
}

function isoDaysAgo(days) {
  const date = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

function expandQuery({ query, owner, repo }) {
  if (query.trim() === 'default') return `repo:${owner}/${repo}`;
  return query
    .replace(/\$\{owner\}/g, owner)
    .replace(/\$\{repository\}/g, repo)
    .replace(/\$\{user\}/g, '@me')
    .replace(/\$\{today(?:-(\d+)d)?\}/g, (_, days) => isoDaysAgo(Number(days ?? 0)));
}

async function remoteOf(folder) {
  try {
    const url = (await run('git', ['remote', 'get-url', 'origin'], folder)).trim();
    const match = REMOTE.exec(url);
    return match ? { owner: match[1], repo: match[2] } : undefined;
  } catch {
    return undefined;
  }
}

function checkColor(checks) {
  if (checks === 'FAILURE' || checks === 'ERROR') return new vscode.ThemeColor('charts.red');
  if (checks === 'PENDING' || checks === 'EXPECTED') return new vscode.ThemeColor('charts.yellow');
  if (checks === 'SUCCESS') return new vscode.ThemeColor('charts.green');
  return undefined;
}

const REVIEW_TEXT = { APPROVED: 'aprovada', CHANGES_REQUESTED: 'mudanças pedidas', REVIEW_REQUIRED: 'review pendente' };
const CHECK_TEXT = { FAILURE: 'CI falhou', ERROR: 'CI com erro', PENDING: 'CI rodando', EXPECTED: 'CI esperado', SUCCESS: 'CI ok' };

function taskText(task) {
  const stage = stages.peek(task.code)?.stage;
  return stage ? `${task.code} · ${stage}` : task.code;
}

function prDescription(pr) {
  const parts = [`@${pr.author}`];
  if (pr.isDraft) parts.push('rascunho');
  if (pr.hasConflict) parts.push('conflito');
  if (REVIEW_TEXT[pr.review] && pr.review !== 'REVIEW_REQUIRED') parts.push(REVIEW_TEXT[pr.review]);
  parts.push(...(pr.tasks ?? []).map(taskText));
  return parts.join(' · ');
}

function prTooltip(pr) {
  const tip = new vscode.MarkdownString(undefined, true);
  tip.appendMarkdown(`**#${pr.number} ${escape(pr.title)}**\n\n`);
  tip.appendMarkdown(`${pr.nameWithOwner} · \`${pr.head}\` → \`${pr.base}\` · @${pr.author}\n\n`);
  const status = [CHECK_TEXT[pr.checks], REVIEW_TEXT[pr.review], pr.hasConflict ? 'conflito com a base' : '', pr.isDraft ? 'rascunho' : '']
    .filter(Boolean)
    .join(' · ');
  if (status) tip.appendMarkdown(`${status}\n\n`);
  for (const task of pr.tasks ?? []) {
    const found = stages.peek(task.code);
    const stage = found?.stage ? ` · ${escape(found.stage)}` : '';
    const title = found?.title ? ` — ${escape(found.title)}` : '';
    tip.appendMarkdown(`[${task.code}](${task.url})${stage}${title}\n\n`);
  }
  tip.appendMarkdown(`+${pr.additions} −${pr.deletions} em ${pr.changedFiles} arquivos · ${pr.comments} comentários`);
  return tip;
}

function escape(text) {
  return String(text).replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

class PullRequestTree {
  constructor(hub) {
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
    this.results = new Map();
    this.lists = new Map();
    this.repos = undefined;
    this.batch = hub?.batch;
    this.reviews = hub?.reviews;
  }

  refresh() {
    this.results.clear();
    this.lists.clear();
    this.repos = undefined;
    this.changed.fire();
  }

  update() {
    this.changed.fire();
  }

  claudeStatus(pr) {
    const parts = [];
    const item = this.batch?.items.get(pr.url);
    const last = this.reviews?.get(pr.url);
    const changed = changedSince(last, pr.headOid);
    if (item && BATCH_TEXT[item.status]) {
      parts.push(BATCH_TEXT[item.status]);
      if (item.status === 'done' && item.verdict) parts.push(VERDICT_TEXT[item.verdict]);
    } else if (last && !changed) {
      parts.push(last.verdict ? `revisada · ${VERDICT_TEXT[last.verdict]}` : 'revisada pelo Claude');
    }
    if (changed && item?.status !== 'running' && item?.status !== 'preparing') parts.push('mudou desde a revisão');
    return parts;
  }

  async repositories() {
    if (this.repos) return this.repos;
    const folders = vscode.workspace.workspaceFolders ?? [];
    const found = await Promise.all(folders.map(async (folder) => ({ folder, remote: await remoteOf(folder.uri.fsPath) })));
    const seen = new Set();
    this.repos = found
      .filter(({ remote }) => remote)
      .filter(({ remote }) => {
        const key = `${remote.owner}/${remote.repo}`.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(({ folder, remote }) => ({ kind: 'repo', owner: remote.owner, repo: remote.repo, path: folder.uri.fsPath }));
    return this.repos;
  }

  async getChildren(node) {
    if (!node) {
      const repos = await this.repositories();
      if (repos.length === 1) return this.queryNodes(repos[0]);
      return repos;
    }
    if (node.kind === 'repo') return this.queryNodes(node);
    if (node.kind === 'query') return this.pullRequests(node);
    return [];
  }

  queryNodes(repo) {
    return treeQueries().map((one, index) => ({
      kind: 'query',
      key: `${repo.owner}/${repo.repo}#${index}`,
      label: one.label,
      search: expandQuery({ query: one.query, owner: repo.owner, repo: repo.repo }),
      repo,
    }));
  }

  async pullRequests(node) {
    try {
      if (!this.lists.has(node.key)) this.lists.set(node.key, await searchPullRequests(node.search));
      const list = this.lists.get(node.key);
      this.results.set(node.key, list.length);
      if (!list.length) return [{ kind: 'empty', label: 'Nenhuma PR' }];
      const nodes = list.map((pr) => ({ kind: 'pr', pr: withTasks(pr), repo: node.repo, key: `${node.key}:${pr.url}` }));
      const linked = nodes.filter((one) => one.pr.tasks.length);
      if (linked.length) {
        stages.lookup(linked.flatMap((one) => one.pr.tasks)).then(({ changed }) => {
          if (changed) linked.forEach((one) => this.changed.fire(one));
        });
      }
      return nodes;
    } catch (error) {
      return [{ kind: 'error', label: `Falha ao buscar: ${error.message ?? error}` }];
    }
  }

  getTreeItem(node) {
    if (node.kind === 'repo') {
      const item = new vscode.TreeItem(node.repo, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `repo:${node.owner}/${node.repo}`;
      item.description = node.owner;
      item.iconPath = new vscode.ThemeIcon('repo');
      item.contextValue = 'prClaudeRepo';
      return item;
    }
    if (node.kind === 'query') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `query:${node.key}`;
      item.iconPath = new vscode.ThemeIcon('list-filter');
      item.tooltip = node.search;
      item.contextValue = 'prClaudeQuery';
      return item;
    }
    if (node.kind === 'pr') {
      const { pr } = node;
      const item = new vscode.TreeItem(`#${pr.number} ${pr.title}`, vscode.TreeItemCollapsibleState.None);
      item.id = `pr:${node.key}`;
      const claude = this.claudeStatus(pr);
      item.description = [prDescription(pr), ...claude].join(' · ');
      item.tooltip = prTooltip(pr);
      if (claude.length) item.tooltip.appendMarkdown(`\n\nClaude: ${claude.join(' · ')}`);
      item.iconPath = new vscode.ThemeIcon(pr.isDraft ? 'git-pull-request-draft' : 'git-pull-request', checkColor(pr.checks));
      item.contextValue = pr.tasks?.length ? 'prClaudePr.task' : 'prClaudePr';
      item.command = { command: 'prClaude.openPull', title: 'Abrir no painel', arguments: [pr.url] };
      return item;
    }
    const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon(node.kind === 'error' ? 'warning' : 'info');
    return item;
  }
}

async function pickTask(tasks) {
  const items = tasks.map((task) => ({ label: task.code, description: stages.peek(task.code)?.stage, task }));
  const chosen = await vscode.window.showQuickPick(items, { placeHolder: 'Qual card abrir?' });
  return chosen?.task;
}

function batchBadge(items) {
  const all = [...(items?.values() ?? [])];
  const ready = all.filter((item) => item.status === 'done' && !item.seen).length;
  const waiting = all.filter((item) => item.status === 'waiting').length;
  if (!ready && !waiting) return undefined;
  const parts = [ready && `${ready} revisão(ões) do Claude pronta(s) para ler`, waiting && `${waiting} aguardando a sua permissão`].filter(Boolean);
  return { value: ready + waiting, tooltip: parts.join(' · ') };
}

function registerTree(context, openPull, hub) {
  const tree = new PullRequestTree(hub);
  const view = vscode.window.createTreeView('prClaude.tree', { treeDataProvider: tree, showCollapseAll: true });
  context.subscriptions.push(view);
  let pending;
  const update = () => {
    view.badge = batchBadge(hub?.batch?.items);
    clearTimeout(pending);
    pending = setTimeout(() => tree.update(), 300);
  };
  if (hub?.batch) context.subscriptions.push(hub.batch.onChange(update));
  if (hub?.reviews) context.subscriptions.push(hub.reviews.onChange(update));
  context.subscriptions.push({ dispose: () => clearTimeout(pending) });
  context.subscriptions.push(vscode.commands.registerCommand('prClaude.refreshTree', () => tree.refresh()));
  context.subscriptions.push(vscode.commands.registerCommand('prClaude.openPull', (url) => openPull(url)));
  context.subscriptions.push(
    vscode.commands.registerCommand('prClaude.openPullOnGithub', (node) => {
      if (node?.pr?.url) vscode.env.openExternal(vscode.Uri.parse(node.pr.url));
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('prClaude.copyPullUrl', async (node) => {
      if (!node?.pr?.url) return;
      await vscode.env.clipboard.writeText(node.pr.url);
      vscode.window.setStatusBarMessage(`URL da PR #${node.pr.number} copiada`, 3000);
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('prClaude.openTask', async (node) => {
      const tasks = node?.pr?.tasks ?? [];
      const task = tasks.length > 1 ? await pickTask(tasks) : tasks[0];
      if (task) vscode.env.openExternal(vscode.Uri.parse(task.url));
    }),
  );
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => tree.refresh()));
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      const tasks = event.affectsConfiguration('prClaude.taskLinks') || event.affectsConfiguration('prClaude.taskApi');
      if (tasks) stages.clear();
      if (tasks || event.affectsConfiguration('prClaude.tree.queries') || event.affectsConfiguration('githubPullRequests.queries')) tree.refresh();
    }),
  );

  const minutes = () => Math.max(1, Number(vscode.workspace.getConfiguration('prClaude').get('refreshMinutes')) || 5);
  const timer = setInterval(() => {
    if (view.visible) tree.refresh();
  }, minutes() * 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  return tree;
}

module.exports = { registerTree, expandQuery, PullRequestTree };

const path = require('path');

const { ChatSession } = require('../chat');
const { languageRule, config, fill } = require('../claude');
const { viewerLogin, isAuthor } = require('./viewer');
const { BranchWorktrees, fixRoot } = require('./branch');
const C = require('./conversations');

const GUARD = path.join(__dirname, 'guard.js');
const FIX_SUFFIX = '#fix';

const GIT_DENY = ['push', 'commit', 'worktree add', 'worktree remove', 'worktree move', 'remote add', 'remote remove', 'remote set-url', 'switch', 'rebase', 'reset', 'stash', 'merge', 'pull', 'update-ref'];
const GH_DENY = ['pr merge', 'pr review', 'pr comment', 'pr close', 'pr edit', 'pr ready', 'pr create', 'pr reopen', 'pr checkout', 'issue comment', 'issue create', 'issue edit', 'issue close'];

/** Permission deny rules of the fix session; the guard hook repeats them and also fences file writes to the worktree. */
function fixDenyRules() {
  const commands = [...GIT_DENY.flatMap((sub) => [`git ${sub} *`, `git * ${sub} *`]), ...GH_DENY.map((sub) => `gh ${sub} *`), 'gh api *-X POST*', 'gh api *-X PATCH*', 'gh api *-X PUT*', 'gh api *-X DELETE*', 'gh api *--method*', 'gh api graphql*mutation*'];
  return [...commands.map((rule) => `Bash(${rule})`), ...commands.map((rule) => `PowerShell(${rule})`)];
}

const posix = (folder) => folder.replace(/\\/g, '/');

function guardSettings(folder) {
  return {
    hooks: {
      PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell', hooks: [{ type: 'command', command: `node "${posix(GUARD)}" "${posix(folder)}"` }] }],
    },
  };
}

function fixArgs(folder) {
  return ['--disallowedTools', fixDenyRules().join(','), '--settings', JSON.stringify(guardSettings(folder))];
}

const fixKey = (url) => `${url}${FIX_SUFFIX}`;
const memoryStore = { get: () => undefined, set: () => {} };

const TYPES = ['authorViewer', 'authorReplies', 'authorPublishReplies', 'authorDescription', 'authorFix', 'authorFixDiff', 'authorFixCommit', 'authorFixDiscard', 'authorFixOpen'];

/** What the author of a PR does from the panel: answer the review, fix what was asked or the CI, write the description. Nothing reaches GitHub without a click. */
class AuthorTools {
  constructor({ chats, post, worktrees, prepare, context, github = require('../github'), withTasks = require('../tasks').withTasks, branches, createSession, openFolder }) {
    this.chats = chats;
    this.post = post;
    this.worktrees = worktrees;
    this.prepare = prepare;
    this.github = github;
    this.withTasks = withTasks;
    this.branches = branches ?? (context && new BranchWorktrees(fixRoot(context)));
    this.createSession = createSession ?? ((options) => new ChatSession({ ...options, store: memoryStore, post: this.post }));
    this.openFolder = openFolder ?? defaultOpenFolder;
    this.fixing = new Set();
  }

  handles(type) {
    return TYPES.includes(type);
  }

  async handle(message) {
    const reply = (data) => this.post({ type: message.type, requestId: message.requestId, ...data });
    switch (message.type) {
      case 'authorViewer':
        return reply({ login: await viewerLogin() });
      case 'authorReplies':
        return reply(await this.suggestReplies(message.pr));
      case 'authorPublishReplies':
        return reply(await this.publishReplies(message.pr, message.replies));
      case 'authorDescription':
        return reply(await this.describe(message.pr));
      case 'authorFix':
        return reply(await this.fix(message.pr, message.kind));
      default:
        return reply(await this.onFixWorktree(message));
    }
  }

  /** The three buttons of the diff modal, plus re-reading the diff; each one only after the person clicks it. */
  async onFixWorktree(message) {
    const pr = await this.load(message.pr);
    switch (message.type) {
      case 'authorFixDiff':
        return this.branches.changes(pr);
      case 'authorFixCommit':
        return this.branches.commitAndPush(pr, message.message);
      case 'authorFixDiscard':
        await this.branches.removeFix(pr);
        return {};
      case 'authorFixOpen':
        await this.openFolder(this.branches.folderFor(pr));
        return {};
      default:
        throw new Error(`mensagem desconhecida: ${message.type}`);
    }
  }

  /** Fresh detail of the PR (threads, comments, checks) and the local clone; refuses anyone but the author. */
  async load(ref) {
    const [detail, login] = await Promise.all([this.github.loadDetail(ref.url), viewerLogin()]);
    if (!isAuthor(detail, login)) throw new Error(`Só o autor da PR (@${detail.author}) usa estas ações; o gh está logado como @${login}.`);
    return this.prepare(this.withTasks(detail));
  }

  async headWorktree(pr, session) {
    if (!pr.path || config().get('reviewInWorktree') === false) return undefined;
    try {
      return await this.worktrees.prepare(pr);
    } catch (error) {
      session.push({ role: 'error', text: `Não consegui montar o worktree da PR (${error.message ?? error}); o Claude vai ler a cópia local.` });
      return undefined;
    }
  }

  /** Runs one read-only turn in the PR chat, with the code at the head, and returns the final answer. */
  async askReadOnly(pr, prompt) {
    const session = this.chats.session(pr.url, pr);
    await session.idle();
    const worktree = await this.headWorktree(pr, session);
    session.lastResult = undefined;
    await session.send(prompt, { review: true, readOnly: true, worktree });
    await session.idle();
    const result = session.lastResult;
    if (!result || result.isError) throw new Error(`O Claude não terminou${result?.text ? `: ${result.text}` : ''}.`);
    return result.text;
  }

  async suggestReplies(ref) {
    const pr = await this.load(ref);
    const items = C.openConversations(pr);
    if (!items.length) return { items: [], note: 'Nenhuma conversa aberta esperando a sua resposta.' };
    const text = await this.askReadOnly(pr, C.repliesPrompt(pr, items));
    return C.parseReplies(text, items);
  }

  /** Sends, one by one, only what the person ticked: a reply in the thread (and its resolution) or a PR comment. */
  async publishReplies(ref, replies) {
    const pr = await this.load(ref);
    const results = [];
    for (const item of replies ?? []) {
      const body = String(item.body ?? '').trim();
      try {
        if (item.kind === 'thread') {
          if (body) await this.github.runAction('replyThread', { variables: { id: item.id, body } });
          if (item.resolve) await this.github.runAction('resolveThread', { variables: { id: item.id } });
        } else if (body) {
          await this.github.runAction('comment', { url: pr.url, body: C.replyBody(item, body) });
        }
        results.push({ key: item.key, ok: true });
      } catch (error) {
        results.push({ key: item.key, ok: false, error: error.message ?? String(error) });
      }
    }
    return { results };
  }

  async describe(ref) {
    const pr = await this.load(ref);
    const text = await this.askReadOnly(pr, C.descriptionPrompt(pr, { tasks: pr.tasks }));
    return C.parseDescription(text);
  }

  /** Lets the Claude write in a worktree on the PR branch, fenced by deny rules and the guard hook; returns the diff for the person to decide. */
  async fix(ref, kind) {
    if (this.fixing.has(ref.url)) throw new Error('Já tem uma correção rodando nesta PR.');
    this.fixing.add(ref.url);
    try {
      const pr = await this.load(ref);
      const items = kind === 'ci' ? [] : C.openConversations(pr);
      if (kind !== 'ci' && !items.length) throw new Error('Não há conversa aberta pedindo mudança nesta PR.');
      const prepared = await this.branches.prepareBranch(pr);
      if (prepared.pending) return { pending: true, ...(await this.branches.changes(pr)) };
      const key = fixKey(pr.url);
      const session = this.createSession({ url: key, cwd: prepared.folder, context: this.fixContext(pr, prepared.folder) });
      session.permissionMode = 'acceptEdits';
      session.extraArgs = fixArgs(prepared.folder);
      this.chats.sessions.set(key, session);
      try {
        await session.send(C.fixPrompt(pr, { kind, items, checks: pr.checksList }));
        await session.idle();
      } finally {
        this.chats.sessions.delete(key);
        session.dispose();
      }
      const answer = session.lastResult;
      const fallback = kind === 'ci' ? `fix: corrige o CI da PR #${pr.number}` : `fix: ajustes pedidos na revisão da PR #${pr.number}`;
      return {
        pending: false,
        key,
        message: C.commitMessage(answer?.text, fallback),
        summary: C.summaryOf(answer?.text),
        failed: !answer || answer.isError,
        ...(await this.branches.changes(pr)),
      };
    } finally {
      this.fixing.delete(ref.url);
    }
  }

  fixContext(pr, folder) {
    const extra = (config().get('extraContext') ?? '').trim();
    return [C.fixContext(pr, folder), languageRule(), pr.rules?.text, extra && fill(extra, pr)].filter(Boolean).join('\n');
  }
}

function defaultOpenFolder(folder) {
  const vscode = require('vscode');
  return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
}

module.exports = { AuthorTools, fixDenyRules, guardSettings, fixArgs, fixKey, TYPES };

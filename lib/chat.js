const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { config, fill, languageRule, findingsRule, VERDICT_RULE } = require('./claude');
const { readOnlyArgs, readOnlyReview, READ_ONLY_NOTE } = require('./readonly');
const { needsWrapUp, wrapUpPrompt } = require('./wrapup');

const MAX_ITEMS = 300;
const MAX_RESULT = 6000;
const STORE_KEY = 'prClaude.chats';

function executable() {
  const configured = config().get('claudeExecutable') || 'claude';
  if (configured !== 'claude') return configured;
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(local) ? local : 'claude';
}

function clip(text, size) {
  const value = typeof text === 'string' ? text : JSON.stringify(text ?? '', null, 2);
  return value.length > size ? `${value.slice(0, size)}\n… (${value.length - size} caracteres cortados)` : value;
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('\n');
  return JSON.stringify(content ?? '');
}

const LOST_SESSION = /No conversation found with session ID/i;

/** The CLI keys conversations by folder, case included, and VS Code writes the drive letter in lower case. */
function sameDriveCase(folder) {
  return folder.replace(/^([A-Za-z]):/, (match, drive) => `${drive.toLowerCase()}:`);
}

function sum(value, carried) {
  if (typeof value !== 'number') return carried;
  return value + (carried ?? 0);
}

/** total_cost_usd accumulates over the whole CLI process, so a turn costs the difference. */
function turnCost(total, before) {
  if (typeof total !== 'number') return undefined;
  return Math.max(0, total - (before ?? 0));
}

class ChatSession {
  constructor({ url, store, post, cwd, context }) {
    this.url = url;
    this.store = store;
    this.post = post;
    this.cwd = cwd;
    this.context = context;
    const saved = store.get(url) ?? {};
    this.sessionId = saved.sessionId;
    this.items = saved.items ?? [];
    this.busy = false;
    this.live = '';
    this.child = undefined;
    this.buffer = '';
    this.permissions = new Map();
    this.controls = new Map();
    this.init = undefined;
    this.listeners = new Set();
    this.readOnly = false;
    this.worktree = undefined;
  }

  listen(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) listener(event);
  }

  updateContext(context) {
    if (!context || context === this.context) return;
    this.context = context;
    if (this.child && !this.busy) this.dispose();
  }

  snapshot() {
    return { items: this.items, busy: this.busy, live: this.live, sessionId: this.sessionId, cwd: this.cwd, readOnly: this.readOnly, worktree: this.worktree?.folder };
  }

  persist() {
    const items = this.items.slice(-MAX_ITEMS).map((item) => (item.role === 'tool' && item.result ? { ...item, result: clip(item.result, 2000) } : item));
    this.store.set(this.url, { sessionId: this.sessionId, items });
  }

  push(item) {
    this.items.push(item);
    this.post({ type: 'chatItem', url: this.url, index: this.items.length - 1, item });
    this.persist();
    return this.items.length - 1;
  }

  patch(index, changes) {
    this.items[index] = { ...this.items[index], ...changes };
    this.post({ type: 'chatItem', url: this.url, index, item: this.items[index] });
    this.persist();
  }

  setBusy(busy) {
    this.busy = busy;
    this.post({ type: 'chatBusy', url: this.url, busy });
    this.emit({ kind: 'busy', busy });
  }

  idle() {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => {
      const stop = this.listen((event) => {
        if (event.kind !== 'busy' || event.busy) return;
        stop();
        resolve();
      });
    });
  }

  ensureProcess() {
    if (this.child) return;
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio'];
    const model = config().get('chatModel');
    if (model) args.push('--model', model);
    const mode = this.permissionMode ?? config().get('chatPermissionMode');
    if (mode && mode !== 'default') args.push('--permission-mode', mode);
    if (this.readOnly) args.push(...readOnlyArgs());
    if (this.extraArgs) args.push(...this.extraArgs);
    if (this.worktree && fs.existsSync(this.worktree.folder)) args.push('--add-dir', this.worktree.folder);
    if (this.sessionId) args.push('--resume', this.sessionId);
    args.push('--append-system-prompt', this.context);
    const child = spawn(executable(), args, { cwd: this.cwd, env: process.env, windowsHide: true });
    this.child = child;
    this.spentInProcess = 0;
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.child === child && this.onData(chunk));
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.setBusy(false);
      const hint = error.code === 'ENOENT' ? ' Instale o Claude Code CLI ou ajuste "prClaude.claudeExecutable".' : '';
      this.push({ role: 'error', text: `Não consegui iniciar o Claude: ${error.message}.${hint}` });
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      if (LOST_SESSION.test(stderr) && this.recoverLostSession()) return;
      const wasBusy = this.busy;
      this.child = undefined;
      this.init = undefined;
      for (const pending of this.controls.values()) pending.reject(new Error(`O Claude saiu (código ${code}).`));
      this.controls.clear();
      this.flushLive();
      if (wasBusy) {
        this.setBusy(false);
        this.push({ role: 'error', text: `O Claude parou (código ${code}). ${clip(stderr.trim(), 600)}`.trim() });
      }
    });
  }

  control(request) {
    this.ensureProcess();
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.controls.set(requestId, { resolve, reject });
      this.write({ type: 'control_request', request_id: requestId, request });
      setTimeout(() => {
        if (!this.controls.has(requestId)) return;
        this.controls.delete(requestId);
        reject(new Error('O Claude não respondeu a tempo.'));
      }, 30000);
    });
  }

  info(retry = true) {
    if (!this.init) {
      const resumed = Boolean(this.sessionId);
      this.init = this.control({ subtype: 'initialize' }).then((response) => ({
        commands: (response.commands ?? []).map((one) => ({ name: one.name, description: one.description ?? '', hint: one.argumentHint ?? '', builtin: Boolean(one.builtin) })),
        models: (response.models ?? []).map((one) => ({ value: one.value, label: one.displayName ?? one.value, description: one.description ?? '' })),
        mode: response.current_permission_mode,
        model: config().get('chatModel') || 'default',
      }));
      this.init = this.init.catch((error) => {
        this.init = undefined;
        if (retry && resumed && !this.sessionId) return this.info(false);
        throw error;
      });
    }
    return this.init;
  }

  setModel(model) {
    if (!this.child) return;
    this.write({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'set_model', model: model === 'default' ? undefined : model } });
  }

  /** A review restarts the process read-only (with --resume) and the next free message restarts it back. */
  /** wrapUp: after a review command, ask once more for verdict, severity table and the rules checked, in the panel's format. */
  async send(text, { review = false, worktree, readOnly: forceReadOnly, wrapUp = false } = {}) {
    const readOnly = review && (forceReadOnly ?? readOnlyReview());
    await this.configure({ readOnly, worktree: review && worktree ? worktree : this.worktree });
    const body = review ? reviewMessage(text, { readOnly, worktree }) : text;
    this.ensureProcess();
    this.push({ role: 'user', text: body, at: Date.now() });
    this.pendingText = body;
    this.retried = false;
    this.wrapUp = wrapUp && config().get('reviewWrapUp') !== false;
    this.carried = undefined;
    this.setBusy(true);
    this.write({ type: 'user', message: { role: 'user', content: body } });
  }

  turnAnswer() {
    const texts = [];
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item.role === 'user') break;
      if (item.role === 'assistant') texts.unshift(item.text);
    }
    return texts.join('\n\n');
  }

  askWrapUp() {
    const prompt = wrapUpPrompt();
    this.push({ role: 'user', text: prompt, at: Date.now(), auto: true });
    this.pendingText = prompt;
    this.write({ type: 'user', message: { role: 'user', content: prompt } });
  }

  /** A --resume of a conversation the CLI no longer finds (another folder, deleted transcript) starts a new one with the same message, once. */
  recoverLostSession() {
    if (this.retried || !this.sessionId) return false;
    this.retried = true;
    const child = this.child;
    this.child = undefined;
    this.init = undefined;
    child?.kill();
    for (const pending of this.controls.values()) pending.reject(new Error('A conversa anterior não existe mais.'));
    this.controls.clear();
    this.sessionId = undefined;
    this.persist();
    const next = this.pendingText ? 'Comecei uma conversa nova com o mesmo pedido.' : 'A próxima mensagem começa uma conversa nova.';
    this.push({ role: 'error', text: `O Claude não achou a conversa anterior desta PR (ela foi aberta em outra pasta). ${next}` });
    if (!this.pendingText) {
      this.setBusy(false);
      return true;
    }
    this.ensureProcess();
    this.setBusy(true);
    this.write({ type: 'user', message: { role: 'user', content: this.pendingText } });
    return true;
  }

  async configure({ readOnly, worktree }) {
    if (readOnly === this.readOnly && worktree?.folder === this.worktree?.folder) return;
    await this.idle();
    this.readOnly = readOnly;
    this.worktree = worktree;
    this.dispose();
    this.post({ type: 'chatState', url: this.url, readOnly, worktree: worktree?.folder });
  }

  forgetWorktree(folder) {
    if (this.worktree?.folder !== folder) return;
    this.worktree = undefined;
    this.post({ type: 'chatState', url: this.url, readOnly: this.readOnly, worktree: undefined });
  }

  write(message) {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  setMode(mode) {
    if (!this.child) return;
    this.write({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'set_permission_mode', mode } });
  }

  interrupt() {
    if (!this.child) return;
    this.write({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'interrupt' } });
  }

  answerPermission({ requestId, allow, always }) {
    const pending = this.permissions.get(requestId);
    if (!pending) return;
    this.permissions.delete(requestId);
    const response = allow
      ? { behavior: 'allow', updatedInput: pending.input, ...(always && pending.suggestions?.length ? { updatedPermissions: pending.suggestions } : {}) }
      : { behavior: 'deny', message: 'A pessoa negou pelo painel de PRs.' };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    this.patch(pending.index, { decided: allow ? (always ? 'always' : 'allow') : 'deny' });
    this.emit({ kind: 'answered' });
  }

  dispose() {
    this.child?.kill();
    this.child = undefined;
    this.init = undefined;
  }

  flushLive() {
    if (!this.live) return;
    this.live = '';
    this.post({ type: 'chatLive', url: this.url, text: '' });
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    if (message.session_id && message.session_id !== this.sessionId) {
      this.sessionId = message.session_id;
      this.persist();
    }
    switch (message.type) {
      case 'control_response': {
        const response = message.response ?? {};
        const pending = this.controls.get(response.request_id);
        if (!pending) return;
        this.controls.delete(response.request_id);
        if (response.subtype === 'error') pending.reject(new Error(response.error ?? 'erro'));
        else pending.resolve(response.response ?? {});
        return;
      }
      case 'stream_event': {
        const event = message.event;
        if (message.parent_tool_use_id) return;
        if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          this.live += event.delta.text;
          this.post({ type: 'chatLive', url: this.url, text: this.live });
        }
        return;
      }
      case 'assistant': {
        if (message.parent_tool_use_id) return;
        for (const block of message.message?.content ?? []) {
          if (block.type === 'text' && block.text.trim()) {
            this.flushLive();
            this.push({ role: 'assistant', text: block.text });
          } else if (block.type === 'tool_use') {
            this.flushLive();
            this.push({ role: 'tool', id: block.id, name: block.name, input: block.input });
          }
        }
        return;
      }
      case 'user': {
        for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
          if (block.type !== 'tool_result') continue;
          const at = this.items.findIndex((item) => item.role === 'tool' && item.id === block.tool_use_id);
          if (at >= 0) this.patch(at, { result: clip(resultText(block.content), MAX_RESULT), isError: Boolean(block.is_error) });
        }
        return;
      }
      case 'control_request': {
        const request = message.request ?? {};
        if (request.subtype !== 'can_use_tool') {
          this.write({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: `não suportado: ${request.subtype}` } });
          return;
        }
        this.permissions.set(message.request_id, { input: request.input, suggestions: request.permission_suggestions, index: this.items.length });
        this.emit({ kind: 'permission' });
        this.push({ role: 'permission', requestId: message.request_id, tool: request.display_name ?? request.tool_name, input: request.input, description: request.description ?? '', reason: request.decision_reason ?? '', canAlways: Boolean(request.permission_suggestions?.length) });
        return;
      }
      case 'result': {
        const errorText = message.is_error ? message.result ?? (message.errors ?? []).join(' · ') : '';
        if (message.is_error && LOST_SESSION.test(errorText) && this.recoverLostSession()) return;
        this.flushLive();
        const followUp = this.wrapUp && !message.is_error && needsWrapUp(this.turnAnswer());
        this.wrapUp = false;
        if (!followUp) this.setBusy(false);
        const cost = turnCost(message.total_cost_usd, this.spentInProcess);
        if (typeof message.total_cost_usd === 'number') this.spentInProcess = message.total_cost_usd;
        this.pendingText = undefined;
        const total = { cost: sum(cost, this.carried?.cost), ms: sum(message.duration_ms, this.carried?.ms) };
        this.carried = followUp ? total : undefined;
        this.lastResult = { isError: Boolean(message.is_error), text: message.is_error ? errorText : message.result ?? '', cost: total.cost, ms: total.ms };
        this.push({ role: 'result', ms: message.duration_ms, cost, isError: message.is_error, subtype: message.subtype, text: errorText });
        if (followUp) this.askWrapUp();
        return;
      }
      default:
    }
  }
}

class ChatManager {
  constructor(context, post) {
    this.context = context;
    this.post = post;
    this.sessions = new Map();
    this.store = {
      get: (url) => context.globalState.get(STORE_KEY, {})[url],
      set: (url, value) => {
        const all = context.globalState.get(STORE_KEY, {});
        if (value === undefined) delete all[url];
        else all[url] = value;
        context.globalState.update(STORE_KEY, all);
      },
    };
  }

  session(url, pr) {
    if (!this.sessions.has(url)) {
      this.sessions.set(url, new ChatSession({ url, store: this.store, post: this.post, cwd: sameDriveCase(pr?.path || this.neutralFolder()), context: systemContext(pr) }));
    }
    const session = this.sessions.get(url);
    if (pr?.rules) session.updateContext(systemContext(pr));
    return session;
  }

  neutralFolder() {
    const folder = path.join(this.context.globalStorageUri.fsPath, 'sem-clone-local');
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  }

  history(url, pr) {
    return this.session(url, pr).snapshot();
  }

  setMode(mode) {
    for (const session of this.sessions.values()) session.setMode(mode);
  }

  setModel(model) {
    for (const session of this.sessions.values()) session.setModel(model);
  }

  reset(url) {
    this.sessions.get(url)?.dispose();
    this.sessions.delete(url);
    this.store.set(url, undefined);
  }

  openInTerminal(url, pr) {
    const session = this.session(url, pr);
    if (!session.sessionId) throw new Error('Esta conversa ainda não começou.');
    session.dispose();
    const terminal = vscode.window.createTerminal({ name: `Claude · #${pr?.number ?? ''}`, cwd: session.cwd, shellPath: executable(), shellArgs: ['--resume', session.sessionId] });
    terminal.show();
  }

  busyUrls() {
    return [...this.sessions.values()].filter((session) => session.busy).map((session) => session.url);
  }

  dispose() {
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
  }
}

function reviewMessage(text, { readOnly, worktree }) {
  return [
    text,
    worktree && `O código da PR no head (${worktree.sha.slice(0, 12)}) está em ${worktree.folder}; leia os arquivos por lá. A pasta de trabalho desta conversa é a cópia local, que pode estar em outra branch.`,
    readOnly && READ_ONLY_NOTE,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function systemContext(pr) {
  if (!pr) return languageRule() || 'Responda em pt-BR.';
  const extra = config().get('extraContext');
  return [
    `Esta conversa acontece dentro de um painel de PRs do VS Code, sobre a pull request ${pr.url} (${pr.nameWithOwner ?? pr.repo} #${pr.number}: "${pr.title}"), de @${pr.author}, ${pr.head} → ${pr.base}.`,
    'Use gh (gh pr view, gh pr diff, gh pr checks, gh api) para ler a PR. Não comente, aprove nem faça merge no GitHub sem a pessoa pedir explicitamente.',
    'Responda em markdown.',
    VERDICT_RULE,
    findingsRule(),
    languageRule(),
    !pr.path && `O repositório ${pr.nameWithOwner ?? pr.repo} não tem clone neste workspace: leia o código e as regras pelo gh, na branch base.`,
    pr.rules?.text,
    extra && fill(extra, pr),
  ]
    .filter(Boolean)
    .join('\n');
}

module.exports = { ChatManager, ChatSession, turnCost, sameDriveCase };

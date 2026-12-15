const vscode = require('vscode');

const { config, verdictOf } = require('./claude');

const Status = {
  Queued: 'queued',
  Preparing: 'preparing',
  Running: 'running',
  Waiting: 'waiting',
  Done: 'done',
  Failed: 'failed',
  Canceled: 'canceled',
};

class BatchReview {
  constructor({ chats, post, prepare, prompt, openPull, reviews, worktrees }) {
    this.chats = chats;
    this.worktrees = worktrees;
    this.post = post;
    this.prepare = prepare;
    this.prompt = prompt;
    this.openPull = openPull;
    this.reviews = reviews;
    this.items = new Map();
    this.queue = [];
    this.active = 0;
    this.listeners = new Set();
  }

  onChange(listener) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  isActive(url) {
    return [Status.Queued, Status.Preparing, Status.Running, Status.Waiting].includes(this.items.get(url)?.status);
  }

  markSeen(url) {
    const item = this.items.get(url);
    if (item?.status === Status.Done && !item.seen) this.set(url, { seen: true });
  }

  concurrency() {
    return Math.min(4, Math.max(1, Number(config().get('batchConcurrency')) || 2));
  }

  start(prs, command) {
    if (!this.active && !this.queue.length) {
      this.round = new Set();
      this.announced = false;
    }
    for (const pr of prs) {
      const current = this.items.get(pr.url)?.status;
      if (current === Status.Queued || current === Status.Preparing || current === Status.Running || current === Status.Waiting) continue;
      this.items.set(pr.url, { status: Status.Queued, number: pr.number, repo: pr.repo, title: pr.title });
      this.queue.push({ ...pr, command });
      this.round?.add(pr.url);
    }
    this.broadcast();
    this.pump();
  }

  stop() {
    for (const pr of this.queue) this.set(pr.url, { status: Status.Canceled });
    this.queue = [];
    this.broadcast();
  }

  set(url, changes) {
    const item = this.items.get(url);
    if (item) Object.assign(item, changes);
    this.broadcast();
  }

  broadcast() {
    this.post({ type: 'batch', items: Object.fromEntries(this.items) });
    for (const listener of this.listeners) listener(this.items);
  }

  pump() {
    while (this.active < this.concurrency() && this.queue.length) {
      const pr = this.queue.shift();
      this.active++;
      this.runOne(pr)
        .catch((error) => this.set(pr.url, { status: Status.Failed, error: error.message ?? String(error) }))
        .finally(() => {
          this.active--;
          this.pump();
          this.finishIfDone();
        });
    }
  }

  async runOne(ref) {
    this.set(ref.url, { status: Status.Preparing });
    const pr = await this.prepare(ref);
    const session = this.chats.session(ref.url, pr);
    await session.idle();
    const stop = session.listen((event) => {
      if (event.kind === 'permission') this.set(ref.url, { status: Status.Waiting });
      if (event.kind === 'answered') this.set(ref.url, { status: Status.Running });
    });
    let worktree;
    try {
      const { template, note } = await chooseCommand(session, ref);
      worktree = await this.worktree(pr);
      this.set(ref.url, { status: Status.Running, rules: ruleCount(pr.rules), command: template, note: [note, worktree?.error].filter(Boolean).join(' ') || undefined });
      session.lastResult = undefined;
      await session.send(this.prompt(pr, template), { review: true, worktree: worktree?.folder ? worktree : undefined });
      await session.idle();
    } finally {
      stop();
      if (worktree?.folder) {
        await this.worktrees.remove(pr).catch(() => {});
        session.forgetWorktree(worktree.folder);
      }
    }
    const failed = !session.lastResult || session.lastResult.isError;
    const verdict = failed ? undefined : verdictOf(session.lastResult?.text);
    if (!failed) this.reviews?.record(ref.url, { oid: ref.headOid, verdict, cost: session.lastResult?.cost, title: ref.title });
    this.set(ref.url, {
      status: failed ? Status.Failed : Status.Done,
      error: failed ? session.lastResult?.text || 'O Claude parou antes de terminar.' : undefined,
      verdict,
      cost: session.lastResult?.cost,
      ms: session.lastResult?.ms,
      seen: false,
    });
  }

  async worktree(pr) {
    if (!this.worktrees || !pr.path || config().get('reviewInWorktree') === false) return undefined;
    try {
      return await this.worktrees.prepare(pr);
    } catch (error) {
      return { error: `Não consegui montar o worktree da PR (${error.message}); o Claude leu a cópia local.` };
    }
  }

  finishIfDone() {
    if (this.active || this.queue.length) return;
    const round = [...(this.round ?? [])].map((url) => this.items.get(url)).filter(Boolean);
    const finished = round.filter((item) => item.status === Status.Done || item.status === Status.Failed);
    if (!finished.length || this.announced) return;
    this.announced = true;
    const failed = finished.filter((item) => item.status === Status.Failed).length;
    const text = `Revisão em lote concluída: ${finished.length - failed} PR(s) revisada(s)${failed ? `, ${failed} com falha` : ''}. O resultado está no chat de cada PR.`;
    vscode.window.showInformationMessage(text, 'Abrir o painel').then((choice) => {
      if (choice) this.openPull();
    });
  }

  dispose() {
    this.queue = [];
  }
}

async function chooseCommand(session, ref) {
  if (!ref.command) return { template: undefined, note: undefined };
  const name = /^\/([\w:.-]+)/.exec(ref.command)?.[1];
  let commands = [];
  try {
    commands = (await session.info()).commands;
  } catch {
    return { template: ref.command, note: undefined };
  }
  if (!name || commands.some((one) => one.name === name)) return { template: ref.command, note: undefined };
  return { template: undefined, note: `/${name} não existe em ${ref.repo}; usei o comando padrão do repositório.` };
}

function ruleCount(rules) {
  if (!rules) return 0;
  return rules.groups.reduce((sum, group) => sum + group.files.length, 0) + (rules.adrs ? 1 : 0);
}

module.exports = { BatchReview, Status };

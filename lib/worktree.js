const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DAY = 24 * 60 * 60 * 1000;

function git(args, cwd) {
  return new Promise((resolve, reject) =>
    execFile('git', args, { cwd, timeout: 5 * 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr ?? '').trim() || error.message)) : resolve(stdout.trim()),
    ),
  );
}

/** Node's recursive rmSync silently leaves folders with non-ASCII paths on Windows (the user folder often has one). */
function removeFolder(folder) {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  if (!fs.existsSync(folder) || process.platform !== 'win32') return Promise.resolve();
  return new Promise((resolve) => execFile('cmd.exe', ['/d', '/c', 'rmdir', '/s', '/q', folder], { windowsHide: true, timeout: 60_000 }, () => resolve()));
}

function slug(text) {
  return String(text ?? '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

class Worktrees {
  constructor(root) {
    this.root = path.resolve(root);
    this.noHooks = path.join(path.dirname(this.root), 'sem-hooks');
    this.locks = new Map();
  }

  folderFor(pr) {
    return path.join(this.root, slug(`${pr.owner}-${pr.repo}-${pr.number}`));
  }

  inside(folder) {
    const relative = path.relative(this.root, path.resolve(folder));
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  /** Checks out the PR head in a detached worktree of the local clone, without touching the clone's branch or files. */
  prepare(pr) {
    if (!pr.path || !pr.number) return Promise.resolve(undefined);
    return this.serial(pr.path, async () => {
      const folder = this.folderFor(pr);
      const remote = await this.remoteFor(pr);
      await git(['fetch', '--quiet', remote, `pull/${pr.number}/head`], pr.path);
      const sha = await git(['rev-parse', 'FETCH_HEAD^{commit}'], pr.path);
      const quiet = ['-c', 'core.longpaths=true', '-c', `core.hooksPath=${this.noHooks}`, '-c', 'advice.detachedHead=false'];
      if (await this.isWorktree(folder)) {
        await git([...quiet, 'checkout', '--quiet', '--force', '--detach', sha], folder);
        await git(['clean', '-fdxq'], folder);
      } else {
        await this.discard(folder, pr.path);
        fs.mkdirSync(this.root, { recursive: true });
        await git([...quiet, 'worktree', 'add', '--quiet', '--force', '--detach', folder, sha], pr.path);
      }
      const now = new Date();
      fs.utimesSync(folder, now, now);
      return { folder, sha };
    });
  }

  remove(pr) {
    if (!pr.path || !pr.number) return Promise.resolve();
    return this.serial(pr.path, () => this.discard(this.folderFor(pr), pr.path));
  }

  async sweep(maxAge = DAY) {
    let names = [];
    try {
      names = fs.readdirSync(this.root);
    } catch {
      return;
    }
    for (const name of names) {
      const folder = path.join(this.root, name);
      try {
        if (Date.now() - fs.statSync(folder).mtimeMs < maxAge) continue;
        const main = await this.mainRepository(folder);
        await (main ? this.serial(main, () => this.discard(folder, main)) : this.discard(folder));
      } catch {}
    }
  }

  async discard(folder, main) {
    if (!this.inside(folder) || !fs.existsSync(folder)) {
      if (main) await git(['worktree', 'prune'], main).catch(() => {});
      return;
    }
    if (main) await git(['worktree', 'remove', '--force', folder], main).catch(() => {});
    if (fs.existsSync(folder)) await removeFolder(folder);
    if (main) await git(['worktree', 'prune'], main).catch(() => {});
  }

  async isWorktree(folder) {
    try {
      if (!fs.statSync(path.join(folder, '.git')).isFile()) return false;
      return (await git(['rev-parse', '--is-inside-work-tree'], folder)) === 'true';
    } catch {
      return false;
    }
  }

  async mainRepository(folder) {
    try {
      const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], folder);
      const main = path.dirname(path.resolve(common));
      return this.inside(main) ? undefined : main;
    } catch {
      return undefined;
    }
  }

  async remoteFor(pr) {
    const target = `${pr.owner}/${pr.repo}`.toLowerCase();
    const lines = (await git(['remote', '-v'], pr.path)).split('\n');
    const match = lines
      .map((line) => line.split(/\s+/))
      .find(([, url]) => {
        const clean = (url ?? '').toLowerCase().replace(/\/$/, '').replace(/\.git$/, '');
        return clean.endsWith(`/${target}`) || clean.endsWith(`:${target}`);
      });
    return match?.[0] ?? 'origin';
  }

  serial(key, task) {
    const id = path.resolve(key).toLowerCase();
    const run = (this.locks.get(id) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => {});
    this.locks.set(id, tail);
    tail.then(() => this.locks.get(id) === tail && this.locks.delete(id));
    return run;
  }
}

function worktreeRoot(context) {
  return path.join(context.globalStorageUri.fsPath, 'worktrees');
}

module.exports = { Worktrees, worktreeRoot };

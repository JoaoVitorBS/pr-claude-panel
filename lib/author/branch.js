const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const { Worktrees } = require('../worktree');
const { run } = require('../process');
const { stripCoauthors } = require('./conversations');

const MAX_PATCH = 400 * 1024;

function git(args, cwd, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, timeout: 5 * 60_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr ?? '').trim() || (stdout ?? '').trim() || error.message)) : resolve(stdout.replace(/\s+$/, '')),
    );
    if (input !== undefined) child.stdin.end(input);
  });
}

function slug(text) {
  return String(text ?? '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const sameRepo = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

async function canPushTo(nameWithOwner) {
  const answer = await run('gh', ['api', `repos/${nameWithOwner}`, '--jq', '.permissions.push']);
  return answer.trim() === 'true';
}

/**
 * Worktrees checked out ON the PR branch (not detached), in their own root, so the extension can
 * commit and push to the PR. The local branch has its own name: the PR branch is usually checked
 * out in the clone, and git does not check out one branch in two worktrees.
 */
class BranchWorktrees extends Worktrees {
  constructor(root, { canPush = canPushTo } = {}) {
    super(root);
    this.canPush = canPush;
  }

  folderFor(pr) {
    return path.join(this.root, slug(`fix-${pr.owner}-${pr.repo}-${pr.number}`));
  }

  localBranch(pr) {
    return `pr-claude/fix-${pr.number}`;
  }

  headRepo(pr) {
    return pr.headRepo || pr.nameWithOwner || `${pr.owner}/${pr.repo}`;
  }

  /** The remote that points to the repository of the PR branch, or its URL when the clone has none (a fork). */
  async source(pr) {
    const repo = this.headRepo(pr);
    const [owner, name] = repo.split('/');
    if (sameRepo(repo, pr.nameWithOwner ?? `${pr.owner}/${pr.repo}`)) return this.remoteFor({ ...pr, owner, repo: name });
    const lines = (await git(['remote', '-v'], pr.path)).split('\n');
    const target = repo.toLowerCase();
    const match = lines
      .map((line) => line.split(/\s+/))
      .find(([, url]) => {
        const clean = (url ?? '').toLowerCase().replace(/\/$/, '').replace(/\.git$/, '');
        return clean.endsWith(`/${target}`) || clean.endsWith(`:${target}`);
      });
    return match?.[0] ?? `https://github.com/${repo}.git`;
  }

  async assertCanFix(pr) {
    if (!pr.path) throw new Error(`O repositório ${pr.nameWithOwner ?? pr.repo} não tem clone aberto neste VS Code; abra o clone para corrigir por aqui.`);
    if (!pr.head || !pr.number) throw new Error('A PR não informou a branch.');
    const repo = this.headRepo(pr);
    let allowed;
    try {
      allowed = await this.canPush(repo);
    } catch (error) {
      throw new Error(`Não consegui conferir se você pode enviar para ${repo}: ${error.message ?? error}`);
    }
    if (!allowed) {
      const where = sameRepo(repo, pr.nameWithOwner) ? `em ${repo}` : `no fork ${repo}`;
      throw new Error(`Sua conta não tem permissão de push ${where}, onde está a branch ${pr.head}; não dá para corrigir por aqui.`);
    }
  }

  /** Fetches the PR branch and checks it out in the fix worktree; a worktree with changes not yet sent is kept and reported as pending. */
  async prepareBranch(pr) {
    await this.assertCanFix(pr);
    return this.serial(pr.path, async () => {
      const folder = this.folderFor(pr);
      if ((await this.isWorktree(folder)) && (await git(['status', '--porcelain'], folder))) return { folder, pending: true };
      const remote = await this.source(pr);
      await git(['fetch', '--quiet', remote, `refs/heads/${pr.head}`], pr.path);
      const sha = await git(['rev-parse', 'FETCH_HEAD^{commit}'], pr.path);
      await this.discard(folder, pr.path);
      fs.mkdirSync(this.root, { recursive: true });
      const quiet = ['-c', 'core.longpaths=true', '-c', `core.hooksPath=${this.noHooks}`];
      await git([...quiet, 'worktree', 'add', '--quiet', '--force', '-B', this.localBranch(pr), folder, sha], pr.path);
      return { folder, sha, pending: false };
    });
  }

  async changes(pr) {
    const folder = this.folderFor(pr);
    if (!(await this.isWorktree(folder))) return { folder, files: [], stat: '', patch: '', truncated: false };
    await git(['add', '--all'], folder);
    const [names, stat, patch] = await Promise.all([
      git(['diff', '--cached', '--name-only'], folder),
      git(['diff', '--cached', '--stat'], folder),
      git(['-c', 'core.quotepath=false', 'diff', '--cached', '--no-color', '--no-ext-diff'], folder),
    ]);
    return { folder, files: names ? names.split('\n') : [], stat, patch: patch.slice(0, MAX_PATCH), truncated: patch.length > MAX_PATCH };
  }

  /** Commits what is in the fix worktree and pushes it to the PR branch; only a fast-forward goes, never a force push. */
  async commitAndPush(pr, message) {
    const text = stripCoauthors(message);
    if (!text) throw new Error('Escreva a mensagem do commit.');
    await this.assertCanFix(pr);
    return this.serial(pr.path, async () => {
      const folder = this.folderFor(pr);
      if (!(await this.isWorktree(folder))) throw new Error('O worktree da correção não existe mais.');
      await git(['add', '--all'], folder);
      if (!(await git(['diff', '--cached', '--name-only'], folder))) throw new Error('Não há mudança para commitar.');
      await git(['commit', '--quiet', '--file', '-'], folder, `${text}\n`);
      const sha = await git(['rev-parse', 'HEAD'], folder);
      const remote = await this.source(pr);
      await git(['push', '--quiet', remote, `HEAD:refs/heads/${pr.head}`], folder);
      await this.dropFolder(pr, folder);
      return { sha, branch: pr.head };
    });
  }

  removeFix(pr) {
    if (!pr.path) return Promise.resolve();
    return this.serial(pr.path, () => this.dropFolder(pr, this.folderFor(pr)));
  }

  async dropFolder(pr, folder) {
    await this.discard(folder, pr.path);
    await git(['branch', '-D', this.localBranch(pr)], pr.path).catch(() => {});
  }
}

function fixRoot(context) {
  return path.join(context.globalStorageUri.fsPath, 'fix-worktrees');
}

module.exports = { BranchWorktrees, fixRoot, canPushTo };

/**
 * Acompanha as suas PRs a cada consulta de notificações e devolve o que mudou desde a anterior:
 * aprovação ou pedido de mudança recebido, CI que falhou e merge. Também segue branches avulsas
 * (a mesma branch promovida por outro autor, como o PR de promoção aberto por automação) só para o merge.
 * Uma chamada `gh api graphql` por rodada; a primeira rodada só guarda a foto, sem avisar nada.
 */
const proc = require('../process');
const { ReviewKind } = require('./messages');

const STORE_KEY = 'prClaude.connectors.watch';
const MIN_INTERVAL_MS = 60 * 1000;
const MARGIN_MS = 10 * 60 * 1000;
const MAX_PRS = 300;
const MAX_FOLLOWS = 10;
const FOLLOW_MS = 30 * 24 * 60 * 60 * 1000;
const FAILING = ['FAILURE', 'ERROR'];
const OPINIONS = { APPROVED: ReviewKind.Approved, CHANGES_REQUESTED: ReviewKind.ChangesRequested };

const WatchEvent = {
  ReviewReceived: 'reviewReceived',
  CiFailed: 'ciFailed',
  Merged: 'merged',
};

const FIELDS = `... on PullRequest { url number title state mergedAt baseRefName headRefName headRefOid
  repository { name nameWithOwner } author { login }
  latestReviews(first: 20) { nodes { state submittedAt author { login } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`;

function buildQuery(follows) {
  const names = ['mine', ...follows.map((_, index) => `f${index}`)];
  const params = names.map((name) => `$${name}: String!`).join(', ');
  const searches = names.map((name) => `${name}: search(query: $${name}, type: ISSUE, first: ${name === 'mine' ? 30 : 5}) { nodes { ${FIELDS} } }`).join('\n');
  return `query(${params}) {\n${searches}\n}`;
}

function toPr(node) {
  return {
    url: node.url,
    number: node.number,
    title: node.title ?? '',
    repo: node.repository?.name ?? '',
    nameWithOwner: node.repository?.nameWithOwner ?? '',
    author: node.author?.login ?? '',
    state: node.state,
    mergedAt: node.mergedAt,
    base: node.baseRefName,
    head: node.headRefName,
    headOid: node.headRefOid,
    checks: node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? 'NONE',
    reviews: (node.latestReviews?.nodes ?? []).map((one) => ({ login: one.author?.login ?? '', state: one.state, at: one.submittedAt })),
  };
}

function snapshotOf(pr, at) {
  return {
    state: pr.state,
    oid: pr.headOid,
    checks: pr.checks,
    reviews: Object.fromEntries(pr.reviews.map((one) => [one.login, `${one.state}@${one.at}`])),
    at,
  };
}

function after(iso, since) {
  return Date.parse(iso ?? '') > since;
}

/** O que mudou numa PR entre a foto anterior (`prev`, ausente quando a PR é nova na janela) e agora. */
function changes({ pr, prev, since, own }) {
  const events = [];
  if (own) {
    for (const review of pr.reviews) {
      const kind = OPINIONS[review.state];
      if (!kind || !review.login || review.login === pr.author) continue;
      const fresh = prev ? prev.reviews?.[review.login] !== `${review.state}@${review.at}` : after(review.at, since);
      if (fresh) events.push({ type: WatchEvent.ReviewReceived, pr, kind, by: review.login });
    }
    const failedBefore = prev && prev.oid === pr.headOid && FAILING.includes(prev.checks);
    if (pr.state === 'OPEN' && FAILING.includes(pr.checks) && !failedBefore) events.push({ type: WatchEvent.CiFailed, pr });
  }
  const mergedNow = pr.state === 'MERGED' && (prev ? prev.state !== 'MERGED' : after(pr.mergedAt, since));
  if (mergedNow) events.push({ type: WatchEvent.Merged, pr });
  return events;
}

function searchDate(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function newest(prs) {
  return Object.fromEntries(
    Object.entries(prs)
      .sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0))
      .slice(0, MAX_PRS),
  );
}

class PullWatcher {
  constructor({ state, needed }) {
    this.state = state;
    this.needed = needed;
    this.listeners = new Set();
    this.last = 0;
    this.running = false;
    this.error = undefined;
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  stored() {
    return this.state.get(STORE_KEY);
  }

  /** Passa a acompanhar o merge da branch `head` em `nameWithOwner`, até ela entrar numa das `until`. */
  async follow({ nameWithOwner, head, until }) {
    const stored = this.stored() ?? { since: Date.now(), prs: {}, follows: [] };
    const others = (stored.follows ?? []).filter((one) => one.nameWithOwner !== nameWithOwner || one.head !== head);
    const follows = [...others, { nameWithOwner, head, until: until ?? [], at: Date.now() }].slice(-MAX_FOLLOWS);
    await this.state.update(STORE_KEY, { ...stored, follows });
  }

  async check({ force = false } = {}) {
    const now = Date.now();
    if (this.running || (!force && now - this.last < MIN_INTERVAL_MS) || !this.needed()) return [];
    this.running = true;
    this.last = now;
    try {
      const events = await this.round(now);
      this.error = undefined;
      for (const event of events) for (const listener of this.listeners) listener(event);
      return events;
    } catch (error) {
      this.error = error.message ?? String(error);
      return [];
    } finally {
      this.running = false;
    }
  }

  async round(now) {
    const stored = this.stored();
    const since = stored?.since ?? now;
    const follows = (stored?.follows ?? []).filter((one) => now - one.at < FOLLOW_MS);
    const from = searchDate(since - MARGIN_MS);
    const variables = { mine: `is:pr author:@me updated:>=${from} sort:updated-desc` };
    follows.forEach((one, index) => {
      variables[`f${index}`] = `is:pr repo:${one.nameWithOwner} head:${one.head} updated:>=${from}`;
    });
    const data = await this.fetch(buildQuery(follows), variables);

    const prs = { ...(stored?.prs ?? {}) };
    const events = [];
    const seen = new Set();
    const take = (node, own) => {
      if (!node?.url || seen.has(node.url)) return;
      seen.add(node.url);
      const pr = toPr(node);
      if (stored) events.push(...changes({ pr, prev: stored.prs?.[pr.url], since, own }));
      prs[pr.url] = snapshotOf(pr, now);
    };
    for (const node of data.mine?.nodes ?? []) take(node, true);
    follows.forEach((_, index) => {
      for (const node of data[`f${index}`]?.nodes ?? []) take(node, false);
    });

    const arrived = (one) => events.some((event) => event.type === WatchEvent.Merged && event.pr.nameWithOwner === one.nameWithOwner && event.pr.head === one.head && one.until.includes(event.pr.base));
    await this.state.update(STORE_KEY, { since: now, prs: newest(prs), follows: follows.filter((one) => !arrived(one)) });
    return events;
  }

  async fetch(query, variables) {
    const args = ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(variables).flatMap(([name, value]) => ['-f', `${name}=${value}`])];
    const body = JSON.parse(await proc.run('gh', args));
    if (!body.data) throw new Error((body.errors ?? []).map((one) => one.message).join('; ') || 'resposta vazia do GitHub');
    return body.data;
  }
}

module.exports = { PullWatcher, WatchEvent, changes, buildQuery, STORE_KEY };

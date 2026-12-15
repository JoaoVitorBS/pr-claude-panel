const github = require('./github');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const CACHE_MS = 10 * 60 * 1000;
const PAGE = 100;
const MAX_PAGES = 10;
const PERIODS = [7, 30, 90];

const FIELDS = {
  created: 'number title url createdAt isDraft author { login } repository { nameWithOwner } reviews(first: 20) { nodes { submittedAt author { __typename login } } }',
  merged: 'number title url createdAt mergedAt author { login } repository { nameWithOwner }',
  open: `number title url createdAt updatedAt isDraft author { login } repository { nameWithOwner }
    reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login avatarUrl } ... on Team { name } } } }`,
};

const searchQuery = (fields) => `query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: ${PAGE}, after: $after) {
  pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${fields} } } } }`;

const cache = new Map();

function validScope(scope) {
  const value = String(scope ?? '').trim();
  if (!/^(repo:[\w.-]+\/[\w.-]+|org:[\w.-]+)$/.test(value)) throw new Error(`escopo inválido para métricas: ${value || '(vazio)'}; use repo:dono/nome ou org:dono`);
  return value;
}

function isoDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function queries(scope, days, now) {
  const since = isoDay(now - days * DAY);
  return {
    created: `${scope} is:pr created:>=${since}`,
    merged: `${scope} is:pr is:merged merged:>=${since}`,
    open: `${scope} is:pr is:open`,
  };
}

async function searchAll(q, fields, graphql = github.graphql) {
  const nodes = [];
  let after;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { search } = await graphql(searchQuery(fields), { q, after });
    nodes.push(...search.nodes.filter((node) => node.url));
    if (!search.pageInfo.hasNextPage) return { nodes, truncated: false };
    after = search.pageInfo.endCursor;
  }
  return { nodes, truncated: true };
}

function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return undefined;
  const at = (sorted.length - 1) * p;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

function spread(values) {
  return { median: percentile(values, 0.5), p90: percentile(values, 0.9), count: values.filter(Number.isFinite).length };
}

function firstReviewHours(pr) {
  const author = pr.author?.login;
  const stamps = (pr.reviews?.nodes ?? [])
    .filter((one) => one.submittedAt && one.author?.__typename !== 'Bot' && one.author?.login !== author)
    .map((one) => Date.parse(one.submittedAt))
    .filter(Number.isFinite);
  if (!stamps.length) return undefined;
  return (Math.min(...stamps) - Date.parse(pr.createdAt)) / HOUR;
}

function mergeHours(pr) {
  const value = (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / HOUR;
  return Number.isFinite(value) ? value : undefined;
}

function weekStart(ms) {
  const date = new Date(ms);
  const offset = (date.getUTCDay() + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - offset);
}

function mergedByWeek(merged, { since, now }) {
  const buckets = new Map();
  for (let week = weekStart(since); week <= now; week += WEEK) buckets.set(week, 0);
  for (const pr of merged) {
    const at = Date.parse(pr.mergedAt);
    if (!Number.isFinite(at) || at < since) continue;
    const week = weekStart(at);
    if (buckets.has(week)) buckets.set(week, buckets.get(week) + 1);
  }
  return [...buckets].map(([week, count]) => ({ week: isoDay(week), from: isoDay(Math.max(week, since)), partial: week < since || week + WEEK > now, count }));
}

function brief(pr, now) {
  return {
    url: pr.url,
    number: pr.number,
    title: pr.title,
    repo: pr.repository?.nameWithOwner ?? '',
    author: pr.author?.login ?? 'ghost',
    isDraft: Boolean(pr.isDraft),
    idleDays: Math.floor((now - Date.parse(pr.updatedAt)) / DAY),
    ageDays: Math.floor((now - Date.parse(pr.createdAt)) / DAY),
  };
}

function stalePulls(open, { staleDays, now }) {
  return open
    .map((pr) => brief(pr, now))
    .filter((pr) => pr.idleDays >= staleDays)
    .sort((a, b) => b.idleDays - a.idleDays);
}

function pendingByPerson(open, { now }) {
  const people = new Map();
  for (const pr of open) {
    if (pr.isDraft) continue;
    for (const node of pr.reviewRequests?.nodes ?? []) {
      const who = node.requestedReviewer;
      const isTeam = who?.__typename === 'Team';
      const login = isTeam ? who?.name : who?.login;
      if (!login) continue;
      const key = `${isTeam ? 'team' : 'user'}:${login.toLowerCase()}`;
      const entry = people.get(key) ?? { login, avatar: isTeam ? '' : (who.avatarUrl ?? ''), isTeam, count: 0, oldestDays: 0 };
      entry.count += 1;
      entry.oldestDays = Math.max(entry.oldestDays, Math.floor((now - Date.parse(pr.createdAt)) / DAY));
      people.set(key, entry);
    }
  }
  return [...people.values()].sort((a, b) => b.count - a.count || b.oldestDays - a.oldestDays || a.login.localeCompare(b.login));
}

function summarize({ created, merged, open }, { days, staleDays, now }) {
  const since = now - days * DAY;
  const reviewed = created.filter((pr) => !pr.isDraft);
  const firstReview = reviewed.map(firstReviewHours);
  const stale = stalePulls(open, { staleDays, now });
  return {
    firstReview: { ...spread(firstReview), waiting: firstReview.filter((value) => value === undefined).length },
    merge: spread(merged.map(mergeHours)),
    mergedTotal: merged.length,
    mergedByWeek: mergedByWeek(merged, { since, now }),
    openTotal: open.length,
    staleTotal: stale.length,
    stale: stale.slice(0, 15),
    pendingByPerson: pendingByPerson(open, { now }),
  };
}

function normalizeDays(days) {
  const value = Number(days);
  return PERIODS.includes(value) ? value : 30;
}

function normalizeStale(staleDays) {
  const value = Math.floor(Number(staleDays));
  return Number.isFinite(value) && value > 0 ? value : 7;
}

async function fetchRaw(scope, days, now, graphql) {
  const q = queries(scope, days, now);
  const [created, merged, open] = await Promise.all(Object.keys(q).map((key) => searchAll(q[key], FIELDS[key], graphql)));
  return { created: created.nodes, merged: merged.nodes, open: open.nodes, truncated: created.truncated || merged.truncated || open.truncated, queries: q };
}

async function loadMetrics({ scope, days, staleDays, force } = {}, { now = Date.now(), graphql } = {}) {
  const safeScope = validScope(scope);
  const period = normalizeDays(days);
  const idle = normalizeStale(staleDays);
  const key = `${safeScope}|${period}`;
  let entry = cache.get(key);
  const cached = Boolean(entry && !force && now - entry.at < CACHE_MS);
  if (!cached) {
    entry = { at: now, raw: await fetchRaw(safeScope, period, now, graphql) };
    cache.set(key, entry);
  }
  return {
    scope: safeScope,
    days: period,
    staleDays: idle,
    fetchedAt: entry.at,
    cached,
    truncated: entry.raw.truncated,
    queries: entry.raw.queries,
    ...summarize(entry.raw, { days: period, staleDays: idle, now }),
  };
}

function clearCache() {
  cache.clear();
}

module.exports = { loadMetrics, clearCache, summarize, percentile, firstReviewHours, mergeHours, mergedByWeek, pendingByPerson, stalePulls, weekStart, queries, validScope, searchAll, CACHE_MS, PERIODS };

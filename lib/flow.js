const { run } = require('./process');

const DAY_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_TTL_MS = 60 * 1000;
const MERGED_LIMIT = 100;
const OPEN_LIMIT = 200;
const COMPARE_CHUNK = 40;

const Warning = {
  NoDemand: 'noDemand',
  WrongBase: 'wrongBase',
  OrphanPassage: 'orphanPassage',
  Stale: 'stale',
};

const OPEN_FIELDS = 'number,title,url,headRefName,baseRefName,headRefOid,createdAt,updatedAt,labels,author,isDraft';
const MERGED_FIELDS = 'number,title,url,headRefName,baseRefName,headRefOid,createdAt,mergedAt,labels,author';
const REASON_HEADER = /motivo|reason|por ?qu|why/i;
const HINT_HEADER = /resolver|como|how|fix/i;

const cache = new Map();

function flowSettings() {
  return require('vscode').workspace.getConfiguration('prClaude').get('flow') ?? {};
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function merge({ base, override }) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) out[key] = isObject(value) && isObject(base?.[key]) ? { ...base[key], ...value } : value;
  return out;
}

function compile({ source, errors, where }) {
  if (!source) return undefined;
  try {
    return new RegExp(source, 'i');
  } catch (error) {
    errors.push(`${where}: expressão inválida (${error.message})`);
    return undefined;
  }
}

function list(value) {
  if (value === undefined || value === null || value === '') return [];
  return Array.isArray(value) ? value : [value];
}

function normalize(raw) {
  const errors = [];
  const stages = list(raw.stages).map(String).filter(Boolean);
  if (stages.length < 2) return undefined;
  const acceptance = raw.acceptance ?? {};
  const release = raw.release ?? {};
  return {
    stages,
    production: stages[stages.length - 1],
    acceptance: {
      stage: acceptance.stage || stages[stages.length - 2],
      label: acceptance.label || undefined,
      check: acceptance.check || undefined,
      approved: acceptance.approved === true,
      per: acceptance.per === 'demand' ? 'demand' : 'branch',
    },
    release: {
      branch: compile({ source: release.branch, errors, where: 'release.branch' }),
      guardCheck: release.guardCheck || undefined,
      excludedSection: compile({ source: release.excludedSection, errors, where: 'release.excludedSection' }),
    },
    demand: compile({ source: raw.demand, errors, where: 'demand' }),
    exempt: compile({ source: raw.exempt, errors, where: 'exempt' }),
    passage: list(raw.passage)
      .map((one, index) => {
        const entry = typeof one === 'string' ? { pattern: one } : (one ?? {});
        const regex = compile({ source: entry.pattern, errors, where: `passage[${index}]` });
        return regex && { regex, requireWorkPr: entry.requireWorkPr !== false };
      })
      .filter(Boolean),
    bases: list(raw.bases)
      .map((one, index) => {
        const regex = compile({ source: one?.branch, errors, where: `bases[${index}]` });
        return regex && { regex, to: list(one.to).map(String) };
      })
      .filter(Boolean),
    staleDays: Math.max(0, Number(raw.staleDays) || 0),
    windowDays: Math.max(0, Number(raw.windowDays) || 0),
    errors,
  };
}

function repoKeys(settings) {
  return Object.keys(isObject(settings?.repos) ? settings.repos : {});
}

function profileFor({ settings, nameWithOwner }) {
  const key = repoKeys(settings).find((one) => one.toLowerCase() === String(nameWithOwner ?? '').toLowerCase());
  if (!key) return undefined;
  return normalize(merge({ base: isObject(settings.defaults) ? settings.defaults : {}, override: isObject(settings.repos[key]) ? settings.repos[key] : {} }));
}

function configuredRepos(settings) {
  return repoKeys(settings).filter((nameWithOwner) => profileFor({ settings, nameWithOwner }));
}

function demandOf({ profile, text }) {
  if (!profile?.demand) return undefined;
  const match = profile.demand.exec(String(text ?? ''));
  return match ? match[0].toUpperCase() : undefined;
}

function demandKey(code) {
  return code ? code.replace(/[^A-Z0-9]+/g, '') : undefined;
}

function isExempt({ profile, branch }) {
  return Boolean(profile.exempt?.test(branch ?? ''));
}

function passageOf({ profile, branch }) {
  for (const entry of profile.passage) {
    const match = entry.regex.exec(branch ?? '');
    if (match) return { work: match.groups?.work, requireWorkPr: entry.requireWorkPr };
  }
  return undefined;
}

function daysSince({ iso, now }) {
  const at = Date.parse(iso ?? '');
  return Number.isNaN(at) ? 0 : Math.floor((now - at) / DAY_MS);
}

function hasWorkPr({ pr, profile, passage, snapshot }) {
  const demand = demandKey(demandOf({ profile, text: pr.head }));
  const candidates = [...snapshot.open, ...(snapshot.merged[pr.base] ?? [])];
  return candidates.some((other) => {
    if (other.url === pr.url || other.base !== pr.base || passageOf({ profile, branch: other.head })) return false;
    if (passage.work) return other.head === passage.work;
    return Boolean(demand) && demandKey(demandOf({ profile, text: other.head })) === demand;
  });
}

function warnings({ pr, profile, snapshot, now = Date.now() }) {
  if (!profile || !profile.stages.includes(pr.base)) return [];
  const out = [];
  const exempt = isExempt({ profile, branch: pr.head });
  const passage = passageOf({ profile, branch: pr.head });
  if (!exempt && profile.demand && !demandOf({ profile, text: pr.head })) {
    out.push({ kind: Warning.NoDemand, text: 'sem demanda', detail: `A branch ${pr.head} não cita o código da demanda.` });
  }
  const rule = profile.bases.find((one) => one.regex.test(pr.head));
  if (rule && rule.to.length && !rule.to.includes(pr.base)) {
    out.push({ kind: Warning.WrongBase, text: 'base errada', detail: `Uma branch como ${pr.head} vai para ${rule.to.join(' ou ')}, não para ${pr.base}.` });
  }
  if (passage?.requireWorkPr && snapshot && !hasWorkPr({ pr, profile, passage, snapshot })) {
    const target = passage.work ?? 'da mesma demanda';
    out.push({ kind: Warning.OrphanPassage, text: 'passagem sem PR de trabalho', detail: `Branch de passagem para ${pr.base} sem a PR da branch de trabalho (${target}) para ${pr.base}, aberta ou mergeada.` });
  }
  const open = !pr.state || pr.state === 'OPEN';
  const days = daysSince({ iso: pr.createdAt, now });
  if (open && profile.staleDays && days >= profile.staleDays) {
    out.push({ kind: Warning.Stale, text: `parada há ${days} d`, detail: `Aberta para ${pr.base} há ${days} dias, sem chegar à etapa seguinte.` });
  }
  return out;
}

function toItem(raw) {
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    head: raw.headRefName,
    base: raw.baseRefName,
    headOid: raw.headRefOid,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    mergedAt: raw.mergedAt,
    labels: (raw.labels ?? []).map((one) => one.name),
    author: raw.author?.login ?? 'ghost',
    isDraft: raw.isDraft,
    review: raw.reviewDecision,
    checks: (raw.statusCheckRollup ?? []).map((one) => ({ name: one.name ?? one.context, state: one.conclusion ?? one.state })),
  };
}

async function ghList({ nameWithOwner, args, fields }) {
  const out = await run('gh', ['pr', 'list', '-R', nameWithOwner, ...args, '--json', fields]);
  return JSON.parse(out || '[]').map(toItem);
}

function mergedFields(profile) {
  const extra = [profile.acceptance.approved && 'reviewDecision', profile.acceptance.check && 'statusCheckRollup'].filter(Boolean);
  return [MERGED_FIELDS, ...extra].join(',');
}

async function loadSnapshot({ nameWithOwner, profile, force }) {
  const key = nameWithOwner.toLowerCase();
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < SNAPSHOT_TTL_MS) return hit.promise;
  const promise = (async () => {
    const stages = profile.stages.slice(0, -1);
    const [open, ...merged] = await Promise.all([
      ghList({ nameWithOwner, args: ['--state', 'open', '--limit', String(OPEN_LIMIT)], fields: OPEN_FIELDS }),
      ...stages.map((stage) => ghList({ nameWithOwner, args: ['--state', 'merged', '--base', stage, '--limit', String(MERGED_LIMIT)], fields: mergedFields(profile) })),
    ]);
    return { open, merged: Object.fromEntries(stages.map((stage, index) => [stage, merged[index]])) };
  })();
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.delete(key));
  return promise;
}

function clearCache() {
  cache.clear();
}

async function graphql({ query, nameWithOwner }) {
  const [owner, name] = nameWithOwner.split('/');
  const out = await run('gh', ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]);
  const body = JSON.parse(out);
  if (!body.data) throw new Error((body.errors ?? []).map((one) => one.message).join('; ') || 'resposta vazia do GitHub');
  return body.data.repository ?? {};
}

function chunks(items, size) {
  const out = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

const CONTAINED = ['BEHIND', 'IDENTICAL'];

/** Asks GitHub whether each commit is already in each branch; the answer is keyed `${base}...${sha}`. */
async function containment({ nameWithOwner, pairs }) {
  const unique = [...new Map(pairs.filter((one) => one.base && one.sha).map((one) => [`${one.base}...${one.sha}`, one])).values()];
  const result = new Map();
  for (const part of chunks(unique, COMPARE_CHUNK)) {
    const bases = [...new Set(part.map((one) => one.base))];
    const body = bases
      .map((base, b) => {
        const fields = part
          .map((one, index) => (one.base === base ? `c${index}: compare(headRef: ${JSON.stringify(one.sha)}) { status }` : ''))
          .filter(Boolean)
          .join(' ');
        return `r${b}: ref(qualifiedName: ${JSON.stringify(`refs/heads/${base}`)}) { ${fields} }`;
      })
      .join(' ');
    const data = await graphql({ query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${body} } }`, nameWithOwner });
    part.forEach((one, index) => {
      const ref = data[`r${bases.indexOf(one.base)}`];
      result.set(`${one.base}...${one.sha}`, CONTAINED.includes(ref?.[`c${index}`]?.status));
    });
  }
  return result;
}

/** First parent of each merge commit: a passage branch's merge carries the work item as its first parent. */
async function firstParents({ nameWithOwner, shas }) {
  const unique = [...new Set(shas.filter(Boolean))];
  const result = new Map();
  for (const part of chunks(unique, COMPARE_CHUNK)) {
    const body = part.map((sha, index) => `p${index}: object(oid: ${JSON.stringify(sha)}) { ... on Commit { parents(first: 2) { nodes { oid } } } }`).join(' ');
    const data = await graphql({ query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${body} } }`, nameWithOwner });
    part.forEach((sha, index) => {
      const parents = data[`p${index}`]?.parents?.nodes ?? [];
      if (parents.length === 2) result.set(sha, parents[0].oid);
    });
  }
  return result;
}

function isAccepted({ profile, item }) {
  const rule = profile.acceptance;
  if (!rule.label && !rule.check && !rule.approved) return true;
  if (rule.label && !item.labels.includes(rule.label)) return false;
  if (rule.check && !item.checks.some((one) => one.name === rule.check && one.state === 'SUCCESS')) return false;
  if (rule.approved && item.review !== 'APPROVED') return false;
  return true;
}

function acceptanceText(profile) {
  const rule = profile.acceptance;
  return [rule.label && `label ${rule.label}`, rule.check && `check ${rule.check} verde`, rule.approved && 'aprovação'].filter(Boolean).join(' + ');
}

function inWindow({ profile, item, now }) {
  return !profile.windowDays || daysSince({ iso: item.mergedAt, now }) <= profile.windowDays;
}

function latestBy({ items, key }) {
  const out = new Map();
  for (const item of items) {
    const id = key(item);
    const seen = out.get(id);
    if (!seen || Date.parse(item.mergedAt) > Date.parse(seen.mergedAt)) out.set(id, item);
  }
  return [...out.values()];
}

function decorate({ profile, item, now }) {
  const days = daysSince({ iso: item.mergedAt ?? item.createdAt, now });
  return { ...item, demand: demandOf({ profile, text: `${item.head} ${item.title}` }), days, stale: Boolean(profile.staleDays) && days >= profile.staleDays };
}

function groupByDemand(items) {
  const groups = new Map();
  const sorted = [...items].sort((a, b) => Date.parse(b.mergedAt ?? b.createdAt) - Date.parse(a.mergedAt ?? a.createdAt));
  for (const item of sorted) {
    const id = demandKey(item.demand) ?? '';
    if (!groups.has(id)) groups.set(id, { demand: item.demand, items: [] });
    groups.get(id).items.push(item);
  }
  return [...groups.values()];
}

function tableCells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function listRow(line) {
  const text = line.replace(/^\s*[-*]\s+/, '').trim();
  const reason = /\)\s*:\s*(.+)$/.exec(text) ?? /:\s+(.+)$/.exec(text);
  return { numbers: [...text.matchAll(/#(\d+)/g)].map((match) => Number(match[1])), branch: /`([^`]+)`/.exec(text)?.[1], reason: reason?.[1] ?? text, hint: undefined };
}

/** Reads the release PR body: the table rows or list items under the heading that names what was left out. */
function parseExcluded({ body, section }) {
  if (!section) return [];
  const lines = String(body ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{1,6}\s/.test(line) && section.test(line));
  if (start < 0) return [];
  const rows = [];
  let header;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    if (/^\s*[-*]\s+\S/.test(line)) {
      rows.push(listRow(line));
      continue;
    }
    if (!line.trim().startsWith('|')) continue;
    const cells = tableCells(line);
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    if (!header) {
      header = cells;
      continue;
    }
    const at = (pattern) => {
      const index = header.findIndex((one) => pattern.test(one));
      return index >= 0 ? cells[index] : undefined;
    };
    rows.push({
      numbers: [...line.matchAll(/#(\d+)/g)].map((match) => Number(match[1])),
      branch: /`([^`]+)`/.exec(line)?.[1],
      reason: at(REASON_HEADER) ?? cells.join(' · '),
      hint: at(HINT_HEADER),
    });
  }
  return rows;
}

function rowFor({ rows, item }) {
  return rows.find((row) => row.numbers.includes(item.number) || (row.branch && row.branch === item.head));
}

function findRelease({ profile, snapshot }) {
  if (!profile.release.branch) return undefined;
  return snapshot.open
    .filter((pr) => pr.base === profile.production && profile.release.branch.test(pr.head))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
}

async function loadRelease({ nameWithOwner, pr }) {
  const view = JSON.parse(await run('gh', ['pr', 'view', pr.url, '--json', 'body,statusCheckRollup,mergeable']));
  const checks = (view.statusCheckRollup ?? []).map((one) => ({
    name: one.name ?? one.context,
    state: one.status && one.status !== 'COMPLETED' ? 'PENDING' : (one.conclusion ?? one.state),
    url: one.detailsUrl ?? one.targetUrl,
  }));
  return { ...pr, nameWithOwner, body: view.body ?? '', checks, mergeable: view.mergeable };
}

function guardOf({ profile, release }) {
  const failed = release.checks.filter((one) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(one.state));
  const guard = profile.release.guardCheck ? release.checks.filter((one) => one.name === profile.release.guardCheck).pop() : undefined;
  return { guard: guard && { name: guard.name, state: guard.state, url: guard.url }, failing: failed.map((one) => ({ name: one.name, url: one.url })) };
}

/** Items of the acceptance stage: the latest PR of each branch (or demand), with the commit that ships. */
async function acceptanceItems({ nameWithOwner, profile, snapshot, now }) {
  const merged = (snapshot.merged[profile.acceptance.stage] ?? []).filter((item) => inWindow({ profile, item, now }) && !isExempt({ profile, branch: item.head }));
  const passages = merged.map((item) => ({ item, passage: passageOf({ profile, branch: item.head }) }));
  const parents = await firstParents({ nameWithOwner, shas: passages.filter((one) => one.passage?.work).map((one) => one.item.headOid) });
  const items = passages
    .filter(({ passage }) => !passage || passage.work)
    .map(({ item, passage }) => ({ ...item, branch: passage?.work ?? item.head, sha: (passage?.work && parents.get(item.headOid)) || item.headOid }));
  const key = (item) => (profile.acceptance.per === 'demand' ? (demandKey(demandOf({ profile, text: item.branch })) ?? item.branch) : item.branch);
  return latestBy({ items, key });
}

async function promotion({ nameWithOwner, profile, force, now = Date.now() }) {
  const snapshot = await loadSnapshot({ nameWithOwner, profile, force });
  const accIndex = Math.max(0, profile.stages.indexOf(profile.acceptance.stage));
  const transitions = profile.stages.slice(0, accIndex).map((from, index) => ({ from, to: profile.stages[index + 1] }));
  const pendingByStep = transitions.map(({ from }) =>
    latestBy({
      items: (snapshot.merged[from] ?? []).filter((item) => inWindow({ profile, item, now }) && !isExempt({ profile, branch: item.head }) && !passageOf({ profile, branch: item.head })),
      key: (item) => item.head,
    }),
  );
  const accepting = await acceptanceItems({ nameWithOwner, profile, snapshot, now });
  const releasePr = findRelease({ profile, snapshot });
  const pairs = [
    ...transitions.flatMap(({ to }, index) => pendingByStep[index].map((item) => ({ base: to, sha: item.headOid }))),
    ...accepting.map((item) => ({ base: profile.production, sha: item.sha })),
    ...(releasePr ? accepting.map((item) => ({ base: releasePr.head, sha: item.sha })) : []),
  ];
  const [contained, release] = await Promise.all([containment({ nameWithOwner, pairs }), releasePr ? loadRelease({ nameWithOwner, pr: releasePr }) : undefined]);
  const has = (base, sha) => contained.get(`${base}...${sha}`) === true;

  const steps = transitions.map(({ from, to }, index) => ({
    from,
    to,
    groups: groupByDemand(pendingByStep[index].filter((item) => !has(to, item.headOid)).map((item) => decorate({ profile, item, now }))),
  }));

  const live = accepting.filter((item) => !has(profile.production, item.sha)).map((item) => ({ ...decorate({ profile, item, now }), accepted: isAccepted({ profile, item }) }));
  const rows = release ? parseExcluded({ body: release.body, section: profile.release.excludedSection }) : [];
  const included = live.filter((item) => release && has(release.head, item.sha));
  const outside = live.filter((item) => !included.includes(item));
  const excluded = outside
    .filter((item) => item.accepted && release)
    .map((item) => {
      const row = rowFor({ rows, item });
      return { ...item, reason: row?.reason ?? 'aceito, mas fora do pacote', hint: row?.hint };
    });

  return {
    repo: nameWithOwner,
    stages: profile.stages,
    production: profile.production,
    acceptanceStage: profile.acceptance.stage,
    acceptance: acceptanceText(profile),
    staleDays: profile.staleDays,
    windowDays: profile.windowDays,
    errors: profile.errors,
    steps,
    awaiting: groupByDemand(outside.filter((item) => !item.accepted)),
    ready: release ? [] : groupByDemand(outside.filter((item) => item.accepted)),
    release: release && {
      url: release.url,
      number: release.number,
      title: release.title,
      head: release.head,
      createdAt: release.createdAt,
      mergeable: release.mergeable,
      ...guardOf({ profile, release }),
      included: groupByDemand(included.filter((item) => item.accepted)),
      unaccepted: groupByDemand(included.filter((item) => !item.accepted)),
      excluded: groupByDemand(excluded),
      orphanRows: rows.filter((row) => !excluded.some((item) => rowFor({ rows: [row], item }))),
    },
    fetchedAt: now,
  };
}

function releaseRef(pr) {
  return pr && { url: pr.url, number: pr.number, title: pr.title, head: pr.head };
}

/** Flags every PR of a configured repository and tells the panel which release PR is open in each. */
async function annotate({ post, items }) {
  const settings = flowSettings();
  const byRepo = new Map();
  for (const pr of items ?? []) {
    const profile = profileFor({ settings, nameWithOwner: pr.nameWithOwner });
    if (!profile) continue;
    if (!byRepo.has(pr.nameWithOwner)) byRepo.set(pr.nameWithOwner, { profile, prs: [] });
    byRepo.get(pr.nameWithOwner).prs.push(pr);
  }
  if (!byRepo.size) return;
  const found = {};
  const releases = {};
  await Promise.all(
    [...byRepo].map(async ([nameWithOwner, { profile, prs }]) => {
      const snapshot = await loadSnapshot({ nameWithOwner, profile }).catch(() => undefined);
      releases[nameWithOwner] = snapshot ? (releaseRef(findRelease({ profile, snapshot })) ?? null) : undefined;
      for (const pr of prs) found[pr.url] = warnings({ pr, profile, snapshot });
    }),
  );
  post({ type: 'flowWarnings', warnings: found, releases });
}

/** Answers the panel: the configured repositories and, when one is asked, its promotion view. */
async function request({ nameWithOwner, force }) {
  const settings = flowSettings();
  const repos = configuredRepos(settings);
  if (!nameWithOwner) return { repos };
  const profile = profileFor({ settings, nameWithOwner });
  if (!profile) throw new Error(`${nameWithOwner} não está em prClaude.flow.repos`);
  return { repos, view: await promotion({ nameWithOwner, profile, force }) };
}

module.exports = {
  Warning,
  profileFor,
  configuredRepos,
  demandOf,
  passageOf,
  warnings,
  parseExcluded,
  containment,
  loadSnapshot,
  clearCache,
  promotion,
  annotate,
  request,
};

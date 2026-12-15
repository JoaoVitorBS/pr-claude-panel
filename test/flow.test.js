const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./fake-vscode');
const { stubRun } = require('./helpers');

const proc = stubRun();
const flow = require('../lib/flow');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2030-03-20T12:00:00Z');
const REPO = 'acme/shop';

const SETTINGS = {
  defaults: {
    stages: ['dev', 'staging', 'prod'],
    acceptance: { label: 'accepted' },
    release: { branch: '^release/', guardCheck: 'Gate', excludedSection: 'left out' },
    demand: 'TKT-?\\d+',
    exempt: '^(hotfix|backmerge|release)/',
    passage: [{ pattern: '(?<work>.+)-sync-staging$' }, { pattern: '^fix/TKT-\\d+-clash-' }],
    bases: [
      { branch: '^(hotfix|release)/', to: ['prod'] },
      { branch: '^(feat|fix|chore)/', to: ['dev', 'staging'] },
    ],
    staleDays: 5,
  },
  repos: { [REPO]: {}, 'acme/other': { stages: ['main'] } },
};

function profile(overrides) {
  return flow.profileFor({ settings: { ...SETTINGS, repos: { [REPO]: overrides ?? {} } }, nameWithOwner: REPO });
}

function daysAgo(days) {
  return new Date(NOW - days * DAY).toISOString();
}

function pr(overrides = {}) {
  return { url: `https://github.com/${REPO}/pull/${overrides.number ?? 1}`, number: 1, nameWithOwner: REPO, state: 'OPEN', createdAt: daysAgo(1), ...overrides };
}

function raw({ number, head, base, sha, mergedAt, createdAt, labels = [], title }) {
  return {
    number,
    title: title ?? `PR ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    headRefName: head,
    baseRefName: base,
    headRefOid: sha ?? `sha${number}`,
    createdAt: createdAt ?? mergedAt ?? daysAgo(1),
    mergedAt,
    labels: labels.map((name) => ({ name })),
    author: { login: 'dev' },
  };
}

test('profileFor: só repositório listado, defaults mesclados por chave e regex inválida reportada', () => {
  assert.equal(flow.profileFor({ settings: SETTINGS, nameWithOwner: 'acme/unknown' }), undefined);
  assert.equal(flow.profileFor({ settings: {}, nameWithOwner: REPO }), undefined);
  assert.equal(flow.profileFor({ settings: SETTINGS, nameWithOwner: 'acme/other' }), undefined, 'uma etapa só não forma fluxo');

  const one = flow.profileFor({ settings: SETTINGS, nameWithOwner: 'ACME/Shop' });
  assert.deepEqual(one.stages, ['dev', 'staging', 'prod']);
  assert.equal(one.production, 'prod');
  assert.equal(one.acceptance.stage, 'staging', 'etapa de aceite padrão é a penúltima');
  assert.equal(one.acceptance.label, 'accepted');

  const merged = profile({ acceptance: { per: 'demand' }, demand: '([' });
  assert.equal(merged.acceptance.label, 'accepted', 'objeto aninhado é mesclado, não trocado');
  assert.equal(merged.acceptance.per, 'demand');
  assert.equal(merged.demand, undefined);
  assert.match(merged.errors[0], /^demand: expressão inválida/);

  assert.deepEqual(flow.configuredRepos(SETTINGS), [REPO]);
});

test('warnings: sem demanda, base errada e parada; isenta e fora das etapas ficam quietas', () => {
  const p = profile();
  const kinds = (one) => flow.warnings({ pr: one, profile: p, now: NOW }).map((w) => w.kind);

  assert.deepEqual(kinds(pr({ head: 'feat/TKT-12-login', base: 'dev' })), []);
  assert.deepEqual(kinds(pr({ head: 'feat/login', base: 'dev' })), [flow.Warning.NoDemand]);
  assert.deepEqual(kinds(pr({ head: 'feat/TKT-12-login', base: 'prod' })), [flow.Warning.WrongBase]);
  assert.deepEqual(kinds(pr({ head: 'hotfix/token', base: 'staging' })), [flow.Warning.WrongBase], 'hotfix isento de demanda, mas não de base');
  assert.deepEqual(kinds(pr({ head: 'release/2030-03-01', base: 'prod' })), []);
  assert.deepEqual(kinds(pr({ head: 'task/TKT-3-api', base: 'feat/TKT-1-epic' })), [], 'PR para uma base que não é etapa está fora do fluxo');

  const stale = flow.warnings({ pr: pr({ head: 'feat/TKT-12-login', base: 'dev', createdAt: daysAgo(9) }), profile: p, now: NOW });
  assert.equal(stale[0].kind, flow.Warning.Stale);
  assert.equal(stale[0].text, 'parada há 9 d');
  assert.deepEqual(kinds(pr({ head: 'feat/TKT-12-login', base: 'dev', createdAt: daysAgo(9), state: 'MERGED' })), [], 'só PR aberta fica parada');
  assert.deepEqual(flow.warnings({ pr: pr({ head: 'feat/x', base: 'dev' }), profile: profile({ demand: '' }), now: NOW }), [], 'sem demand configurada, não cobra o código');
});

test('warnings: passagem sem a PR de trabalho, pelo grupo work ou pela demanda', () => {
  const p = profile();
  const snapshot = { open: [], merged: { dev: [], staging: [] } };
  const passage = pr({ number: 7, head: 'feat/TKT-5-cart-sync-staging', base: 'staging' });
  const orphan = (snap) => flow.warnings({ pr: passage, profile: p, snapshot: snap, now: NOW }).some((w) => w.kind === flow.Warning.OrphanPassage);

  assert.equal(orphan(snapshot), true);
  assert.equal(orphan({ ...snapshot, open: [{ url: 'u8', head: 'feat/TKT-5-cart', base: 'staging' }] }), false);
  assert.equal(orphan({ ...snapshot, merged: { staging: [{ url: 'u9', head: 'feat/TKT-5-cart', base: 'staging' }] } }), false, 'PR de trabalho já mergeada conta');
  assert.equal(orphan({ ...snapshot, open: [{ url: 'u8', head: 'feat/TKT-5-cart', base: 'dev' }] }), true, 'precisa ser para a mesma base');
  assert.equal(flow.warnings({ pr: passage, profile: p, now: NOW }).length, 0, 'sem snapshot não acusa');

  const byDemand = pr({ number: 8, head: 'fix/TKT-6-clash-dev-wiki', base: 'dev' });
  const check = (open) => flow.warnings({ pr: byDemand, profile: p, snapshot: { open, merged: {} }, now: NOW }).map((w) => w.kind);
  assert.deepEqual(check([]), [flow.Warning.OrphanPassage]);
  assert.deepEqual(check([{ url: 'x', head: 'feat/TKT-6-wiki', base: 'dev' }]), []);
  assert.deepEqual(check([{ url: 'x', head: 'feat/TKT-60-wiki', base: 'dev' }]), [flow.Warning.OrphanPassage], 'outra demanda não conta');

  const relaxed = profile({ passage: [{ pattern: '(?<work>.+)-sync-staging$', requireWorkPr: false }] });
  assert.equal(flow.warnings({ pr: passage, profile: relaxed, snapshot, now: NOW }).length, 0);
});

test('parseExcluded lê motivo e como resolver da tabela da seção', () => {
  const body = [
    '## Release `release/2030-03-18`',
    '### In',
    '| Ticket | Branch | PR |',
    '|---|---|---|',
    '| TKT-1 | `feat/TKT-1-a` | #11 |',
    '### Accepted but left out',
    '',
    '| Ticket | Branch | PR | Reason | How to fix |',
    '|---|---|---|---|---|',
    '| TKT-2 | `feat/TKT-2-b` | #12 | conflicts with the package in `a.ts` | merge the package and promote again |',
    '### Waiting',
    '| TKT-3 | `feat/TKT-3-c` | #13 |',
  ].join('\n');
  const rows = flow.parseExcluded({ body, section: /left out/i });
  assert.deepEqual(rows, [{ numbers: [12], branch: 'feat/TKT-2-b', reason: 'conflicts with the package in `a.ts`', hint: 'merge the package and promote again' }]);
  assert.deepEqual(flow.parseExcluded({ body, section: undefined }), []);

  const list = ['### Accepted, left out', '', '- TKT-4 TKT-5 `feat/TKT-4-d` (#14): carries a merge of dev', '- loose note without colon'].join('\n');
  assert.deepEqual(flow.parseExcluded({ body: list, section: /left out/i }), [
    { numbers: [14], branch: 'feat/TKT-4-d', reason: 'carries a merge of dev', hint: undefined },
    { numbers: [], branch: undefined, reason: 'loose note without colon', hint: undefined },
  ]);
  assert.deepEqual(flow.parseExcluded({ body: 'nada', section: /left out/i }), []);
});

function answerGraphql(query, { contained, parents }) {
  const data = {};
  for (const segment of query.split(/(?=r\d+: ref\()/).slice(1)) {
    const [, alias, base] = /^(r\d+): ref\(qualifiedName: "refs\/heads\/([^"]+)"\)/.exec(segment);
    data[alias] = {};
    for (const [, field, sha] of segment.matchAll(/(c\d+): compare\(headRef: "([^"]+)"\)/g)) {
      data[alias][field] = { status: contained.has(`${base}...${sha}`) ? 'BEHIND' : 'DIVERGED' };
    }
  }
  for (const [, field, sha] of query.matchAll(/(p\d+): object\(oid: "([^"]+)"\)/g)) {
    data[field] = { parents: { nodes: (parents[sha] ?? [sha + '^']).map((oid) => ({ oid })) } };
  }
  return JSON.stringify({ data: { repository: data } });
}

function fakeGitHub({ open, merged, contained, parents = {}, release }) {
  proc.handle(async (command, args) => {
    assert.equal(command, 'gh');
    if (args[0] === 'pr' && args[1] === 'list') {
      const state = args[args.indexOf('--state') + 1];
      if (state === 'open') return JSON.stringify(open);
      return JSON.stringify(merged[args[args.indexOf('--base') + 1]] ?? []);
    }
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(release);
    if (args[0] === 'api' && args[1] === 'graphql') return answerGraphql(args.find((one) => one.startsWith('query=')).slice(6), { contained: new Set(contained), parents });
    throw new Error(`chamada inesperada: ${args.join(' ')}`);
  });
}

const RELEASE_BODY = ['### Accepted but left out', '| Ticket | Branch | PR | Reason |', '|---|---|---|---|', '| TKT-24 | `feat/TKT-24-out` | #24 | carries an unaccepted ticket |'].join('\n');

function scenario() {
  return {
    open: [
      raw({ number: 90, head: 'release/2030-03-18', base: 'prod', createdAt: daysAgo(2) }),
      raw({ number: 91, head: 'feat/TKT-30-new', base: 'dev' }),
    ],
    merged: {
      dev: [
        raw({ number: 10, head: 'feat/TKT-10-pending', base: 'dev', mergedAt: daysAgo(8) }),
        raw({ number: 11, head: 'feat/TKT-11-promoted', base: 'dev', mergedAt: daysAgo(3) }),
        raw({ number: 12, head: 'hotfix/oops', base: 'dev', mergedAt: daysAgo(1) }),
        raw({ number: 13, head: 'feat/TKT-13-a-sync-staging', base: 'dev', mergedAt: daysAgo(1) }),
      ],
      staging: [
        raw({ number: 20, head: 'feat/TKT-20-in', base: 'staging', mergedAt: daysAgo(4), labels: ['accepted'] }),
        raw({ number: 21, head: 'feat/TKT-21-wait', base: 'staging', mergedAt: daysAgo(6) }),
        raw({ number: 22, head: 'feat/TKT-22-again', base: 'staging', mergedAt: daysAgo(9), labels: ['accepted'] }),
        raw({ number: 23, head: 'feat/TKT-22-again', base: 'staging', mergedAt: daysAgo(2) }),
        raw({ number: 24, head: 'feat/TKT-24-out', base: 'staging', mergedAt: daysAgo(3), labels: ['accepted'] }),
        raw({ number: 25, head: 'feat/TKT-25-shipped', base: 'staging', mergedAt: daysAgo(20), labels: ['accepted'] }),
        raw({ number: 26, head: 'feat/TKT-26-hitch', base: 'staging', mergedAt: daysAgo(2) }),
        raw({ number: 27, head: 'feat/TKT-27-c-sync-staging', base: 'staging', mergedAt: daysAgo(1), labels: ['accepted'], sha: 'merge27' }),
        raw({ number: 28, head: 'fix/TKT-28-clash-hml-x', base: 'staging', mergedAt: daysAgo(1), labels: ['accepted'] }),
        raw({ number: 29, head: 'backmerge/prod-to-staging', base: 'staging', mergedAt: daysAgo(1) }),
      ],
    },
    contained: [
      'staging...sha11',
      'prod...sha25',
      'release/2030-03-18...sha20',
      'release/2030-03-18...sha26',
      'release/2030-03-18...work27',
    ],
    parents: { merge27: ['work27', 'stagingtip'] },
    release: {
      body: RELEASE_BODY,
      mergeable: 'MERGEABLE',
      statusCheckRollup: [
        { name: 'Gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ci/gate' },
        { name: 'Build', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ],
    },
  };
}

const codes = (groups) => groups.flatMap((group) => group.items.map((item) => `${group.demand}#${item.number}`));

test('promotion: separa o que falta subir, o que espera aceite e o que entrou ou ficou fora do pacote', async () => {
  flow.clearCache();
  fakeGitHub(scenario());
  const view = await flow.promotion({ nameWithOwner: REPO, profile: profile(), now: NOW });

  assert.equal(view.steps.length, 1);
  assert.deepEqual([view.steps[0].from, view.steps[0].to], ['dev', 'staging']);
  assert.deepEqual(codes(view.steps[0].groups), ['TKT-10#10'], 'isenta, passagem e o que já está em staging ficam fora');
  assert.equal(view.steps[0].groups[0].items[0].stale, true, '8 dias passam dos 5 de staleDays');

  assert.deepEqual(codes(view.awaiting), ['TKT-22#23', 'TKT-21#21'], 'retrabalho depois do aceite volta a esperar aceite');
  assert.deepEqual(codes(view.release.included), ['TKT-27#27', 'TKT-20#20'], 'passagem com work entra pelo primeiro pai');
  assert.equal(view.release.included[0].items[0].branch, 'feat/TKT-27-c');
  assert.deepEqual(codes(view.release.unaccepted), ['TKT-26#26']);
  assert.deepEqual(codes(view.release.excluded), ['TKT-24#24']);
  assert.equal(view.release.excluded[0].items[0].reason, 'carries an unaccepted ticket');
  assert.deepEqual(view.release.guard, { name: 'Gate', state: 'FAILURE', url: 'https://ci/gate' });
  assert.deepEqual(view.release.failing.map((one) => one.name), ['Gate']);
  assert.deepEqual(view.ready, []);
  assert.equal(view.acceptance, 'label accepted');

  const all = [...view.awaiting, ...view.release.included, ...view.release.unaccepted, ...view.release.excluded].flatMap((g) => g.items.map((i) => i.number));
  assert.ok(!all.includes(25), 'o que já está em produção some');
  assert.ok(!all.includes(28), 'passagem sem work não vira item');
  assert.ok(!all.includes(29), 'back-merge é isento');
});

test('promotion: sem pacote aberto, o aceito fica em "esperando o pacote"; janela corta o antigo', async () => {
  flow.clearCache();
  const data = scenario();
  data.open = data.open.filter((one) => !one.headRefName.startsWith('release/'));
  fakeGitHub(data);
  const view = await flow.promotion({ nameWithOwner: REPO, profile: profile({ windowDays: 5 }), now: NOW });
  assert.equal(view.release, undefined);
  assert.deepEqual(codes(view.ready), ['TKT-27#27', 'TKT-24#24', 'TKT-20#20']);
  assert.deepEqual(codes(view.awaiting), ['TKT-22#23', 'TKT-26#26'], 'TKT-21 (6 dias) saiu da janela de 5');
  assert.deepEqual(codes(view.steps[0].groups), [], 'TKT-10 (8 dias) saiu da janela');
});

test('promotion: aceite por demanda junta as branches da mesma demanda', async () => {
  flow.clearCache();
  const data = scenario();
  data.merged.staging.push(raw({ number: 40, head: 'fix/TKT-20-followup', base: 'staging', mergedAt: daysAgo(1) }));
  fakeGitHub(data);
  const view = await flow.promotion({ nameWithOwner: REPO, profile: profile({ acceptance: { per: 'demand' } }), now: NOW });
  assert.ok(codes(view.awaiting).includes('TKT-20#40'), 'a PR mais recente da demanda manda');
  assert.ok(!codes(view.release.included).includes('TKT-20#20'));
});

test('loadSnapshot reaproveita a leitura recente e relê com force', async () => {
  flow.clearCache();
  fakeGitHub(scenario());
  const p = profile();
  proc.calls.length = 0;
  await flow.loadSnapshot({ nameWithOwner: REPO, profile: p });
  await flow.loadSnapshot({ nameWithOwner: REPO, profile: p });
  assert.equal(proc.calls.length, 3, 'abertas + mergeadas em dev e em staging, uma vez');
  await flow.loadSnapshot({ nameWithOwner: REPO, profile: p, force: true });
  assert.equal(proc.calls.length, 6);
  assert.ok(proc.calls.every((call) => call.args.includes('-R') && call.args.includes(REPO)));
});

test('annotate manda os avisos de cada PR e o pacote aberto do repositório', async () => {
  flow.clearCache();
  fake.reset();
  fake.configure({ flow: SETTINGS });
  fakeGitHub(scenario());
  const posted = [];
  const orphan = { ...pr({ number: 50, head: 'feat/TKT-77-x-sync-staging', base: 'staging' }), url: `https://github.com/${REPO}/pull/50` };
  const fine = { ...pr({ number: 51, head: 'feat/TKT-30-new', base: 'dev' }), url: `https://github.com/${REPO}/pull/51` };
  const elsewhere = { ...pr({ head: 'feat/zzz', base: 'dev' }), nameWithOwner: 'acme/unknown', url: 'https://github.com/acme/unknown/pull/1' };
  await flow.annotate({ post: (message) => posted.push(message), items: [orphan, fine, elsewhere] });

  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'flowWarnings');
  assert.deepEqual(posted[0].warnings[orphan.url].map((w) => w.kind), [flow.Warning.OrphanPassage]);
  assert.deepEqual(posted[0].warnings[fine.url], []);
  assert.equal(posted[0].warnings[elsewhere.url], undefined, 'repositório fora de prClaude.flow não é avaliado');
  assert.deepEqual(posted[0].releases[REPO], { url: `https://github.com/${REPO}/pull/90`, number: 90, title: 'PR 90', head: 'release/2030-03-18' });

  posted.length = 0;
  await flow.annotate({ post: (message) => posted.push(message), items: [elsewhere] });
  assert.equal(posted.length, 0);
});

test('annotate segue sem o snapshot quando o gh falha: avisa o que não depende dele', async () => {
  flow.clearCache();
  fake.reset();
  fake.configure({ flow: SETTINGS });
  proc.handle(async () => {
    throw new Error('gh fora do ar');
  });
  const posted = [];
  const one = pr({ number: 60, head: 'feat/sem-codigo-sync-staging', base: 'staging' });
  await flow.annotate({ post: (message) => posted.push(message), items: [one] });
  assert.deepEqual(posted[0].warnings[one.url].map((w) => w.kind), [flow.Warning.NoDemand]);
  assert.equal(posted[0].releases[REPO], undefined);
});

test('request: lista os repositórios configurados e recusa o que não está lá', async () => {
  flow.clearCache();
  fake.reset();
  assert.deepEqual(await flow.request({}), { repos: [] }, 'padrão vazio = desligado');
  fake.configure({ flow: SETTINGS });
  assert.deepEqual(await flow.request({}), { repos: [REPO] });
  await assert.rejects(flow.request({ nameWithOwner: 'acme/unknown' }), /não está em prClaude.flow.repos/);
  fakeGitHub(scenario());
  const { view } = await flow.request({ nameWithOwner: REPO });
  assert.equal(view.repo, REPO);
  assert.equal(view.release.number, 90);
});

test('o padrão de prClaude.flow no package.json é vazio', () => {
  assert.deepEqual(fake.defaults['prClaude.flow'], {});
});

const test = require('node:test');
const assert = require('node:assert/strict');

const M = require('../lib/metrics');
const View = require('../media/metrics');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-03-20T12:00:00Z');
const at = (ms) => new Date(ms).toISOString();

test('percentile interpola entre os vizinhos e ignora o que não é número', () => {
  assert.equal(M.percentile([4, 1, 3, 2], 0.5), 2.5);
  assert.equal(M.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9.1);
  assert.equal(M.percentile([7, undefined, NaN], 0.9), 7);
  assert.equal(M.percentile([], 0.5), undefined);
});

test('primeira review é a de outra pessoa que não é bot; sem ela fica indefinida', () => {
  const created = at(NOW - 10 * HOUR);
  const pr = {
    createdAt: created,
    author: { login: 'ana' },
    reviews: {
      nodes: [
        { submittedAt: at(NOW - 9 * HOUR), author: { __typename: 'User', login: 'ana' } },
        { submittedAt: at(NOW - 8 * HOUR), author: { __typename: 'Bot', login: 'copilot' } },
        { submittedAt: null, author: { __typename: 'User', login: 'bia' } },
        { submittedAt: at(NOW - 4 * HOUR), author: { __typename: 'User', login: 'carlos' } },
        { submittedAt: at(NOW - 6 * HOUR), author: { __typename: 'User', login: 'bia' } },
      ],
    },
  };
  assert.equal(M.firstReviewHours(pr), 4);
  assert.equal(M.firstReviewHours({ ...pr, reviews: { nodes: [] } }), undefined);
  assert.equal(M.mergeHours({ createdAt: created, mergedAt: at(NOW) }), 10);
});

test('mergeadas por semana começam na segunda-feira e incluem semanas vazias', () => {
  const since = NOW - 30 * DAY;
  const weeks = M.mergedByWeek(
    [{ mergedAt: '2026-03-16T10:00:00Z' }, { mergedAt: '2026-03-19T23:00:00Z' }, { mergedAt: '2026-03-02T01:00:00Z' }, { mergedAt: '2026-01-01T00:00:00Z' }],
    { since, now: NOW },
  );
  assert.equal(weeks[0].week, '2026-02-16');
  assert.equal(new Date(`${weeks[0].week}T00:00:00Z`).getUTCDay(), 1);
  assert.deepEqual(weeks[0], { week: '2026-02-16', from: '2026-02-18', partial: true, count: 0 });
  assert.deepEqual(weeks.slice(-3), [
    { week: '2026-03-02', from: '2026-03-02', partial: false, count: 1 },
    { week: '2026-03-09', from: '2026-03-09', partial: false, count: 0 },
    { week: '2026-03-16', from: '2026-03-16', partial: true, count: 2 },
  ]);
  assert.equal(View.weekTip(weeks[0]), 'Semana de 16/02 (parcial: conta a partir de 18/02)');
  assert.equal(View.weekTip(weeks.at(-1)), 'Semana de 16/03 (parcial: conta a partir de 16/03 até hoje)');
  assert.equal(View.weekTip(weeks[2]), 'Semana de 02/03');
  assert.equal(weeks.reduce((sum, one) => sum + one.count, 0), 3, 'merge antes do período não entra');
});

function openPr(number, overrides = {}) {
  return {
    number,
    url: `https://github.com/acme/web/pull/${number}`,
    title: `PR ${number}`,
    createdAt: at(NOW - 20 * DAY),
    updatedAt: at(NOW - DAY),
    isDraft: false,
    author: { login: 'ana' },
    repository: { nameWithOwner: 'acme/web' },
    reviewRequests: { nodes: [] },
    ...overrides,
  };
}

const user = (login) => ({ requestedReviewer: { __typename: 'User', login, avatarUrl: '' } });
const team = (name) => ({ requestedReviewer: { __typename: 'Team', name } });

test('fila por pessoa conta pedidos em aberto fora rascunhos, maior fila primeiro', () => {
  const queue = M.pendingByPerson(
    [
      openPr(1, { reviewRequests: { nodes: [user('bia'), team('core')] } }),
      openPr(2, { createdAt: at(NOW - 40 * DAY), reviewRequests: { nodes: [user('Bia'), user('carlos')] } }),
      openPr(3, { isDraft: true, reviewRequests: { nodes: [user('carlos'), user('carlos')] } }),
    ],
    { now: NOW },
  );
  assert.deepEqual(
    queue.map((one) => [one.login, one.count, one.isTeam, one.oldestDays]),
    [
      ['bia', 2, false, 40],
      ['carlos', 1, false, 40],
      ['core', 1, true, 20],
    ],
  );
});

test('paradas são as abertas sem atividade há N dias ou mais, da mais parada para a menos', () => {
  const stale = M.stalePulls([openPr(1, { updatedAt: at(NOW - 3 * DAY) }), openPr(2, { updatedAt: at(NOW - 12 * DAY) }), openPr(3, { updatedAt: at(NOW - 7 * DAY) })], { staleDays: 7, now: NOW });
  assert.deepEqual(stale.map((one) => [one.number, one.idleDays]), [
    [2, 12],
    [3, 7],
  ]);
  assert.equal(stale[0].repo, 'acme/web');
});

test('escopo só aceita repo:dono/nome ou org:dono, e as buscas usam o período', () => {
  assert.equal(M.validScope(' repo:acme/web.site '), 'repo:acme/web.site');
  assert.equal(M.validScope('org:acme'), 'org:acme');
  assert.throws(() => M.validScope('repo:acme/web is:merged'), /inválido/);
  assert.throws(() => M.validScope(''), /inválido/);
  assert.deepEqual(M.queries('repo:acme/web', 30, NOW), {
    created: 'repo:acme/web is:pr created:>=2026-02-18',
    merged: 'repo:acme/web is:pr is:merged merged:>=2026-02-18',
    open: 'repo:acme/web is:pr is:open',
  });
});

function fakeGitHub(pages) {
  const calls = [];
  const graphql = async (query, variables) => {
    calls.push({ query, variables });
    const kind = Object.keys(pages).find((key) => variables.q.includes(key === 'open' ? 'is:open' : key === 'merged' ? 'is:merged' : 'created:'));
    const list = pages[kind];
    const index = variables.after ? Number(variables.after) : 0;
    return { search: { issueCount: list.flat().length, pageInfo: { hasNextPage: index < list.length - 1, endCursor: String(index + 1) }, nodes: list[index] } };
  };
  return { graphql, calls };
}

test('loadMetrics pagina as três buscas, resume e guarda em cache por 10 minutos', async () => {
  M.clearCache();
  const created = [
    { number: 1, url: 'u1', createdAt: at(NOW - 10 * HOUR), isDraft: false, author: { login: 'ana' }, reviews: { nodes: [{ submittedAt: at(NOW - 8 * HOUR), author: { __typename: 'User', login: 'bia' } }] } },
    { number: 2, url: 'u2', createdAt: at(NOW - 10 * HOUR), isDraft: false, author: { login: 'ana' }, reviews: { nodes: [] } },
    { number: 3, url: 'u3', createdAt: at(NOW - 10 * HOUR), isDraft: true, author: { login: 'ana' }, reviews: { nodes: [] } },
  ];
  const merged = [{ number: 4, url: 'u4', createdAt: at(NOW - 3 * DAY), mergedAt: at(NOW - DAY), author: { login: 'ana' } }, { url: undefined }];
  const open = [openPr(5, { updatedAt: at(NOW - 9 * DAY), reviewRequests: { nodes: [user('bia')] } }), openPr(6)];
  const { graphql, calls } = fakeGitHub({ created: [created.slice(0, 2), created.slice(2)], merged: [merged], open: [open] });

  const first = await M.loadMetrics({ scope: 'repo:acme/web', days: 7, staleDays: 7 }, { now: NOW, graphql });
  assert.equal(calls.length, 4, 'a busca de criadas tem duas páginas');
  assert.ok(calls.some((one) => one.variables.q.includes('created:') && one.variables.after === '1'), 'pede a segunda página pelo cursor');
  assert.equal(first.cached, false);
  assert.equal(first.days, 7);
  assert.deepEqual(first.firstReview, { median: 2, p90: 2, count: 1, waiting: 1 });
  assert.deepEqual(first.merge, { median: 48, p90: 48, count: 1 });
  assert.equal(first.mergedTotal, 1);
  assert.equal(first.openTotal, 2);
  assert.equal(first.staleTotal, 1);
  assert.equal(first.pendingByPerson[0].login, 'bia');
  assert.equal(first.truncated, false);

  const again = await M.loadMetrics({ scope: 'repo:acme/web', days: 7, staleDays: 3 }, { now: NOW + 9 * 60 * 1000, graphql });
  assert.equal(calls.length, 4, 'dentro dos 10 minutos não consulta de novo');
  assert.equal(again.cached, true);
  assert.equal(again.staleDays, 3);

  await M.loadMetrics({ scope: 'repo:acme/web', days: 7 }, { now: NOW + 11 * 60 * 1000, graphql });
  assert.equal(calls.length, 8, 'depois de 10 minutos consulta de novo');
  await M.loadMetrics({ scope: 'repo:acme/web', days: 7, force: true }, { now: NOW + 12 * 60 * 1000, graphql });
  assert.equal(calls.length, 12, 'Atualizar força a consulta');
  const other = await M.loadMetrics({ scope: 'repo:acme/web', days: 45 }, { now: NOW + 12 * 60 * 1000, graphql });
  assert.equal(other.days, 30, 'período fora de 7/30/90 cai em 30');
});

test('gráficos em SVG: colunas e barras com dica em cada marca e texto escapado', () => {
  const columns = View.columnChart([
    { label: '02/03', value: 1 },
    { label: '09/03', value: 0 },
    { label: '16/03', value: 4, tip: 'Semana <16/03>' },
  ]);
  assert.match(columns, /^<svg class="chart"/);
  assert.equal((columns.match(/class="chart-bar"/g) ?? []).length, 2, 'semana vazia não desenha barra');
  assert.equal((columns.match(/<title>/g) ?? []).length, 3, 'toda semana tem dica, até a vazia');
  assert.ok(columns.includes('Semana &lt;16/03&gt;'));
  assert.ok(!columns.includes('NaN'));

  const bars = View.barList(Array.from({ length: 12 }, (_, index) => ({ label: index === 0 ? 'um-login-muito-comprido-mesmo' : `pessoa${index}`, value: 12 - index })));
  assert.equal((bars.match(/class="chart-bar"/g) ?? []).length, 10, 'mostra só as 10 maiores');
  assert.ok(bars.includes('um-login-muito-compri…'));
  assert.ok(!View.columnChart([]).includes('NaN'));
});

test('formatHours escolhe minutos, horas ou dias', () => {
  assert.equal(View.formatHours(0.25), '15 min');
  assert.equal(View.formatHours(5.5), '5,5 h');
  assert.equal(View.formatHours(30), '30 h');
  assert.equal(View.formatHours(60), '2,5 d');
  assert.equal(View.formatHours(24 * 15), '15 d');
  assert.equal(View.formatHours(undefined), '—');
  assert.equal(View.niceMax(3), 4);
  assert.equal(View.niceMax(7), 8);
  assert.equal(View.niceMax(13), 20);
  assert.equal(View.niceMax(120), 200);
});

test('scopes oferece cada repositório das PRs e a organização inteira', () => {
  const list = View.scopes([{ nameWithOwner: 'acme/web' }, { nameWithOwner: 'acme/api' }, { nameWithOwner: 'acme/web' }, { nameWithOwner: 'outra/lib' }]);
  assert.deepEqual(list.map((one) => one.value), ['repo:acme/api', 'repo:acme/web', 'repo:outra/lib', 'org:acme', 'org:outra']);
});

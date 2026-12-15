const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('../media/filters');

const NOW = Date.parse('2026-03-20T12:00:00Z');
const daysAgo = (days) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();

function pr(overrides = {}) {
  return {
    url: `https://github.com/acme/web/pull/${overrides.number ?? 1}`,
    number: 1,
    title: 'Ajusta o cabeçalho',
    repo: 'web',
    author: 'ana',
    avatar: '',
    createdAt: daysAgo(2),
    updatedAt: daysAgo(1),
    additions: 10,
    deletions: 5,
    comments: 0,
    checks: 'SUCCESS',
    review: 'REVIEW_REQUIRED',
    labels: [],
    requested: [],
    reviewers: [],
    ...overrides,
  };
}

test('normalize descarta lixo do estado salvo e mantém só valores conhecidos', () => {
  const clean = F.normalize({ authors: ['ana', 'ana', 3, ''], sizes: ['S', 'XL'], ci: ['red', 'purple'], olderThan: '7.9', blockingMe: 'sim', noReviewer: true });
  assert.deepEqual(clean.authors, ['ana']);
  assert.deepEqual(clean.sizes, ['S']);
  assert.deepEqual(clean.ci, ['red']);
  assert.equal(clean.olderThan, 7);
  assert.equal(clean.blockingMe, false);
  assert.equal(clean.noReviewer, true);
  assert.deepEqual(F.normalize(undefined), F.empty());
  assert.equal(F.normalize({ olderThan: -3 }).olderThan, undefined);
});

test('tamanho conta as linhas alteradas: P até 100, M até 500, G acima', () => {
  assert.equal(F.sizeOf(pr({ additions: 60, deletions: 40 })), F.Size.Small);
  assert.equal(F.sizeOf(pr({ additions: 60, deletions: 41 })), F.Size.Medium);
  assert.equal(F.sizeOf(pr({ additions: 500, deletions: 0 })), F.Size.Medium);
  assert.equal(F.sizeOf(pr({ additions: 501, deletions: 0 })), F.Size.Large);
});

test('CI vira vermelho, amarelo, verde ou sem CI a partir do rollup', () => {
  assert.equal(F.ciOf(pr({ checks: 'FAILURE' })), F.Ci.Red);
  assert.equal(F.ciOf(pr({ checks: 'ERROR' })), F.Ci.Red);
  assert.equal(F.ciOf(pr({ checks: 'PENDING' })), F.Ci.Yellow);
  assert.equal(F.ciOf(pr({ checks: 'EXPECTED' })), F.Ci.Yellow);
  assert.equal(F.ciOf(pr({ checks: 'SUCCESS' })), F.Ci.Green);
  assert.equal(F.ciOf(pr({ checks: 'NONE' })), F.Ci.None);
});

test('eu estou travando: review pedida a mim, que não sou o autor; time não conta', () => {
  const asked = pr({ requested: [{ login: 'Bia', isTeam: false }] });
  assert.equal(F.isBlockingMe(asked, 'bia'), true);
  assert.equal(F.isBlockingMe(asked, 'carlos'), false);
  assert.equal(F.isBlockingMe(asked, undefined), false);
  assert.equal(F.isBlockingMe(pr({ requested: [{ login: 'bia', isTeam: true }] }), 'bia'), false);
  assert.equal(F.isBlockingMe(pr({ author: 'bia', requested: [{ login: 'bia', isTeam: false }] }), 'bia'), false);
});

test('esperando o autor: mudanças pedidas e nenhum commit depois do pedido', () => {
  const asked = { login: 'bia', state: 'CHANGES_REQUESTED', at: daysAgo(2) };
  assert.equal(F.isWaitingAuthor(pr({ review: 'CHANGES_REQUESTED', reviewers: [asked], lastCommitAt: daysAgo(3) })), true);
  assert.equal(F.isWaitingAuthor(pr({ review: 'CHANGES_REQUESTED', reviewers: [asked], lastCommitAt: daysAgo(1) })), false);
  assert.equal(F.isWaitingAuthor(pr({ review: 'CHANGES_REQUESTED', reviewers: [] })), true, 'sem datas, vale a decisão da review');
  assert.equal(F.isWaitingAuthor(pr({ review: 'APPROVED', reviewers: [{ login: 'bia', state: 'APPROVED', at: daysAgo(1) }] })), false);
  assert.equal(F.isWaitingAuthor(pr({ review: 'REVIEW_REQUIRED', reviewers: [asked], lastCommitAt: daysAgo(4) })), true, 'pedido de mudança de quem não é obrigatório também conta');
});

test('sem revisor: nenhum pedido em aberto e ninguém além do autor revisou', () => {
  assert.equal(F.hasNoReviewer(pr()), true);
  assert.equal(F.hasNoReviewer(pr({ reviewers: [{ login: 'ana', state: 'COMMENTED' }] })), true);
  assert.equal(F.hasNoReviewer(pr({ reviewers: [{ login: 'bia', state: 'COMMENTED' }] })), false);
  assert.equal(F.hasNoReviewer(pr({ requested: [{ login: 'core', isTeam: true }] })), false);
});

test('matches combina os filtros: OU dentro do grupo, E entre grupos', () => {
  const items = [
    pr({ number: 1, author: 'ana', checks: 'FAILURE', additions: 700, createdAt: daysAgo(10), labels: [{ name: 'bug', color: 'd73a4a' }] }),
    pr({ number: 2, author: 'bia', checks: 'FAILURE', additions: 20, createdAt: daysAgo(10), labels: [{ name: 'docs', color: '0075ca' }] }),
    pr({ number: 3, author: 'carlos', checks: 'SUCCESS', additions: 20, createdAt: daysAgo(1) }),
  ];
  const pick = (filters, ctx) => items.filter((one) => F.matches(one, F.normalize(filters), { now: NOW, ...ctx })).map((one) => one.number);
  assert.deepEqual(pick({}), [1, 2, 3]);
  assert.deepEqual(pick({ authors: ['ana', 'bia'] }), [1, 2]);
  assert.deepEqual(pick({ authors: ['ana', 'bia'], sizes: ['S'] }), [2]);
  assert.deepEqual(pick({ ci: ['red'], labels: ['bug', 'docs'] }), [1, 2]);
  assert.deepEqual(pick({ ci: ['green', 'yellow'] }), [3]);
  assert.deepEqual(pick({ olderThan: 9 }), [1, 2]);
  assert.deepEqual(pick({ olderThan: 10 }), [], 'mais de N dias é estrito');
  assert.deepEqual(pick({ labels: ['bug'], authors: ['bia'] }), []);
  assert.deepEqual(pick({ noReviewer: true, authors: ['CARLOS'] }), [3], 'login sem diferenciar maiúsculas');
});

test('activeCount e describe contam e descrevem cada filtro ligado; without tira um só', () => {
  const filters = F.normalize({ authors: ['ana'], labels: ['bug'], sizes: ['L'], ci: ['red'], olderThan: 1, waitingAuthor: true });
  assert.equal(F.activeCount(filters), 6);
  assert.deepEqual(
    F.describe(filters).map((chip) => chip.text),
    ['Autor: ana', 'Label: bug', 'Tamanho: G', 'CI vermelho', 'Aberta há mais de 1 dia', 'Esperando o autor'],
  );
  const less = F.without(filters, 'labels', 'bug');
  assert.deepEqual(less.labels, []);
  assert.deepEqual(filters.labels, ['bug'], 'não muda o original');
  assert.equal(F.without(filters, 'olderThan').olderThan, undefined);
  assert.equal(F.without(filters, 'waitingAuthor').waitingAuthor, false);
  assert.deepEqual(F.toggle(F.toggle(F.empty(), 'ci', 'red'), 'ci', 'red').ci, []);
});

test('sortItems ordena por cada critério e desempata pela atividade mais recente', () => {
  const items = [
    pr({ number: 1, createdAt: daysAgo(5), updatedAt: daysAgo(3), additions: 50, deletions: 0, checks: 'SUCCESS', comments: 2 }),
    pr({ number: 2, createdAt: daysAgo(9), updatedAt: daysAgo(1), additions: 900, deletions: 10, checks: 'FAILURE', comments: 9 }),
    pr({ number: 3, createdAt: daysAgo(1), updatedAt: daysAgo(2), additions: 5, deletions: 0, checks: 'PENDING', comments: 0 }),
    pr({ number: 4, createdAt: daysAgo(3), updatedAt: daysAgo(4), additions: 70, deletions: 0, checks: 'NONE', comments: 2 }),
  ];
  const order = (sort) => F.sortItems(items, sort).map((one) => one.number);
  assert.deepEqual(order(F.Sort.Newest), [2, 3, 1, 4]);
  assert.deepEqual(order(F.Sort.Oldest), [2, 1, 4, 3]);
  assert.deepEqual(order(F.Sort.Largest), [2, 4, 1, 3]);
  assert.deepEqual(order(F.Sort.Smallest), [3, 1, 4, 2]);
  assert.deepEqual(order(F.Sort.CiRed), [2, 3, 4, 1]);
  assert.deepEqual(order(F.Sort.MostCommented), [2, 1, 4, 3]);
  assert.deepEqual(order('qualquer-coisa'), order(F.Sort.Newest));
  assert.deepEqual(items.map((one) => one.number), [1, 2, 3, 4], 'não muda a lista original');
});

test('facets lista autores e labels das PRs carregadas, sem repetir, em ordem alfabética', () => {
  const { authors, labels } = F.facets([
    pr({ author: 'bia', labels: [{ name: 'docs', color: '0075ca' }] }),
    pr({ author: 'ana', labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'docs', color: '0075ca' }] }),
    pr({ author: 'bia' }),
  ]);
  assert.deepEqual(authors.map((one) => one.login), ['ana', 'bia']);
  assert.deepEqual(labels.map((one) => one.name), ['bug', 'docs']);
});

test('filtros salvos: saveAs cria, substitui pelo nome sem diferenciar maiúsculas e exige nome', () => {
  const first = F.saveAs([], { name: ' Travando ', filters: { blockingMe: true }, sort: 'oldest' });
  assert.deepEqual(first, [{ name: 'Travando', filters: F.normalize({ blockingMe: true }), sort: 'oldest' }]);
  const replaced = F.saveAs(first, { name: 'travando', filters: { ci: ['red'] }, sort: 'nada' });
  assert.equal(replaced.length, 1);
  assert.deepEqual(replaced[0].filters.ci, ['red']);
  assert.equal(replaced[0].sort, F.Sort.Newest);
  assert.throws(() => F.saveAs(first, { name: '  ', filters: {} }), /nome/);
  assert.deepEqual(F.normalizeSaved([{ name: 'a' }, { name: 'A' }, { nome: 'x' }, null]).map((one) => one.name), ['a']);
  assert.equal(F.sameFilters({ ci: ['red'] }, F.normalize({ ci: ['red'] })), true);
});

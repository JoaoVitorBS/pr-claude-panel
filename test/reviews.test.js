const test = require('node:test');
const assert = require('node:assert/strict');

require('./fake-vscode');
const { memoryState } = require('./helpers');
const { ReviewLog, changedSince } = require('../lib/reviews');

function log() {
  const globalState = memoryState();
  return { reviews: new ReviewLog({ globalState }), globalState };
}

function session(lastResult) {
  return { lastResult, idle: () => Promise.resolve() };
}

test('record guarda o head revisado e o veredito, e avisa quem escuta', () => {
  const { reviews, globalState } = log();
  const heard = [];
  reviews.onChange((all) => heard.push(Object.keys(all)));
  reviews.record('https://github.com/o/r/pull/1', { oid: 'abc', verdict: 'approve' });
  const entry = reviews.get('https://github.com/o/r/pull/1');
  assert.equal(entry.oid, 'abc');
  assert.equal(entry.verdict, 'approve');
  assert.equal(typeof entry.at, 'number');
  assert.deepEqual(heard, [['https://github.com/o/r/pull/1']]);
  assert.ok(globalState.memory['prClaude.reviewedHeads']['https://github.com/o/r/pull/1']);
});

test('record sem url ou sem oid não grava nada', () => {
  const { reviews } = log();
  reviews.record('', { oid: 'abc' });
  reviews.record('u', { oid: undefined });
  assert.deepEqual(reviews.all(), {});
});

test('record de novo na mesma PR troca o head', () => {
  const { reviews } = log();
  reviews.record('u', { oid: 'a1', verdict: 'requestChanges' });
  reviews.record('u', { oid: 'b2', verdict: 'approve' });
  assert.deepEqual(Object.keys(reviews.all()), ['u']);
  assert.equal(reviews.get('u').oid, 'b2');
});

test('o registro guarda só as 400 revisões mais recentes', (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now++);
  const { reviews } = log();
  for (let i = 0; i < 405; i++) reviews.record(`pr-${i}`, { oid: `sha-${i}` });
  const all = reviews.all();
  assert.equal(Object.keys(all).length, 400);
  assert.ok(!all['pr-0'] && !all['pr-4']);
  assert.ok(all['pr-5'] && all['pr-404']);
});

test('onChange devolve um dispose que para de avisar', () => {
  const { reviews } = log();
  let calls = 0;
  const watch = reviews.onChange(() => calls++);
  reviews.record('u', { oid: 'a' });
  watch.dispose();
  reviews.record('u', { oid: 'b' });
  assert.equal(calls, 1);
});

test('track grava o head com o veredito tirado da resposta quando a revisão termina sem erro', async () => {
  const { reviews } = log();
  reviews.track(session({ isError: false, text: 'Resumo.\n\nVeredito: PEDIR MUDANÇAS' }), { url: 'u', oid: 'abc' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reviews.get('u').oid, 'abc');
  assert.equal(reviews.get('u').verdict, 'requestChanges');
});

test('track não grava revisão com erro, sem resultado ou sem head', async () => {
  const { reviews } = log();
  reviews.track(session({ isError: true, text: 'Veredito: APROVAR' }), { url: 'a', oid: 'x' });
  reviews.track(session(undefined), { url: 'b', oid: 'x' });
  reviews.track(session({ isError: false, text: 'Veredito: APROVAR' }), { url: 'c', oid: undefined });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reviews.all(), {});
});

test('changedSince só acusa mudança quando os dois heads existem e diferem', () => {
  assert.equal(changedSince({ oid: 'a' }, 'b'), true);
  assert.equal(changedSince({ oid: 'a' }, 'a'), false);
  assert.equal(changedSince(undefined, 'a'), false);
  assert.equal(changedSince({ oid: 'a' }, undefined), false);
  assert.equal(changedSince({}, 'a'), false);
});

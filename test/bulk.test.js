const test = require('node:test');
const assert = require('node:assert/strict');

const Bulk = require('../media/bulk');

const pr = (number, overrides = {}) => ({ url: `https://github.com/acme/web/pull/${number}`, number, repo: 'web', title: `PR ${number}`, author: 'ana', labels: [], requested: [], checks: 'SUCCESS', ...overrides });

test('plan separa as PRs em que a ação vale das que pulam, com o motivo', () => {
  const prs = [pr(1), pr(2, { author: 'eu' }), pr(3, { labels: [{ name: 'bug' }] }), pr(4, { checks: 'FAILURE', requested: [{ login: 'Bia' }] })];

  const approve = Bulk.plan(Bulk.Kind.Approve, prs, { viewer: 'EU' });
  assert.deepEqual(approve.targets.map((one) => one.number), [1, 3, 4]);
  assert.match(approve.skipped[0].reason, /sua/);

  assert.deepEqual(Bulk.plan(Bulk.Kind.AddLabel, prs, { label: 'bug' }).targets.map((one) => one.number), [1, 2, 4]);
  assert.deepEqual(Bulk.plan(Bulk.Kind.RemoveLabel, prs, { label: 'bug' }).targets.map((one) => one.number), [3]);

  const reviewer = Bulk.plan(Bulk.Kind.AddReviewer, prs, { login: 'bia' });
  assert.deepEqual(reviewer.targets.map((one) => one.number), [1, 2, 3]);
  assert.match(reviewer.skipped[0].reason, /já está pedida/);
  assert.match(Bulk.plan(Bulk.Kind.AddReviewer, prs, { login: 'ana' }).skipped[0].reason, /autor/);

  assert.deepEqual(Bulk.plan(Bulk.Kind.Rerun, prs).targets.map((one) => one.number), [4]);
  assert.equal(Bulk.plan(Bulk.Kind.Open, prs).targets.length, 4);
  assert.throws(() => Bulk.plan('apagar', prs), /desconhecida/);
});

test('runEach roda uma por vez, segue depois de uma falha e junta o que falhou', async () => {
  const order = [];
  let running = 0;
  const progress = [];
  const result = await Bulk.runEach(
    [1, 2, 3],
    async (value) => {
      running += 1;
      assert.equal(running, 1, 'nunca duas ao mesmo tempo');
      order.push(value);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running -= 1;
      if (value === 2) throw new Error('o GitHub recusou');
    },
    { onProgress: (step) => progress.push(step.finished ? 'fim' : step.index) },
  );
  assert.deepEqual(order, [1, 2, 3]);
  assert.deepEqual(result.done, [1, 3]);
  assert.deepEqual(result.failed, [{ item: 2, error: 'o GitHub recusou' }]);
  assert.deepEqual(result.pending, []);
  assert.deepEqual(progress, [0, 1, 2, 'fim']);
  assert.equal(Bulk.summary(result), '2 ok, 1 com falha');
});

test('runEach para quando pedem e devolve o que não foi feito', async () => {
  let stop = false;
  const result = await Bulk.runEach(
    ['a', 'b', 'c'],
    async (value) => {
      if (value === 'a') stop = true;
    },
    { shouldStop: () => stop },
  );
  assert.deepEqual(result.done, ['a']);
  assert.deepEqual(result.pending, ['b', 'c']);
  assert.equal(Bulk.summary(result), '1 ok, 2 não feitas (parou)');
});

test('runIdsFromRollup pega os runs do Actions que falharam, sem repetir e sem status externo', () => {
  const run = (id, conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', status, conclusion, checkSuite: { workflowRun: { databaseId: id } } });
  const ids = Bulk.runIdsFromRollup([
    run(10, 'FAILURE'),
    run(10, 'TIMED_OUT'),
    run(11, 'SUCCESS'),
    run(12, 'CANCELLED'),
    run(13, null, 'IN_PROGRESS'),
    run(14, 'STARTUP_FAILURE'),
    { __typename: 'StatusContext', state: 'FAILURE' },
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { workflowRun: null } },
  ]);
  assert.deepEqual(ids, [10, 14]);
  assert.deepEqual(Bulk.runIdsFromRollup(undefined), []);
});

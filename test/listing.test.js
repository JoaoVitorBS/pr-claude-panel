const test = require('node:test');
const assert = require('node:assert/strict');

const { stubRun } = require('./helpers');

const control = stubRun();
const github = require('../lib/github');
const listing = require('../lib/listing');

const answer = (data) => JSON.stringify({ data });
const variable = (args, name) => args.find((one) => one.startsWith(`${name}=`))?.slice(name.length + 1);

test('a lista traz a data do último commit e de cada review, que os filtros de situação usam', async () => {
  control.handle(async () =>
    answer({
      search: {
        nodes: [
          {
            number: 7,
            title: 'Corrige o login',
            url: 'https://github.com/acme/web/pull/7',
            repository: { name: 'web', nameWithOwner: 'acme/web' },
            author: { login: 'ana', avatarUrl: '' },
            latestReviews: { nodes: [{ state: 'CHANGES_REQUESTED', submittedAt: '2026-03-10T10:00:00Z', author: { login: 'bia', avatarUrl: '' } }] },
            commits: { nodes: [{ commit: { committedDate: '2026-03-09T08:00:00Z', statusCheckRollup: { state: 'FAILURE' } } }] },
          },
        ],
      },
    }),
  );
  const [pr] = await github.searchPullRequests('author:ana');
  const query = variable(control.calls.at(-1).args, 'query');
  assert.match(query, /latestReviews\(first: 6\) \{ nodes \{ state submittedAt/);
  assert.match(query, /commit \{ committedDate statusCheckRollup/);
  assert.equal(pr.lastCommitAt, '2026-03-09T08:00:00Z');
  assert.deepEqual(pr.reviewers, [{ login: 'bia', avatar: '', state: 'CHANGES_REQUESTED', at: '2026-03-10T10:00:00Z' }]);
  assert.equal(pr.checks, 'FAILURE');
});

test('viewerLogin pergunta ao GitHub uma vez só', async () => {
  control.calls.length = 0;
  control.handle(async () => answer({ viewer: { login: 'ana' } }));
  assert.equal(await listing.viewerLogin(), 'ana');
  assert.equal(await listing.viewerLogin(), 'ana');
  assert.equal(control.calls.length, 1);
});

test('failedRunIds lê os runs do Actions que falharam no último commit da PR', async () => {
  control.calls.length = 0;
  const run = (id, conclusion) => ({ __typename: 'CheckRun', status: 'COMPLETED', conclusion, checkSuite: { workflowRun: { databaseId: id } } });
  control.handle(async () => answer({ resource: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [run(5, 'FAILURE'), run(6, 'SUCCESS'), run(5, 'FAILURE')] } } } }] } } }));
  assert.deepEqual(await listing.failedRunIds('https://github.com/acme/web/pull/7'), [5]);
  assert.equal(variable(control.calls[0].args, 'url'), 'https://github.com/acme/web/pull/7');

  control.handle(async () => answer({ resource: { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } } }));
  assert.deepEqual(await listing.failedRunIds('https://github.com/acme/web/pull/8'), []);
});

const github = require('./github');
const { runIdsFromRollup } = require('../media/bulk');

const FAILED_RUNS_QUERY = `query($url: URI!) { resource(url: $url) { ... on PullRequest { commits(last: 1) { nodes { commit { statusCheckRollup {
  contexts(first: 100) { nodes { __typename ... on CheckRun { status conclusion checkSuite { workflowRun { databaseId } } } } } } } } } } } }`;

let viewer;

async function viewerLogin() {
  if (!viewer) viewer = github.graphql('query { viewer { login } }', {}).then((data) => data.viewer.login);
  try {
    return await viewer;
  } catch (error) {
    viewer = undefined;
    throw error;
  }
}

async function failedRunIds(url) {
  const data = await github.graphql(FAILED_RUNS_QUERY, { url });
  const rollup = data.resource?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  return runIdsFromRollup(rollup?.contexts?.nodes);
}

module.exports = { viewerLogin, failedRunIds };

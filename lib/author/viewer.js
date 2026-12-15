const proc = require('../process');

let cached;

/** Login of the account the gh CLI is using, asked once per session; a failure is not cached. */
function viewerLogin() {
  if (!cached) {
    cached = proc
      .run('gh', ['api', 'user', '--jq', '.login'])
      .then((out) => out.trim())
      .catch((error) => {
        cached = undefined;
        throw error;
      });
  }
  return cached;
}

function resetViewer() {
  cached = undefined;
}

function isAuthor(pr, login) {
  return Boolean(login) && String(pr?.author ?? '').toLowerCase() === String(login).toLowerCase();
}

module.exports = { viewerLogin, resetViewer, isAuthor };

const { execFile } = require('child_process');

function explain(message) {
  if (/not logged in|gh auth login|authentication/i.test(message)) {
    return `O gh não está logado. Rode "gh auth login" no terminal e atualize. (${message})`;
  }
  if (/ENOENT|not recognized|não é reconhecido/i.test(message)) {
    return `O GitHub CLI (gh) não foi encontrado. Instale com "winget install GitHub.cli", rode "gh auth login" e atualize. (${message})`;
  }
  return message;
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) =>
    execFile(command, args, { cwd, timeout: 60_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(explain((stderr ?? '').trim() || error.message))) : resolve(stdout),
    ),
  );
}

module.exports = { run };

/**
 * PreToolUse hook of the fix session: the Claude may write only inside the fix worktree and may not
 * push, commit or write to GitHub. Runs as `node guard.js <worktree>`; exit 2 blocks the tool call.
 */
const fs = require('fs');
const path = require('path');

const FILE_TOOLS = { Edit: 'file_path', Write: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const SHELL_TOOLS = ['Bash', 'PowerShell'];

const BLOCKED_COMMANDS = [
  [/\bgit\b(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+push\b/i, 'git push só acontece pelo botão "Commitar e enviar" do painel'],
  [/\bgit\b(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+commit\b/i, 'o commit é feito pelo painel, depois que a pessoa revisa o diff'],
  [/\bgit\b(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(worktree\s+(add|remove|move|prune|repair)|remote\s+(add|remove|rm|rename|set-url|set-head|prune)|switch|rebase|reset|stash|merge|pull|update-ref)\b/i, 'este git muda a branch, o histórico ou outro worktree'],
  [/\bgh\s+pr\s+(merge|review|comment|close|edit|ready|create|reopen|checkout|lock)\b/i, 'nada sai para o GitHub nesta sessão'],
  [/\bgh\s+(issue|release|repo|workflow|run\s+(rerun|cancel|delete))\b(?!\s+(view|list)\b)/i, 'nada sai para o GitHub nesta sessão'],
  [/\bgh\s+api\b[^\n|;&]*(-X\s*|--method[=\s]+)(POST|PATCH|PUT|DELETE)\b/i, 'gh api com método de escrita'],
  [/\bgh\s+api\b[^\n|;&]*\s(-f|-F|--field|--raw-field|--input)\s/i, 'gh api com corpo é escrita'],
];

function normalize(target) {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Resolves links (junctions included) of the nearest existing ancestor, so a link inside the worktree cannot point outside. */
function realish(target) {
  let current = path.resolve(target);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

function insideRoot(root, target) {
  const base = normalize(realish(root));
  const file = normalize(realish(path.isAbsolute(target) ? target : path.join(root, target)));
  const relative = path.relative(base, file);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function decide({ root, tool, input }) {
  if (FILE_TOOLS[tool]) {
    const target = input?.[FILE_TOOLS[tool]];
    if (!root) return { allow: false, reason: 'a pasta de trabalho da correção não foi informada' };
    if (!target) return { allow: true };
    if (insideRoot(root, String(target))) return { allow: true };
    return { allow: false, reason: `${target} está fora da pasta de trabalho da correção (${root}); edite só os arquivos de lá` };
  }
  if (SHELL_TOOLS.includes(tool)) {
    const command = String(input?.command ?? '');
    const hit = BLOCKED_COMMANDS.find(([pattern]) => pattern.test(command));
    if (hit) return { allow: false, reason: `Bloqueado: ${hit[1]}.` };
  }
  return { allow: true };
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', () => {
    let event = {};
    try {
      event = JSON.parse(raw || '{}');
    } catch {}
    const verdict = decide({ root: process.argv[2] || process.env.PR_CLAUDE_FIX_ROOT, tool: event.tool_name, input: event.tool_input });
    if (verdict.allow) process.exit(0);
    process.stderr.write(verdict.reason);
    process.exit(2);
  });
}

if (require.main === module) main();

module.exports = { decide, insideRoot, BLOCKED_COMMANDS };

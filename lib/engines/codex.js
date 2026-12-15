const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const { config, fill, languageRule, findingsRule, VERDICT_RULE } = require('../claude');

const MAX_DIFF = 150_000;
const TIMEOUT = 30 * 60 * 1000;
const WINDOWS_SHIMS = ['.exe', '.cmd', '.bat'];

const INSTALL_HINT =
  'Para usar o Codex, instale o Codex CLI com "npm i -g @openai/codex" e entre na sua conta com "codex login" (conta do ChatGPT ou chave da OpenAI). Se ele estiver em outro lugar, ajuste "prClaude.codexExecutable".';
const LOGIN_HINT = 'O Codex não está logado. Rode "codex login" no terminal, com a sua conta, e revise de novo.';
const AUTH = /not logged in|codex login|unauthori[sz]ed|\b401\b|invalid api key|no api key|missing api key|authentication/i;

function executable() {
  return (config().get('codexExecutable') ?? '').trim() || 'codex';
}

function model() {
  return (config().get('codexModel') ?? '').trim();
}

/** `codex exec` reads the prompt from stdin when it gets `-`, so the review text never goes through a shell. */
function codexArgs({ folder, model: chosen }) {
  return [
    'exec',
    '--json',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '--ephemeral',
    '--color',
    'never',
    ...(chosen ? ['--model', chosen] : []),
    ...(folder ? ['--cd', folder] : []),
    '-',
  ];
}

/** npm installs `codex` on Windows as a .cmd shim, which Node only starts through a shell. */
function resolveCommand(command, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (platform !== 'win32') return { command, shell: false };
  const extension = path.extname(command).toLowerCase();
  if (extension) return { command, shell: extension === '.cmd' || extension === '.bat' };
  if (/[\\/]/.test(command)) {
    for (const one of WINDOWS_SHIMS) if (exists(`${command}${one}`)) return { command: `${command}${one}`, shell: one !== '.exe' };
    return { command, shell: false };
  }
  const dirs = String(env.PATH ?? env.Path ?? '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const one of WINDOWS_SHIMS) {
      const full = path.win32.join(dir, `${command}${one}`);
      if (exists(full)) return { command: full, shell: one !== '.exe' };
    }
  }
  return { command, shell: false };
}

function quoteForCmd(value) {
  const text = String(value);
  return /[\s"&|<>^()%!,;=]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Reads the JSONL that `codex exec --json` prints: thread, turn and item events. */
class CodexEvents {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.buffer = '';
    this.threadId = undefined;
    this.messages = [];
    this.usage = undefined;
    this.completed = false;
    this.failure = undefined;
    this.errors = [];
    this.commands = 0;
  }

  feed(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      this.line(line);
    }
  }

  end() {
    const rest = this.buffer.trim();
    this.buffer = '';
    if (rest) this.line(rest);
  }

  line(text) {
    if (!text.startsWith('{')) return;
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    this.handle(event);
  }

  handle(event) {
    switch (event.type) {
      case 'thread.started':
        this.threadId = event.thread_id;
        break;
      case 'turn.completed':
        this.completed = true;
        this.usage = usageOf(event.usage);
        break;
      case 'turn.failed':
        this.failure = event.error?.message || 'O Codex não concluiu a revisão.';
        break;
      case 'error':
        if (event.message) this.errors.push(event.message);
        break;
      case 'item.started':
        if (event.item?.type === 'command_execution') this.commands++;
        break;
      case 'item.completed':
        this.item(event.item ?? {});
        break;
      default:
    }
    this.onEvent?.(event);
  }

  item(item) {
    if (item.type === 'agent_message' && String(item.text ?? '').trim()) this.messages.push({ text: item.text, phase: item.phase });
    if (item.type === 'error' && item.message && item.severity !== 'warning') this.errors.push(item.message);
  }

  /** The last agent message is the answer; earlier ones are progress notes. */
  text() {
    const final = [...this.messages].reverse().find((one) => one.phase === 'final_answer');
    return (final ?? this.messages[this.messages.length - 1])?.text ?? '';
  }

  outcome({ code, stderr }) {
    const text = this.text();
    if (this.completed && text) return { isError: false, text, usage: this.usage, threadId: this.threadId };
    const reason = this.failure ?? this.errors[this.errors.length - 1] ?? lastLine(stderr) ?? (code ? `O Codex saiu com o código ${code}.` : 'O Codex terminou sem responder.');
    return { isError: true, text: explain(reason), usage: this.usage, threadId: this.threadId };
  }
}

function usageOf(raw) {
  if (!raw) return undefined;
  return {
    input: Number(raw.input_tokens) || 0,
    cached: Number(raw.cached_input_tokens) || 0,
    output: Number(raw.output_tokens) || 0,
    reasoning: Number(raw.reasoning_output_tokens) || 0,
  };
}

function lastLine(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((one) => one.trim())
    .filter(Boolean);
  return lines[lines.length - 1];
}

function explain(message) {
  return AUTH.test(message) ? `${LOGIN_HINT} (${message})` : message;
}

/** Runs one non-interactive, read-only review and resolves with the answer; never rejects. */
function runCodex({ prompt, folder, spawn = childProcess.spawn, onEvent, timeout = TIMEOUT, platform, env, exists } = {}) {
  const started = Date.now();
  const args = codexArgs({ folder, model: model() });
  const resolved = resolveCommand(executable(), { platform, env, exists });
  return new Promise((resolve) => {
    const events = new CodexEvents(onEvent);
    let stderr = '';
    let settled = false;
    let timer;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...outcome, ms: Date.now() - started });
    };
    let child;
    try {
      child = resolved.shell
        ? spawn([resolved.command, ...args].map(quoteForCmd).join(' '), [], { cwd: folder, env: env ?? process.env, windowsHide: true, shell: true })
        : spawn(resolved.command, args, { cwd: folder, env: env ?? process.env, windowsHide: true });
    } catch (error) {
      return finish(startFailure(error));
    }
    timer = setTimeout(() => {
      child.kill?.();
      finish({ isError: true, text: `O Codex passou de ${Math.round(timeout / 60000)} min e foi interrompido.` });
    }, timeout);
    timer.unref?.();
    child.stdout.setEncoding?.('utf8');
    child.stderr.setEncoding?.('utf8');
    child.stdout.on('data', (chunk) => events.feed(String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => finish(startFailure(error)));
    child.on('close', (code) => {
      events.end();
      if (resolved.shell && code !== 0 && !events.messages.length && /not recognized|não é reconhecido/i.test(stderr)) return finish({ isError: true, notInstalled: true, text: `O Codex CLI não foi encontrado. ${INSTALL_HINT}` });
      finish(events.outcome({ code, stderr }));
    });
    child.stdin.on?.('error', () => {});
    child.stdin.end(prompt);
  });
}

function startFailure(error) {
  if (error.code === 'ENOENT') return { isError: true, notInstalled: true, text: `O Codex CLI não foi encontrado. ${INSTALL_HINT}` };
  return { isError: true, text: `Não consegui iniciar o Codex: ${error.message ?? error}` };
}

async function loadDiff(pr) {
  try {
    const { run } = require('../process');
    const diff = await run('gh', ['pr', 'diff', pr.url]);
    return diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n… (diff cortado em ${MAX_DIFF} caracteres; leia o resto pelos arquivos)` : diff;
  } catch {
    return '';
  }
}

/** The Codex sandbox has no network, so the diff goes in the prompt and the code is read from the folder. */
function codexPrompt(pr, { worktree, diff } = {}) {
  const extra = (config().get('extraContext') ?? '').trim();
  const where = worktree
    ? `O código da PR no head (${String(worktree.sha ?? '').slice(0, 12)}) está na pasta de trabalho desta execução: leia os arquivos por lá.`
    : pr.path
      ? 'A pasta de trabalho é o clone local do repositório, que pode estar em outra branch: confie no diff abaixo para saber o que mudou.'
      : 'Não há clone local: revise pelo diff abaixo.';
  return [
    `Revise a pull request ${pr.url} (${pr.nameWithOwner ?? pr.repo} #${pr.number}: "${pr.title ?? ''}"), de @${pr.author ?? ''}, ${pr.head ?? ''} → ${pr.base ?? ''}.`,
    'Procure bugs, quebras das regras do repositório, riscos de produção e testes que faltam. Aponte arquivo e linha.',
    where,
    'Esta revisão é só leitura: não altere arquivos, não faça commit nem troque de branch. Você não tem rede: use os arquivos da pasta e o diff abaixo.',
    'Responda em markdown.',
    VERDICT_RULE,
    findingsRule(),
    languageRule() || 'Responda em pt-BR.',
    pr.rules?.text,
    extra && fill(extra, pr),
    diff ? `Diff da PR:\n\n\`\`\`diff\n${diff}\n\`\`\`` : 'Não consegui baixar o diff: compare a branch da PR com a base pelo git, na pasta de trabalho.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

module.exports = { codexArgs, resolveCommand, quoteForCmd, CodexEvents, runCodex, codexPrompt, loadDiff, usageOf, INSTALL_HINT, LOGIN_HINT };

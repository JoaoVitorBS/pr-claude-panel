const Consensus = require('../../media/consensus');
const codex = require('./codex');
const { config, verdictOf } = require('../claude');

function reviewEngines(value) {
  return Consensus.engines(value ?? config().get('reviewEngines'));
}

function codexRequest(worktree) {
  const head = worktree?.sha ? ` no head ${worktree.sha.slice(0, 12)}` : '';
  return `Revisão pelo Codex, só leitura${head}, com as regras do repositório, o veredito e os achados na linha.`;
}

async function codexTurn(session, pr, { worktree, runner }) {
  const model = (config().get('codexModel') ?? '').trim() || undefined;
  const index = session.push({ role: 'codex', state: 'running', model, at: Date.now() });
  let commands = 0;
  const diff = await (runner.loadDiff ?? codex.loadDiff)(pr);
  const outcome = await (runner.run ?? codex.runCodex)({
    prompt: codex.codexPrompt(pr, { worktree, diff }),
    folder: worktree?.folder ?? pr.path ?? session.cwd,
    onEvent: (event) => {
      if (event.type === 'item.started' && event.item?.type === 'command_execution') session.patch(index, { commands: ++commands });
    },
  });
  session.patch(index, { state: 'done', isError: Boolean(outcome.isError), notInstalled: outcome.notInstalled, text: outcome.text, usage: outcome.usage, ms: outcome.ms });
  return outcome;
}

async function claudeTurn(session) {
  await session.idle();
  return session.lastResult ?? { isError: true, text: 'O Claude parou antes de terminar.' };
}

/**
 * Runs the chosen engines on one PR inside its chat. With both, they run in parallel and a
 * consensus item closes the turn; the outcome carries the verdict the batch and the log record.
 */
async function runEngines({ session, pr, text, worktree, engines, runner = {} }) {
  const list = reviewEngines(engines);
  const withClaude = list.includes('claude');
  const withCodex = list.includes('codex');
  if (withClaude) {
    session.lastResult = undefined;
    await session.send(text, { review: true, worktree, wrapUp: true });
  } else {
    session.push({ role: 'user', text: codexRequest(worktree), at: Date.now() });
  }
  const [claudeResult, codexResult] = await Promise.all([withClaude ? claudeTurn(session) : undefined, withCodex ? codexTurn(session, pr, { worktree, runner }) : undefined]);
  if (withClaude && withCodex) {
    const item = Consensus.build({ claude: claudeResult, codex: codexResult });
    session.push(item);
    const ok = !claudeResult.isError || !codexResult.isError;
    return { ok, verdict: ok ? item.verdict : undefined, cost: claudeResult.cost, ms: Math.max(claudeResult.ms ?? 0, codexResult.ms ?? 0), usage: codexResult.usage, error: ok ? undefined : `${claudeResult.text} · ${codexResult.text}` };
  }
  const only = claudeResult ?? codexResult;
  const ok = !only.isError;
  return { ok, verdict: ok ? verdictOf(only.text) : undefined, cost: only.cost, ms: only.ms, usage: only.usage, error: ok ? undefined : only.text };
}

/** Chat entry point: the review keeps running after the webview gets its answer. */
function startChatReview({ session, pr, text, worktree, engines, reviews, url, oid, runner }) {
  return runEngines({ session, pr, text, worktree, engines, runner })
    .then((outcome) => {
      if (outcome.ok && oid) reviews?.record(url, { oid, verdict: outcome.verdict });
      return outcome;
    })
    .catch((error) => {
      session.push({ role: 'error', text: `A revisão falhou: ${error.message ?? error}` });
      return { ok: false, error: error.message ?? String(error) };
    });
}

module.exports = { reviewEngines, runEngines, startChatReview, codexRequest };

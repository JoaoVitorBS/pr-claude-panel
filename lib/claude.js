const vscode = require('vscode');
const path = require('path');

const { readOnlyArgs, readOnlyReview } = require('./readonly');

const TEMPLATE_KEYS = {
  summary: 'summaryPrompt',
  ci: 'ciPrompt',
  gitflow: 'gitflowPrompt',
  checkout: 'checkoutPrompt',
  conflict: 'conflictPrompt',
  delta: 'deltaReviewPrompt',
};

function config() {
  return vscode.workspace.getConfiguration('prClaude');
}

function fill(template, pr) {
  const values = {
    url: pr.url,
    number: String(pr.number),
    title: pr.title ?? '',
    owner: pr.owner ?? '',
    repo: pr.repo ?? '',
    author: pr.author ?? '',
    base: pr.base ?? '',
    head: pr.head ?? '',
    path: pr.path ?? '',
    old: pr.reviewedOid ?? '',
    new: pr.headOid ?? '',
  };
  return template.replace(/\$\{(\w+)\}/g, (match, name) => values[name] ?? match);
}

function reviewTemplate(repo) {
  const prompts = config().get('reviewPrompts') ?? {};
  const byRepo = Object.entries(prompts).find(([name]) => name.toLowerCase() === (repo ?? '').toLowerCase());
  return byRepo ? byRepo[1] : (prompts['*'] ?? '/code-review ${url}');
}

function promptFor(kind, pr, question) {
  if (kind === 'review') return fill(question || reviewTemplate(pr.repo), pr);
  if (kind === 'ask') return `Sobre a PR ${pr.url} ("${pr.title ?? ''}"): ${question}`;
  const key = TEMPLATE_KEYS[kind];
  if (!key) throw new Error(`pedido desconhecido: ${kind}`);
  const prompt = fill(config().get(key), pr);
  const hint = kind === 'ci' ? (config().get('observabilityHint') ?? '').trim() : '';
  return hint ? `${prompt}

${fill(hint, pr)}` : prompt;
}

function languageRule() {
  const language = (config().get('responseLanguage') ?? '').trim();
  if (!language) return '';
  return `Responda inteiramente em ${language}: textos, títulos, listas de achados, cenários de falha, resumos e relatórios, mesmo quando o comando, a skill ou o modelo de saída estiverem em inglês. Só código, caminhos, nomes de arquivo, comandos e identificadores ficam como estão.`;
}

const VERDICT_RULE =
  'Quando terminar uma revisão desta PR, feche com uma última linha exatamente em um destes formatos, sem nada depois: "Veredito: APROVAR", "Veredito: PEDIR MUDANÇAS" ou "Veredito: COMENTAR". APROVAR só quando não houver achado que impeça o merge; PEDIR MUDANÇAS quando houver bug, quebra de regra do projeto ou risco que precisa ser corrigido antes; COMENTAR quando só houver sugestões ou dúvidas.';

const DEFAULT_LINE_COMMENT_STYLE =
  'Escreva informal, direto, como um colega de time, em três partes curtas: o que está errado naquela linha; a regra que isso quebra, citando o arquivo de regra do repositório quando houver (AGENTS.md, CLAUDE.md, uma ADR, a techspec); e como deveria ficar, com o trecho de código quando ajudar. Sem emoji, sem cabeçalho e sem repetir o caminho do arquivo.';

function findingsRule() {
  const style = (config().get('lineCommentStyle') ?? '').trim() || DEFAULT_LINE_COMMENT_STYLE;
  return [
    'Na mesma revisão, logo antes da linha do veredito, devolva os achados que apontam para uma linha de código num bloco cercado com a linguagem "achados", contendo só um array JSON válido, assim:',
    '```achados',
    '[{"path":"src/app.ts","line":42,"side":"RIGHT","severity":"alta","body":"..."}]',
    '```',
    'path é o caminho do arquivo a partir da raiz do repositório, como aparece no diff da PR. line é o número da linha no arquivo depois da mudança, com side RIGHT; use side LEFT, com o número da linha antiga, só para apontar uma linha removida. Aponte de preferência uma linha que aparece no diff (adicionada ou de contexto de um hunk). severity é "crítica" (segurança, perda de dado, quebra em produção), "alta" (bug provável ou quebra de regra que o repositório trata como lei), "média" ou "baixa". Achado sem linha específica fica só no texto. Sem achados de linha, devolva o bloco com [].',
    `body é o comentário que vai na linha, em markdown: ${style}`,
    'Com o bloco, o texto acima dele serve de resumo da revisão: o que foi conferido e cada achado em uma linha, sem repetir o body inteiro. Escape quebras de linha e aspas dentro das strings do JSON.',
  ].join('\n');
}

const VERDICT = /Veredito:\s*\**\s*(APROVAR|PEDIR MUDAN[ÇC]AS|COMENTAR)/i;

function verdictOf(text) {
  const match = VERDICT.exec(String(text ?? ''));
  if (!match) return undefined;
  const word = match[1].toUpperCase();
  if (word === 'APROVAR') return 'approve';
  if (word.startsWith('PEDIR')) return 'requestChanges';
  return 'comment';
}

function withContext(prompt, pr) {
  const parts = [prompt];
  const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (pr.path && (!firstFolder || path.resolve(pr.path) !== path.resolve(firstFolder))) {
    parts.push(`Repositório local: ${pr.path}`);
  }
  const extra = (config().get('extraContext') ?? '').trim();
  if (extra) parts.push(fill(extra, pr));
  if (pr.rulesText) parts.push(pr.rulesText);
  const language = languageRule();
  if (language) parts.push(language);
  return parts.join('\n\n');
}

async function openInPanel(text) {
  await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', undefined, text);
}

function openInTerminal(pr, text, review) {
  const terminal = vscode.window.createTerminal({
    name: `Claude · ${pr.repo} #${pr.number}`,
    cwd: pr.path,
    shellPath: config().get('claudeExecutable') || 'claude',
    shellArgs: review && readOnlyReview() ? [text, ...readOnlyArgs()] : [text],
    iconPath: new vscode.ThemeIcon('sparkle'),
  });
  terminal.show();
}

function buildPrompt(kind, pr, question, target) {
  const where = target ?? config().get('claudeTarget') ?? 'panel';
  const inRepo = where === 'terminal' && pr.path;
  return withContext(promptFor(kind, pr, question), inRepo ? { ...pr, path: undefined } : pr);
}

async function deliver(pr, text, target, { review = false } = {}) {
  const where = target ?? config().get('claudeTarget') ?? 'panel';
  if (where === 'terminal' && pr.path) return openInTerminal(pr, text, review);
  if (where === 'terminal') {
    vscode.window.showWarningMessage(`O repositório ${pr.repo} não está aberto neste workspace; abrindo o Claude no painel.`);
  }
  return openInPanel(text);
}

async function sendToClaude(pr, kind, question, target) {
  return deliver(pr, buildPrompt(kind, pr, question, target), target, { review: kind === 'review' });
}

async function gitApi() {
  const git = vscode.extensions.getExtension('vscode.git');
  if (!git) return undefined;
  return (git.isActive ? git.exports : await git.activate()).getAPI(1);
}

const REMOTE = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i;
const folderRemotes = new Map();

async function workspaceFolderFor(target) {
  const { execFile } = require('child_process');
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const where = folder.uri.fsPath;
    if (!folderRemotes.has(where)) {
      const url = await new Promise((resolve) =>
        execFile('git', ['remote', 'get-url', 'origin'], { cwd: where, windowsHide: true, timeout: 10000 }, (error, stdout) => resolve(error ? '' : stdout.trim())),
      );
      folderRemotes.set(where, REMOTE.exec(url)?.[1]?.toLowerCase() ?? '');
    }
    if (folderRemotes.get(where) === target) return where;
  }
  return undefined;
}

async function findRepositoryPath(owner, repo) {
  if (!owner || !repo) return undefined;
  const target = `${owner}/${repo}`.toLowerCase();
  const api = await gitApi();
  const match = api?.repositories.find((repository) =>
    repository.state.remotes.some((remote) =>
      [remote.fetchUrl, remote.pushUrl].some((url) => url && url.toLowerCase().replace(/\.git$/, '').endsWith(target)),
    ),
  );
  return match?.rootUri.fsPath ?? (await workspaceFolderFor(target));
}

module.exports = { config, fill, languageRule, verdictOf, VERDICT_RULE, findingsRule, DEFAULT_LINE_COMMENT_STYLE, promptFor, buildPrompt, deliver, sendToClaude, gitApi, findRepositoryPath };

const { config } = require('./claude');
const { run } = require('./process');

const TREE_TTL = 10 * 60 * 1000;
const trees = new Map();
const contexts = new Map();

const NESTED = /(^|\/)(CLAUDE|AGENTS|CONTEXT)\.md$/i;
const RULES = [
  /^\.agents\/rules\/.+\.mdc?$/i,
  /^\.claude\/rules\/.+\.md$/i,
  /^\.cursor\/rules\/.+\.mdc?$/i,
  /^\.github\/copilot-instructions\.md$/i,
];
const FLOW = [/^BRANCHING\.md$/i, /^CONTRIBUTING\.md$/i, /^\.github\/pull_request_template\.md$/i, /^RUNBOOK\.md$/i];
const DOMAIN = [/^docs\/glossary[^/]*\.md$/i, /^GLOSSARY\.md$/i, /^PRODUCTS\.md$/i, /^ARCHITECTURE\.md$/i, /^docs\/architecture[^/]*\.md$/i];
const ADR = /(^|\/)adr\/[^/]+\.md$/i;
const TASK_CODE = /\b([A-Z][A-Z0-9]+-\d+)\b/;

function ancestorsOf(files) {
  const dirs = new Set(['']);
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  return dirs;
}

function dirOf(file) {
  const at = file.lastIndexOf('/');
  return at < 0 ? '' : file.slice(0, at);
}

async function quiet(promise, fallback) {
  try {
    return await promise;
  } catch {
    return fallback;
  }
}

async function treeOf({ nameWithOwner, base, path }) {
  const key = `${nameWithOwner}@${base}`.toLowerCase();
  const cached = trees.get(key);
  if (cached && Date.now() - cached.at < TREE_TTL) return cached.files;
  let files;
  if (path) {
    await quiet(run('git', ['fetch', '--quiet', 'origin', base], path));
    const out = await quiet(run('git', ['ls-tree', '-r', '--name-only', `origin/${base}`], path), '');
    if (out.trim()) files = out.split('\n').filter(Boolean);
  }
  if (!files) {
    const out = await quiet(
      run('gh', ['api', `repos/${nameWithOwner}/git/trees/${encodeURIComponent(base)}?recursive=1`, '--jq', '.tree[] | select(.type=="blob") | .path']),
      '',
    );
    files = out.split('\n').filter(Boolean);
  }
  trees.set(key, { at: Date.now(), files });
  return files;
}

async function changedFiles(url) {
  const out = await quiet(run('gh', ['pr', 'diff', url, '--name-only']), '');
  return out.split('\n').map((one) => one.trim()).filter(Boolean);
}

async function taskFiles({ code, files, path, base }) {
  if (!code) return [];
  const lower = code.toLowerCase();
  const byName = files.filter((file) => /^\.tasks\//i.test(file) && file.toLowerCase().includes(lower));
  if (!path) return byName;
  const out = await quiet(run('git', ['grep', '-l', '-I', '-F', code, `origin/${base}`, '--', '.tasks', 'docs'], path), '');
  const byContent = out
    .split('\n')
    .map((line) => line.replace(/^[^:]+:/, '').trim())
    .filter(Boolean);
  return [...new Set([...byName, ...byContent])];
}

async function repoContext(pr) {
  if (!pr?.nameWithOwner || !pr.base) return undefined;
  const key = `${pr.url}|${pr.path ?? ''}`;
  const cached = contexts.get(key);
  if (cached && Date.now() - cached.at < TREE_TTL) return cached.value;

  const [files, changed] = await Promise.all([treeOf(pr), changedFiles(pr.url)]);
  const near = ancestorsOf(changed);
  const nested = files.filter((file) => NESTED.test(file) && near.has(dirOf(file)));
  const rootRules = nested.filter((file) => !file.includes('/') && !/CONTEXT\.md$/i.test(file));
  const dirRules = nested.filter((file) => file.includes('/') && !/CONTEXT\.md$/i.test(file));
  const contextFiles = nested.filter((file) => /CONTEXT\.md$/i.test(file));
  const code = TASK_CODE.exec(`${pr.title} ${pr.head}`)?.[1];
  const specs = await taskFiles({ code, files, path: pr.path, base: pr.base });

  const groups = [
    { id: 'rules', label: 'Regras do projeto', files: [...rootRules, ...files.filter((file) => RULES.some((re) => re.test(file)))] },
    { id: 'dirs', label: 'Regras dos diretórios alterados', files: dirRules },
    { id: 'flow', label: 'Fluxo de branches e PR', files: files.filter((file) => FLOW.some((re) => re.test(file))) },
    { id: 'domain', label: 'Domínio e linguagem', files: [...contextFiles, ...files.filter((file) => DOMAIN.some((re) => re.test(file)))] },
    { id: 'specs', label: code ? `Especificação da ${code}` : 'Especificação da demanda', files: specs.slice(0, 20) },
  ].filter((group) => group.files.length);
  const adrs = files.filter((file) => ADR.test(file));
  const adrDir = adrs.length ? dirOf(adrs[0]) : '';
  const extra = (config().get('repoContext') ?? {})[pr.repo] ?? '';

  const adrMatches = relevantAdrs(adrs, changed);
  const value = { base: pr.base, code, groups, adrs: adrs.length, adrDir, adrMatches, extra, changed: changed.length, local: Boolean(pr.path) };
  value.text = contextText(pr, value);
  contexts.set(key, { at: Date.now(), value });
  return value;
}

const STOP_WORDS = new Set(['src', 'lib', 'libs', 'apps', 'app', 'test', 'tests', 'spec', 'index', 'main', 'domain', 'application', 'infrastructure', 'server', 'web', 'shared', 'common', 'modules', 'components', 'pages', 'services', 'types', 'utils', 'entity', 'repository', 'controller', 'module', 'schema', 'docs']);

/** ADR names share words with the folders a PR touches (auth, storage, kafka…), which beats reading 94 of them. */
function relevantAdrs(adrs, changed) {
  const words = new Set();
  for (const file of changed) for (const word of file.toLowerCase().split(/[/._-]+/)) if (word.length >= 4 && !STOP_WORDS.has(word) && !/^\d+$/.test(word)) words.add(word);
  if (!words.size) return [];
  return adrs.filter((adr) => [...words].some((word) => adr.toLowerCase().split('/').pop().includes(word))).slice(0, 15);
}

function contextText(pr, ctx) {
  if (!ctx.groups.length && !ctx.adrs && !ctx.extra) {
    return `O repositório ${pr.nameWithOwner} não tem arquivos de regra (CLAUDE.md, AGENTS.md, CONTEXT.md, glossário) na branch ${ctx.base}. Revise pelo código e pelo histórico da branch.`;
  }
  const read = ctx.local
    ? `git show origin/${ctx.base}:<arquivo>`
    : `gh api "repos/${pr.nameWithOwner}/contents/<arquivo>?ref=${ctx.base}" -H "Accept: application/vnd.github.raw"`;
  const lines = [
    `Regras e contexto de ${pr.nameWithOwner}, tirados da branch base \`${ctx.base}\`, que é a fonte da verdade para esta PR (a cópia local pode estar em outra branch e o CLAUDE.md carregado sozinho pode estar desatualizado).`,
    `Antes de revisar ou responder, leia os arquivos abaixo com \`${read}\` e aplique-os. Um achado que contrarie uma regra cita o arquivo da regra.`,
  ];
  for (const group of ctx.groups) lines.push(`- ${group.label}: ${group.files.join(', ')}`);
  if (ctx.adrs) lines.push(`- Decisões de arquitetura: ${ctx.adrs} ADRs em ${ctx.adrDir}/ — leia as que tocam os arquivos alterados.`);
  if (ctx.adrMatches?.length) lines.push(`- ADRs cujo nome casa com os arquivos alterados (comece por elas): ${ctx.adrMatches.join(', ')}`);
  if (ctx.extra) lines.push(fillExtra(ctx.extra, pr));
  return lines.join('\n');
}

function fillExtra(text, pr) {
  return text.replace(/\$\{(\w+)\}/g, (match, key) => (pr[key] !== undefined ? String(pr[key]) : match));
}

module.exports = { repoContext };

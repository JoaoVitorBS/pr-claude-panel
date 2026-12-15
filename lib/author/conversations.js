const BOT = /\[bot\]$|^(github-actions|dependabot|renovate|codecov|sonarcloud|sonarqubecloud|vercel|netlify|coderabbitai)$/i;
const COAUTHOR = /^\s*co-authored-by:.*$/gim;
const MAX_EXCERPT = 1500;

const lower = (value) => String(value ?? '').toLowerCase();
const isBot = (login) => BOT.test(String(login ?? ''));
const clip = (text, size) => (String(text ?? '').length > size ? `${String(text).slice(0, size)}…` : String(text ?? ''));

/** Review threads still open and top-level comments that arrived after the author's last answer, from people (not bots). */
function openConversations(detail) {
  const author = lower(detail.author);
  const threads = (detail.threads ?? [])
    .filter((thread) => !thread.resolved && thread.comments?.length)
    .filter((thread) => lower(thread.comments[thread.comments.length - 1].login) !== author)
    .filter((thread) => thread.comments.some((one) => lower(one.login) !== author && !isBot(one.login)))
    .map((thread) => ({
      kind: 'thread',
      id: thread.id,
      who: thread.comments.find((one) => lower(one.login) !== author)?.login ?? thread.comments[0].login,
      path: thread.path,
      line: thread.line,
      outdated: Boolean(thread.outdated),
      url: thread.comments[0].url,
      comments: thread.comments.map((one) => ({ login: one.login, body: one.body ?? '', at: one.at })),
    }));
  const timeline = detail.timeline ?? [];
  const answeredAt = Math.max(0, ...timeline.filter((event) => event.type === 'IssueComment' && lower(event.actor?.login) === author).map((event) => Date.parse(event.at) || 0));
  const comments = timeline
    .filter((event) => event.type === 'IssueComment' || (event.type === 'PullRequestReview' && String(event.body ?? '').trim()))
    .filter((event) => lower(event.actor?.login) !== author && !isBot(event.actor?.login))
    .filter((event) => (Date.parse(event.at) || 0) > answeredAt)
    .map((event) => ({
      kind: 'comment',
      id: event.id,
      who: event.actor.login,
      review: event.type === 'PullRequestReview' ? event.state : undefined,
      url: event.url,
      comments: [{ login: event.actor.login, body: event.body ?? '', at: event.at }],
    }));
  return [...threads, ...comments].map((item, index) => ({ ...item, key: `c${index + 1}` }));
}

function place(item) {
  if (item.kind !== 'thread') return item.review === 'CHANGES_REQUESTED' ? 'review pedindo mudanças' : 'comentário geral da PR';
  return `${item.path}${item.line ? `:${item.line}` : ''}${item.outdated ? ' (linha desatualizada)' : ''}`;
}

function conversationText(item) {
  const lines = item.comments.map((one) => `@${one.login}: ${clip(one.body.trim(), MAX_EXCERPT)}`);
  return [`### ${item.key} · ${place(item)}`, ...lines].join('\n');
}

/** Last block fenced with the given language; a longer fence (````) lets the content carry ``` inside. */
function fencedBlock(text, language) {
  const pattern = new RegExp(`(\`{3,})[ \\t]*${language}[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n?[ \\t]*\\1(?!\`)`, 'gi');
  const matches = [...String(text ?? '').matchAll(pattern)];
  if (!matches.length) return undefined;
  return matches[matches.length - 1][2];
}

function header(pr) {
  return `PR ${pr.url} (${pr.nameWithOwner ?? pr.repo} #${pr.number}: "${pr.title ?? ''}"), de @${pr.author}, ${pr.head} → ${pr.base}.`;
}

function repliesPrompt(pr, items) {
  return [
    `Sou o autor da ${header(pr)} Estas conversas da revisão estão abertas esperando a minha resposta:`,
    items.map(conversationText).join('\n\n'),
    'Para cada uma, leia o código citado no head da PR e sugira a resposta que eu daria: concorde e diga o que vou mudar, explique por que o código está certo, ou peça esclarecimento. Direto, como um colega de time, em markdown, sem emoji e sem repetir a pergunta. Não prometa o que o código não sustenta.',
    'Não publique nada: eu reviso e publico pelo painel. Feche a resposta com um bloco cercado com a linguagem "respostas" contendo só um array JSON, um item por conversa, assim:',
    '```respostas\n[{"id":"c1","body":"...","resolve":false}]\n```',
    'id é o código da conversa (c1, c2…). body é a resposta; deixe "" quando não há o que responder (ex.: só um elogio ou aviso de bot). resolve é true só quando a conversa de linha fica resolvida com essa resposta (ex.: concordou e é trivial). Escape quebras de linha e aspas dentro das strings.',
  ].join('\n\n');
}

function parseReplies(text, items) {
  const block = fencedBlock(text, 'respostas');
  const byKey = new Map(items.map((item) => [item.key, item]));
  if (block === undefined) return { items: items.map((item) => ({ ...item, body: '', resolve: false })), error: 'O Claude não devolveu o bloco de respostas.' };
  let list;
  try {
    list = JSON.parse(block.trim() || '[]');
  } catch (error) {
    return { items: items.map((item) => ({ ...item, body: '', resolve: false })), error: `O bloco de respostas não é JSON válido: ${error.message}` };
  }
  const answers = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    const key = String(raw?.id ?? raw?.key ?? '').trim();
    if (!byKey.has(key)) continue;
    answers.set(key, { body: String(raw.body ?? '').trim(), resolve: Boolean(raw.resolve) && byKey.get(key).kind === 'thread' });
  }
  return { items: items.map((item) => ({ ...item, body: '', resolve: false, ...answers.get(item.key) })) };
}

/** Top-level comments have no thread: the reply quotes the start of what it answers. */
function replyBody(item, body) {
  if (item.kind === 'thread') return body;
  const first = String(item.comments[0]?.body ?? '')
    .trim()
    .split('\n')
    .filter((line) => line.trim())
    .slice(0, 2)
    .map((line) => `> ${clip(line, 200)}`)
    .join('\n');
  return [`@${item.who}`, first, body].filter(Boolean).join('\n\n');
}

function stripCoauthors(message) {
  return String(message ?? '')
    .replace(COAUTHOR, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const COMMIT_RULE =
  'Feche com um bloco cercado com a linguagem "commit" contendo só a mensagem de commit sugerida: primeira linha no padrão Conventional Commits (fix:, feat:, refactor:…), no idioma das respostas, e um corpo curto se ajudar. Sem trailer Co-Authored-By.';

function fixPrompt(pr, { kind, items, checks }) {
  if (kind === 'ci') {
    const failed = (checks ?? []).filter((one) => one.state === 'failed').map((one) => `- ${one.group ? `${one.group} / ` : ''}${one.name}${one.runId ? ` (run ${one.runId})` : ''}`);
    return [
      `O CI falhou na ${header(pr)}`,
      failed.length ? `Checks que falharam:\n${failed.join('\n')}` : '',
      `Use gh pr checks ${pr.url} e gh run view <run> --log-failed -R ${pr.nameWithOwner} para achar a causa, e corrija nesta pasta de trabalho. Rode o que for preciso para conferir (testes, lint) se o projeto permitir.`,
      'Não faça commit nem push: no fim eu vejo o diff no painel e decido. Resuma em poucas linhas o que causava a falha e o que você mudou.',
      COMMIT_RULE,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  return [
    `Sou o autor da ${header(pr)} Corrija nesta pasta de trabalho o que os revisores pediram nas conversas abaixo:`,
    items.map(conversationText).join('\n\n'),
    'Mude só o que foi pedido. Quando discordar de um pedido ou ele não fizer sentido, não mude: diga no resumo por quê. Rode os testes do que mexeu se o projeto permitir.',
    'Não faça commit nem push e não responda as conversas no GitHub: no fim eu vejo o diff no painel e decido. Resuma, por conversa (c1, c2…), o que foi feito.',
    COMMIT_RULE,
  ].join('\n\n');
}

function fixContext(pr, folder) {
  return [
    `Esta sessão corrige a pull request ${pr.url} (${pr.nameWithOwner ?? pr.repo} #${pr.number}: "${pr.title ?? ''}"), na branch ${pr.head}.`,
    `A pasta de trabalho é ${folder}: um worktree do repositório na branch da PR. Edite só arquivos dentro dela; escrita fora dela é bloqueada.`,
    'git commit, git push e qualquer escrita no GitHub (gh pr comment/review/merge, gh api com escrita) estão bloqueados nesta sessão: quem commita e envia é a pessoa, pelo painel, depois de ver o diff.',
    'Leia a PR com gh pr view, gh pr diff e gh pr checks. Responda em markdown.',
  ].join('\n');
}

function descriptionPrompt(pr, { tasks }) {
  const commits = (pr.commitList ?? []).map((one) => `- ${one.short ?? String(one.sha ?? '').slice(0, 7)} ${one.headline}`);
  const cards = (tasks ?? []).map((one) => `- ${one.code}: ${one.url}`);
  return [
    `Escreva a descrição da ${header(pr)}`,
    `Leia o diff (gh pr diff ${pr.url}) e o código no head da PR.`,
    commits.length ? `Commits:\n${commits.join('\n')}` : '',
    cards.length ? `Demanda ligada à PR (leia o card se conseguir abrir o link; se não, use só o código como referência):\n${cards.join('\n')}` : '',
    String(pr.body ?? '').trim() ? `Descrição atual, para melhorar (mantenha links, checklists e o que ela tem de útil):\n\n${pr.body.trim()}` : 'A PR ainda não tem descrição.',
    'A descrição diz o porquê da mudança, o que muda (por área, sem listar arquivo a arquivo), como testar e o risco ou o que fica de fora. Markdown, direto, sem emoji, sem inventar o que não está no diff.',
    'Não edite a PR: eu reviso e salvo pelo painel. Devolva a descrição inteira num bloco cercado com quatro crases e a linguagem "descricao", assim:',
    '````descricao\n...\n````',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function parseDescription(text) {
  const block = fencedBlock(text, 'descricao');
  if (block !== undefined) return { body: block.trim() };
  return { body: String(text ?? '').trim(), error: 'O Claude não devolveu o bloco da descrição; veio a resposta inteira.' };
}

function commitMessage(text, fallback) {
  const block = fencedBlock(text, 'commit');
  const message = stripCoauthors(block ?? '');
  return message || fallback;
}

/** The answer without the machine blocks, to show next to the diff. */
function summaryOf(text) {
  return String(text ?? '')
    .replace(/(`{3,})[ \t]*(commit|respostas|descricao)[ \t]*\r?\n[\s\S]*?\r?\n?[ \t]*\1(?!`)/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = {
  openConversations,
  repliesPrompt,
  parseReplies,
  replyBody,
  fixPrompt,
  fixContext,
  descriptionPrompt,
  parseDescription,
  commitMessage,
  stripCoauthors,
  summaryOf,
  fencedBlock,
  isBot,
};

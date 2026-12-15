/**
 * Mensagens curtas, em pt-BR, dos avisos enviados ao Slack e ao Teams, e o formato de cada canal.
 * Uma mensagem é `{ headline, lines, url, action }`; cada linha é texto ou `{ label, url, text }`.
 */

const ConnectorEvent = {
  ReviewDone: 'reviewDone',
  BatchDone: 'batchDone',
  ReviewReceived: 'reviewReceived',
  CiFailed: 'ciFailed',
};

const ReviewKind = {
  Approved: 'approved',
  ChangesRequested: 'changesRequested',
};

const VERDICTS = { approve: 'Aprovar', requestChanges: 'Pedir mudanças', comment: 'Comentar' };
const BATCH_LINES = 10;
const OPEN_PULL = 'Abrir a PR';

function money(usd) {
  return `US$ ${(Number(usd) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function pullName({ url, repo, number }) {
  const match = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/i.exec(url ?? '');
  return `${repo || match?.[1] || 'PR'} #${number ?? match?.[2] ?? '?'}`;
}

function verdictLabel(verdict) {
  return VERDICTS[verdict] ?? 'sem veredito';
}

function reviewDone({ url, verdict, cost, title }) {
  const spent = typeof cost === 'number' ? ` · ${money(cost)}` : '';
  return {
    headline: `Claude terminou a revisão de ${pullName({ url })}`,
    lines: [title, `Veredito: ${verdictLabel(verdict)}${spent}`].filter(Boolean),
    url,
    action: OPEN_PULL,
  };
}

function batchDone({ items }) {
  const failed = items.filter((item) => item.failed);
  const counts = Object.keys(VERDICTS)
    .map((verdict) => [verdict, items.filter((item) => !item.failed && item.verdict === verdict).length])
    .filter(([, count]) => count)
    .map(([verdict, count]) => `${count} ${verdictLabel(verdict).toLowerCase()}`);
  if (failed.length) counts.push(`${failed.length} com falha`);
  const measured = items.filter((item) => typeof item.cost === 'number');
  if (measured.length) counts.push(money(measured.reduce((sum, item) => sum + item.cost, 0)));
  const lines = items.slice(0, BATCH_LINES).map((item) => ({ label: pullName(item), url: item.url, text: item.failed ? 'falhou' : verdictLabel(item.verdict) }));
  if (items.length > BATCH_LINES) lines.push(`e mais ${items.length - BATCH_LINES}`);
  return {
    headline: `Revisão em lote terminou: ${items.length} PRs`,
    lines: [counts.join(' · '), ...lines].filter(Boolean),
  };
}

function reviewReceived({ pr, kind, by }) {
  const what = kind === ReviewKind.Approved ? 'aprovação' : 'pedido de mudança';
  return {
    headline: `Sua PR ${pullName(pr)} recebeu ${what} de ${by}`,
    lines: [pr.title].filter(Boolean),
    url: pr.url,
    action: OPEN_PULL,
  };
}

function ciFailed({ pr }) {
  return {
    headline: `CI falhou na sua PR ${pullName(pr)}`,
    lines: [pr.title].filter(Boolean),
    url: pr.url,
    action: OPEN_PULL,
  };
}

function testMessage() {
  return {
    headline: 'Aviso de teste do PR Panel for Claude Code',
    lines: ['Se você está lendo isto, os avisos das PRs chegam neste canal.'],
  };
}

function slackEscape(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function slackLine(line) {
  if (typeof line === 'string') return slackEscape(line);
  return `• <${line.url}|${slackEscape(line.label)}>${line.text ? ` — ${slackEscape(line.text)}` : ''}`;
}

/** Corpo do Incoming Webhook do Slack: texto em mrkdwn, sem prévia de link. */
function slackPayload(message) {
  const parts = [`*${slackEscape(message.headline)}*`, ...(message.lines ?? []).map(slackLine)];
  if (message.url) parts.push(`<${message.url}|${slackEscape(message.action ?? OPEN_PULL)}>`);
  return { text: parts.join('\n'), unfurl_links: false, unfurl_media: false };
}

function teamsLine(line) {
  if (typeof line === 'string') return line;
  return `[${line.label}](${line.url})${line.text ? ` — ${line.text}` : ''}`;
}

/** Cartão adaptável: o formato que o Workflows do Teams e o Incoming Webhook antigo aceitam. */
function teamsPayload(message) {
  const body = [
    { type: 'TextBlock', text: message.headline, weight: 'Bolder', wrap: true },
    ...(message.lines ?? []).map((line) => ({ type: 'TextBlock', text: teamsLine(line), wrap: true, spacing: 'Small' })),
  ];
  const actions = message.url ? [{ type: 'Action.OpenUrl', title: message.action ?? OPEN_PULL, url: message.url }] : [];
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body, actions },
      },
    ],
  };
}

module.exports = { ConnectorEvent, ReviewKind, money, reviewDone, batchDone, reviewReceived, ciFailed, testMessage, slackPayload, teamsPayload };

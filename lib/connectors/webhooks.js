/**
 * Canais de aviso por webhook de entrada (Slack e Teams). A URL do webhook é segredo: vive só no
 * SecretStorage do VS Code (`context.secrets`), nunca nas configurações nem em log ou mensagem.
 */
const { slackPayload, teamsPayload } = require('./messages');

const TIMEOUT_MS = 10 * 1000;

const CHANNELS = {
  slack: {
    label: 'Slack',
    key: 'prClaude.connectors.slack',
    render: slackPayload,
    prompt: 'URL do Incoming Webhook do Slack (https://hooks.slack.com/services/…). Fica no cofre de segredos do VS Code.',
  },
  teams: {
    label: 'Teams',
    key: 'prClaude.connectors.teams',
    render: teamsPayload,
    prompt: 'URL do fluxo do Workflows "Quando uma solicitação de webhook do Teams for recebida" (ou do Incoming Webhook). Fica no cofre de segredos do VS Code.',
  },
};

function validateWebhookUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    return 'Cole a URL completa do webhook.';
  }
  return url.protocol === 'https:' ? undefined : 'O endereço do webhook precisa começar com https://.';
}

async function postJson({ url, payload }) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.ok) return;
  const body = String(await response.text().catch(() => '')).trim().slice(0, 200);
  throw new Error(`HTTP ${response.status}${body ? ` ${body}` : ''}`);
}

/** Erro de rede sem a URL: a mensagem do fetch pode carregar o endereço, que é o segredo. */
function safeError(error, url) {
  const text = String(error?.message ?? error);
  return url ? text.split(url).join('<webhook>') : text;
}

class Webhooks {
  constructor(secrets) {
    this.secrets = secrets;
    this.connected = new Set();
  }

  async load() {
    for (const [kind, channel] of Object.entries(CHANNELS)) {
      if (await this.secrets.get(channel.key)) this.connected.add(kind);
      else this.connected.delete(kind);
    }
    return this.connected;
  }

  async connect({ kind, url }) {
    const problem = validateWebhookUrl(url);
    if (problem) throw new Error(problem);
    await this.secrets.store(CHANNELS[kind].key, String(url).trim());
    this.connected.add(kind);
  }

  async disconnect(kind) {
    await this.secrets.delete(CHANNELS[kind].key);
    this.connected.delete(kind);
  }

  /** Envia a mensagem a cada canal conectado; devolve `{ kind, label, error? }` por canal, sem lançar. */
  async send(message) {
    return Promise.all(
      [...this.connected].map(async (kind) => {
        const channel = CHANNELS[kind];
        const url = await this.secrets.get(channel.key);
        if (!url) {
          this.connected.delete(kind);
          return { kind, label: channel.label, error: 'desconectado' };
        }
        try {
          await postJson({ url, payload: channel.render(message) });
          return { kind, label: channel.label };
        } catch (error) {
          return { kind, label: channel.label, error: safeError(error, url) };
        }
      }),
    );
  }
}

module.exports = { Webhooks, CHANNELS, validateWebhookUrl };

/**
 * Conectores: avisos no Slack e no Teams e o card do roadmap movido no merge. Liga os eventos que a
 * extensão já produz (revisão em lote, registro de revisões, consulta de notificações) aos canais.
 */
const vscode = require('vscode');

const { config } = require('../claude');
const { taskSettings } = require('../tasks');
const messages = require('./messages');
const { BatchSummary } = require('./batch-summary');
const { PullWatcher, WatchEvent } = require('./watcher');
const { RoadmapMover, hasUpdate } = require('./roadmap');
const { Webhooks, CHANNELS, validateWebhookUrl } = require('./webhooks');

const { ConnectorEvent } = messages;
const WARN_EVERY_MS = 10 * 60 * 1000;
const SEND_TEST = 'Enviar aviso de teste';

function enabledEvents() {
  return new Set(config().get('connectors.events') ?? []);
}

class Connectors {
  constructor({ context, hub, notifier }) {
    this.context = context;
    this.hub = hub;
    this.notifier = notifier;
    this.webhooks = new Webhooks(context.secrets);
    this.summary = new BatchSummary();
    this.warned = new Map();
    this.watcher = new PullWatcher({ state: context.globalState, needed: () => this.watchNeeded() });
    this.roadmap = new RoadmapMover({ follow: (target) => this.watcher.follow(target) });
  }

  watchNeeded() {
    const events = enabledEvents();
    const notify = this.webhooks.connected.size > 0 && (events.has(ConnectorEvent.ReviewReceived) || events.has(ConnectorEvent.CiFailed));
    return notify || hasUpdate(taskSettings().api);
  }

  start() {
    const subscriptions = this.context.subscriptions;
    subscriptions.push(
      this.hub.batch.onChange((items) => this.onBatch(items)),
      this.hub.reviews.onChange((all, detail) => this.onReview(detail)),
      this.watcher.onEvent((event) => this.onWatch(event)),
    );
    if (this.notifier) subscriptions.push(this.notifier.subscribe(() => this.watcher.check()));
    if (this.context.secrets.onDidChange) subscriptions.push(this.context.secrets.onDidChange(() => this.webhooks.load()));
    const command = (id, handler) => subscriptions.push(vscode.commands.registerCommand(id, handler));
    command('prClaude.connectSlack', () => this.connect('slack'));
    command('prClaude.connectTeams', () => this.connect('teams'));
    command('prClaude.disconnectConnector', () => this.disconnect());
    command('prClaude.testConnectors', () => this.test());
    return this.webhooks.load();
  }

  onBatch(items) {
    const done = this.summary.observe(items);
    if (done && done.items.length > 1) this.announce({ event: ConnectorEvent.BatchDone, message: messages.batchDone(done) });
  }

  onReview(detail) {
    if (!detail?.url) return;
    if (enabledEvents().has(ConnectorEvent.BatchDone) && this.summary.covers(detail.url)) return;
    this.announce({ event: ConnectorEvent.ReviewDone, message: messages.reviewDone(detail) });
  }

  onWatch(event) {
    if (event.type === WatchEvent.Merged) return this.roadmap.onMerged(event.pr);
    if (event.type === WatchEvent.ReviewReceived) return this.announce({ event: ConnectorEvent.ReviewReceived, message: messages.reviewReceived(event) });
    if (event.type === WatchEvent.CiFailed) return this.announce({ event: ConnectorEvent.CiFailed, message: messages.ciFailed(event) });
    return undefined;
  }

  async announce({ event, message }) {
    if (!this.webhooks.connected.size || !enabledEvents().has(event)) return [];
    const results = await this.webhooks.send(message);
    for (const result of results.filter((one) => one.error)) this.warn(result);
    return results;
  }

  warn({ kind, label, error }) {
    const last = this.warned.get(kind) ?? 0;
    if (Date.now() - last < WARN_EVERY_MS) return;
    this.warned.set(kind, Date.now());
    vscode.window.showWarningMessage(`Aviso no ${label} não foi entregue: ${error}`);
  }

  async connect(kind) {
    const channel = CHANNELS[kind];
    const url = await vscode.window.showInputBox({
      title: `Conectar o ${channel.label}`,
      prompt: channel.prompt,
      password: true,
      ignoreFocusOut: true,
      validateInput: validateWebhookUrl,
    });
    if (!url) return;
    await this.webhooks.connect({ kind, url });
    const choice = await vscode.window.showInformationMessage(
      `${channel.label} conectado. A URL do webhook ficou no cofre de segredos do VS Code, fora das configurações.`,
      SEND_TEST,
    );
    if (choice === SEND_TEST) await this.test();
  }

  async disconnect() {
    const connected = [...this.webhooks.connected];
    if (!connected.length) return vscode.window.showInformationMessage('Nenhum canal de aviso conectado.');
    const picked = await vscode.window.showQuickPick(
      connected.map((kind) => ({ label: CHANNELS[kind].label, kind })),
      { title: 'Desconectar canal de aviso', placeHolder: 'Qual canal desconectar? A URL do webhook é apagada do cofre.' },
    );
    if (!picked) return undefined;
    await this.webhooks.disconnect(picked.kind);
    return vscode.window.showInformationMessage(`${CHANNELS[picked.kind].label} desconectado.`);
  }

  async test() {
    if (!this.webhooks.connected.size) return vscode.window.showInformationMessage('Conecte o Slack ou o Teams antes de enviar o aviso de teste.');
    const results = await this.webhooks.send(messages.testMessage());
    const sent = results.filter((one) => !one.error).map((one) => one.label);
    const failed = results.filter((one) => one.error);
    if (sent.length) vscode.window.showInformationMessage(`Aviso de teste enviado: ${sent.join(', ')}.`);
    for (const one of failed) vscode.window.showErrorMessage(`Aviso de teste no ${one.label} falhou: ${one.error}`);
    return results;
  }
}

function registerConnectors(context, { hub, notifier }) {
  const connectors = new Connectors({ context, hub, notifier });
  connectors.start();
  return connectors;
}

module.exports = { Connectors, registerConnectors };

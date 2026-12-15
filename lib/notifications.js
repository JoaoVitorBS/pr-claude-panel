const vscode = require('vscode');
const { execFile } = require('child_process');

const { run } = require('./process');
const { config } = require('./claude');

const SEEN_KEY = 'prClaude.notificationsSeen';

const REASONS = {
  review_requested: 'Review pedida',
  mention: 'Mencionaram você',
  team_mention: 'Mencionaram seu time',
  comment: 'Novo comentário',
  author: 'Atividade na sua PR',
  ci_activity: 'CI',
  state_change: 'Mudou de estado',
  assign: 'Atribuída a você',
  approval_requested: 'Aprovação pedida',
  manual: 'Inscrito',
  subscribed: 'Inscrito',
};

function pullUrl(subject, repository) {
  const match = /repos\/([^/]+\/[^/]+)\/pulls\/(\d+)/.exec(subject?.url ?? '');
  if (match) return `https://github.com/${match[1]}/pull/${match[2]}`;
  return `https://github.com/${repository.full_name}/actions`;
}

function toItem(raw) {
  return {
    id: raw.id,
    reason: raw.reason,
    reasonLabel: REASONS[raw.reason] ?? raw.reason,
    unread: raw.unread,
    updatedAt: raw.updated_at,
    title: raw.subject?.title ?? '',
    type: raw.subject?.type ?? '',
    repo: raw.repository?.name ?? '',
    nameWithOwner: raw.repository?.full_name ?? '',
    url: pullUrl(raw.subject, raw.repository),
    isPull: raw.subject?.type === 'PullRequest',
  };
}

function desktopToast(title, body) {
  const env = { ...process.env, PRC_TITLE: title, PRC_BODY: body };
  if (process.platform === 'win32') {
    const script = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
      '$texts = $xml.GetElementsByTagName("text")',
      '$texts.Item(0).AppendChild($xml.CreateTextNode($env:PRC_TITLE)) > $null',
      '$texts.Item(1).AppendChild($xml.CreateTextNode($env:PRC_BODY)) > $null',
      '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe").Show($toast)',
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env, windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('osascript', ['-e', 'display notification (system attribute "PRC_BODY") with title (system attribute "PRC_TITLE")'], { env }, () => {});
  } else {
    execFile('notify-send', [title, body], { env }, () => {});
  }
}

class Notifier {
  constructor(context) {
    this.context = context;
    this.items = [];
    this.listeners = new Set();
    this.timer = undefined;
    this.error = undefined;
    this.openPull = undefined;
    this.onReviewRequested = undefined;
  }

  settings() {
    const cfg = config();
    return {
      enabled: cfg.get('notifications.enabled') !== false,
      desktop: cfg.get('notifications.desktop') !== false,
      minutes: Math.max(1, Number(cfg.get('notifications.intervalMinutes')) || 2),
      reasons: cfg.get('notifications.reasons') ?? Object.keys(REASONS).filter((one) => one !== 'subscribed' && one !== 'manual'),
    };
  }

  start() {
    this.schedule();
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('prClaude.notifications')) this.schedule();
      }),
      { dispose: () => clearInterval(this.timer) },
    );
  }

  schedule() {
    clearInterval(this.timer);
    const { enabled, minutes } = this.settings();
    if (!enabled) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), minutes * 60 * 1000);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.snapshot());
    return { dispose: () => this.listeners.delete(listener) };
  }

  snapshot() {
    return { items: this.items, error: this.error, unread: this.items.filter((one) => one.unread).length };
  }

  emit() {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  async poll() {
    let raw;
    try {
      raw = JSON.parse(await run('gh', ['api', 'notifications?participating=true&all=true&per_page=40']));
      this.error = undefined;
    } catch (error) {
      this.error = error.message;
      this.emit();
      return;
    }
    const { reasons, desktop } = this.settings();
    this.items = raw.map(toItem).filter((one) => one.isPull || one.reason === 'ci_activity');
    const seen = this.context.globalState.get(SEEN_KEY);
    const fresh = seen ? this.items.filter((one) => one.unread && seen[one.id] !== one.updatedAt && reasons.includes(one.reason)) : [];
    const requested = seen ? this.items.filter((one) => one.unread && one.isPull && one.reason === 'review_requested' && seen[one.id] !== one.updatedAt) : [];
    this.context.globalState.update(SEEN_KEY, Object.fromEntries(this.items.map((one) => [one.id, one.updatedAt])));
    this.emit();
    if (requested.length) this.onReviewRequested?.(requested);
    for (const item of fresh.slice(0, 4)) this.announce(item, desktop);
    if (fresh.length > 4) vscode.window.showInformationMessage(`Mais ${fresh.length - 4} notificações de PR no GitHub. Veja no sino do painel de PRs.`);
  }

  async announce(item, desktop) {
    const text = `${item.reasonLabel} · ${item.repo}: ${item.title}`;
    if (desktop && !vscode.window.state.focused) desktopToast(`${item.reasonLabel} · ${item.repo}`, item.title);
    const choice = await vscode.window.showInformationMessage(text, item.isPull ? 'Abrir no painel' : 'Abrir no GitHub', 'Marcar como lida');
    if (choice === 'Abrir no painel') {
      this.markRead(item.id);
      this.openPull?.(item.url);
    } else if (choice === 'Abrir no GitHub') {
      this.markRead(item.id);
      vscode.env.openExternal(vscode.Uri.parse(item.url));
    } else if (choice === 'Marcar como lida') this.markRead(item.id);
  }

  async markRead(id) {
    await run('gh', ['api', '-X', 'PATCH', `notifications/threads/${id}`]).catch(() => undefined);
    this.items = this.items.map((one) => (one.id === id ? { ...one, unread: false } : one));
    this.emit();
  }

  async markAllRead() {
    const unread = this.items.filter((one) => one.unread);
    await Promise.all(unread.map((one) => run('gh', ['api', '-X', 'PATCH', `notifications/threads/${one.id}`]).catch(() => undefined)));
    this.items = this.items.map((one) => ({ ...one, unread: false }));
    this.emit();
  }
}

module.exports = { Notifier };

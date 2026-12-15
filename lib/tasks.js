const fs = require('fs');

const STAGE_TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
const CONCURRENCY = 4;
const PLACEHOLDER = /\$\{(env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g;

function taskSettings() {
  const cfg = require('vscode').workspace.getConfiguration('prClaude');
  return { links: cfg.get('taskLinks') ?? {}, api: cfg.get('taskApi') ?? {} };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function taskCodes({ pr, links }) {
  const prefixes = Object.keys(links ?? {}).filter((prefix) => prefix && typeof links[prefix] === 'string');
  if (!prefixes.length) return [];
  const pattern = new RegExp(`(?<![A-Za-z0-9])(${prefixes.map(escapeRegExp).join('|')})-(\\d+)(?![0-9])`, 'gi');
  const found = [];
  for (const match of `${pr.title ?? ''} ${pr.head ?? ''}`.matchAll(pattern)) {
    const prefix = prefixes.find((one) => one.toLowerCase() === match[1].toLowerCase());
    const code = `${prefix}-${match[2]}`;
    if (!found.some((one) => one.code === code)) found.push({ code, prefix, number: match[2] });
  }
  return found;
}

function expand({ value, vars, encode }) {
  if (typeof value === 'string') {
    return value.replace(PLACEHOLDER, (whole, env, name) => {
      const raw = env ? vars.env?.(name) : vars[name];
      if (raw === undefined || typeof raw === 'function') return whole;
      return encode ? encodeURIComponent(raw) : String(raw);
    });
  }
  if (Array.isArray(value)) return value.map((one) => expand({ value: one, vars, encode }));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, expand({ value: one, vars, encode })]));
  return value;
}

function taskLinks({ pr, links }) {
  return taskCodes({ pr, links }).map(({ code, prefix, number }) => ({ code, prefix, number, url: expand({ value: links[prefix], vars: { code, prefix, number }, encode: true }) }));
}

function pick(data, path) {
  if (!path) return undefined;
  return String(path)
    .split('.')
    .reduce((node, key) => (node === undefined || node === null ? undefined : node[key]), data);
}

function readEnvFile(file) {
  if (!file) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) out[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

function envReader(file) {
  let fromFile;
  return (name) => {
    if (process.env[name] !== undefined) return process.env[name];
    fromFile ??= readEnvFile(file);
    if (fromFile[name] === undefined) throw new Error(`variável ${name} ausente (nem no ambiente nem em envFile)`);
    return fromFile[name];
  };
}

async function request({ spec, vars }) {
  const hasBody = spec.body !== undefined;
  const method = String(spec.method ?? (hasBody ? 'POST' : 'GET')).toUpperCase();
  const headers = { Accept: 'application/json', ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...expand({ value: spec.headers ?? {}, vars }) };
  const response = await fetch(expand({ value: spec.url, vars, encode: true }), {
    method,
    headers,
    body: hasBody ? JSON.stringify(expand({ value: spec.body, vars })) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}${data?.error ? ` ${data.error}` : ''}${data?.detail ? ` — ${data.detail}` : ''}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

class TaskStages {
  constructor(settings) {
    this.settings = settings;
    this.cache = new Map();
    this.tokens = new Map();
    this.inflight = new Map();
  }

  clear() {
    this.cache.clear();
    this.tokens.clear();
  }

  peek(code) {
    return this.cache.get(code)?.value;
  }

  forget(code) {
    this.cache.delete(code);
  }

  dropToken(prefix) {
    this.tokens.delete(prefix);
  }

  async lookup(tasks) {
    const { api } = this.settings();
    const now = Date.now();
    const wanted = [...new Map(tasks.map((task) => [task.code, task])).values()].filter((task) => api?.[task.prefix]?.url);
    const stale = wanted.filter((task) => {
      const hit = this.cache.get(task.code);
      return !hit || now - hit.at > STAGE_TTL_MS;
    });
    const queue = stale.filter((task) => !this.inflight.has(task.code));
    const worker = async () => {
      for (let task = queue.shift(); task; task = queue.shift()) {
        const pending = this.fetchOne({ task, spec: api[task.prefix] }).catch((error) => ({ error: error.message ?? String(error) }));
        this.inflight.set(task.code, pending);
        this.cache.set(task.code, { at: Date.now(), value: await pending });
        this.inflight.delete(task.code);
      }
    };
    await Promise.all([...Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker), ...stale.map((task) => this.inflight.get(task.code))]);
    return { changed: stale.length > 0, stages: Object.fromEntries(wanted.map((task) => [task.code, this.peek(task.code)]).filter(([, value]) => value)) };
  }

  async fetchOne({ task, spec }) {
    const env = envReader(spec.envFile);
    const call = async () => {
      const token = spec.login ? await this.token({ prefix: task.prefix, spec, env }) : undefined;
      return request({ spec, vars: { code: task.code, prefix: task.prefix, number: task.number, token, env } });
    };
    let data;
    try {
      data = await call();
    } catch (error) {
      if (!spec.login || ![401, 403].includes(error.status)) throw error;
      this.dropToken(task.prefix);
      data = await call();
    }
    const raw = pick(data, spec.stage);
    if (raw === undefined || raw === null || raw === '') return { title: pick(data, spec.title) };
    return { stage: spec.stageLabels?.[raw] ?? String(raw), title: pick(data, spec.title) };
  }

  token({ prefix, spec, env }) {
    if (!this.tokens.has(prefix)) {
      const login = { url: spec.url, ...spec.login };
      const pending = request({ spec: login, vars: { env } }).then((data) => {
        const token = pick(data, login.token ?? 'token');
        if (!token) throw new Error('o login não devolveu token');
        return token;
      });
      pending.catch(() => this.tokens.delete(prefix));
      this.tokens.set(prefix, pending);
    }
    return this.tokens.get(prefix);
  }
}

const stages = new TaskStages(taskSettings);

function withTasks(pr) {
  return { ...pr, tasks: taskLinks({ pr, links: taskSettings().links }) };
}

module.exports = { taskCodes, taskLinks, withTasks, TaskStages, stages, taskSettings, request, envReader };

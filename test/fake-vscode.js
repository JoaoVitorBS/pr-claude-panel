/**
 * Módulo `vscode` falso, injetado via Module._load. Basta dar require neste arquivo antes de
 * carregar qualquer coisa de lib/. Configuração em memória, com os padrões do package.json.
 */
const Module = require('module');
const pkg = require('../package.json');

const defaults = Object.fromEntries(Object.entries(pkg.contributes.configuration.properties).map(([key, spec]) => [key, spec.default]));

const state = {
  settings: {},
  messages: { info: [], warning: [], error: [] },
  answers: [],
  commands: new Map(),
  executed: [],
  opened: [],
  clipboard: '',
  treeViews: [],
  terminals: [],
  statusMessages: [],
};

class EventEmitter {
  constructor() {
    this.listeners = new Set();
    this.fired = [];
    this.event = (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
  }

  fire(value) {
    this.fired.push(value);
    for (const listener of [...this.listeners]) listener(value);
  }

  dispose() {
    this.listeners.clear();
  }
}

class TreeItem {
  constructor(label, collapsibleState) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

class ThemeIcon {
  constructor(id, color) {
    this.id = id;
    this.color = color;
  }
}

class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}

class MarkdownString {
  constructor(value = '', supportThemeIcons = false) {
    this.value = value ?? '';
    this.supportThemeIcons = supportThemeIcons;
  }

  appendMarkdown(text) {
    this.value += text;
    return this;
  }

  appendText(text) {
    this.value += text;
    return this;
  }
}

function uri(fsPath) {
  return { fsPath, path: fsPath, toString: () => fsPath };
}

function configuration(section) {
  const full = (key) => (section ? `${section}.${key}` : key);
  return {
    get(key, fallback) {
      const name = full(key);
      if (Object.prototype.hasOwnProperty.call(state.settings, name)) return state.settings[name];
      if (Object.prototype.hasOwnProperty.call(defaults, name)) return defaults[name];
      return fallback;
    },
    has(key) {
      const name = full(key);
      return name in state.settings || name in defaults;
    },
    inspect(key) {
      const name = full(key);
      return { key: name, defaultValue: defaults[name], globalValue: state.settings[name] };
    },
    async update(key, value) {
      state.settings[full(key)] = value;
    },
  };
}

function message(kind) {
  return async (text, ...items) => {
    state.messages[kind].push({ text, items: items.filter((item) => typeof item === 'string') });
    return state.answers.shift();
  };
}

const disposable = () => ({ dispose() {} });

const vscode = {
  EventEmitter,
  TreeItem,
  ThemeIcon,
  ThemeColor,
  MarkdownString,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ViewColumn: { One: 1, Two: 2, Beside: -2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  Uri: {
    file: uri,
    parse: uri,
    joinPath: (base, ...parts) => uri([base.fsPath ?? base, ...parts].join('/')),
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: configuration,
    onDidChangeConfiguration: disposable,
    onDidChangeWorkspaceFolders: disposable,
  },
  window: {
    state: { focused: true },
    showInformationMessage: message('info'),
    showWarningMessage: message('warning'),
    showErrorMessage: message('error'),
    showQuickPick: async (items) => state.answers.shift() ?? items[0],
    showInputBox: async () => state.answers.shift(),
    setStatusBarMessage: (text) => {
      state.statusMessages.push(text);
      return disposable();
    },
    createTreeView: (id, options) => {
      const view = { id, options, visible: true, badge: undefined, dispose() {} };
      state.treeViews.push(view);
      return view;
    },
    createTerminal: (options) => {
      const terminal = {
        options,
        shown: false,
        show() {
          this.shown = true;
        },
      };
      state.terminals.push(terminal);
      return terminal;
    },
  },
  commands: {
    registerCommand: (id, handler) => {
      state.commands.set(id, handler);
      return { dispose: () => state.commands.delete(id) };
    },
    executeCommand: async (id, ...args) => {
      state.executed.push({ id, args });
      return state.commands.get(id)?.(...args);
    },
  },
  env: {
    openExternal: async (target) => {
      state.opened.push(String(target));
      return true;
    },
    clipboard: {
      writeText: async (text) => {
        state.clipboard = text;
      },
    },
  },
  extensions: { getExtension: () => undefined },
};

/** Zera o estado capturado e aplica as configurações do teste (chaves completas, ex.: `prClaude.chatModel`). */
function reset(settings = {}) {
  state.settings = { ...settings };
  state.messages = { info: [], warning: [], error: [] };
  state.answers = [];
  state.commands.clear();
  state.executed = [];
  state.opened = [];
  state.clipboard = '';
  state.treeViews = [];
  state.terminals = [];
  state.statusMessages = [];
  vscode.workspace.workspaceFolders = [];
}

/** Atalho para configurações da seção `prClaude`. */
function configure(values) {
  for (const [key, value] of Object.entries(values)) state.settings[`prClaude.${key}`] = value;
}

const original = Module._load;
if (!original.fakeVscode) {
  const patched = function (request, ...rest) {
    if (request === 'vscode') return vscode;
    return original.call(this, request, ...rest);
  };
  patched.fakeVscode = true;
  Module._load = patched;
}

module.exports = { vscode, state, reset, configure, defaults, uri };

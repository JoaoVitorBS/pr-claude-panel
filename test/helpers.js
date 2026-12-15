const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Troca o `run` de lib/process.js por um dublê. Precisa ser chamado antes do require do módulo
 * que o desestrutura (context.js, tree.js…). Devolve o controle: `handle(fn)` troca a resposta
 * e `calls` guarda cada chamada.
 */
function stubRun() {
  const proc = require('../lib/process');
  const control = {
    calls: [],
    handler: async () => '',
    handle(fn) {
      control.handler = fn;
    },
  };
  proc.run = async (command, args, cwd, input) => {
    control.calls.push({ command, args, cwd, input });
    return control.handler(command, args, cwd, input);
  };
  return control;
}

async function waitFor(predicate, { timeout = 3000, interval = 5, label = 'condição' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`tempo esgotado esperando ${label}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

function tempDir(prefix = 'pr-claude-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function memoryState(initial = {}) {
  const memory = { ...initial };
  return {
    memory,
    get: (key, fallback) => (key in memory ? memory[key] : fallback),
    update: async (key, value) => {
      memory[key] = JSON.parse(JSON.stringify(value));
    },
  };
}

module.exports = { stubRun, waitFor, tempDir, memoryState };

/**
 * Move o card da demanda no roadmap quando a PR que carrega o código dela faz merge. Opt-in: só age
 * para o prefixo com `update` em `prClaude.taskApi`, e nunca escreve sem o usuário confirmar.
 */
const vscode = require('vscode');

const tasks = require('../tasks');

const MOVE = 'Mover';
const LATER = 'Agora não';

function stageLabel({ spec, stage }) {
  if (stage === undefined || stage === null || stage === '') return undefined;
  return spec.stageLabels?.[stage] ?? String(stage);
}

function hasUpdate(api) {
  return Object.values(api ?? {}).some((spec) => spec && typeof spec === 'object' && spec.update);
}

class RoadmapMover {
  constructor({ settings = tasks.taskSettings, stages = tasks.stages, follow } = {}) {
    this.settings = settings;
    this.stages = stages;
    this.follow = follow;
  }

  async onMerged(pr) {
    const { links, api } = this.settings();
    const asked = new Set();
    for (const task of tasks.taskCodes({ pr, links })) {
      const spec = api?.[task.prefix];
      if (!spec?.update || asked.has(task.code)) continue;
      asked.add(task.code);
      const branches = spec.update.branches ?? [];
      if (branches.length && !branches.includes(pr.base)) {
        await this.follow?.({ nameWithOwner: pr.nameWithOwner, head: pr.head, until: branches });
        continue;
      }
      await this.offer({ pr, task, spec });
    }
  }

  async offer({ pr, task, spec }) {
    const label = stageLabel({ spec, stage: spec.update.stage });
    if (label && this.stages.peek(task.code)?.stage === label) return;
    const question = `A PR ${pr.repo} #${pr.number} foi mergeada em ${pr.base}. Mover ${task.code} para ${label ?? 'a próxima etapa'} no roadmap?`;
    const choice = await vscode.window.showInformationMessage(question, MOVE, LATER);
    if (choice !== MOVE) return;
    try {
      await this.move({ task, spec });
      this.stages.forget(task.code);
      vscode.window.showInformationMessage(`${task.code} movida para ${label ?? 'a próxima etapa'} no roadmap.`);
    } catch (error) {
      vscode.window.showErrorMessage(`Não consegui mover ${task.code} no roadmap: ${error.message ?? error}`);
    }
  }

  async move({ task, spec }) {
    const env = tasks.envReader(spec.envFile);
    const target = { url: spec.url, ...spec.update };
    const call = async () => {
      const token = spec.login ? await this.stages.token({ prefix: task.prefix, spec, env }) : undefined;
      return tasks.request({ spec: target, vars: { code: task.code, prefix: task.prefix, number: task.number, token, stage: spec.update.stage, env } });
    };
    let data;
    try {
      data = await call();
    } catch (error) {
      if (!spec.login || ![401, 403].includes(error.status)) throw error;
      this.stages.dropToken(task.prefix);
      data = await call();
    }
    if (data?.ok === false || data?.error) throw new Error([data.error, data.detail].filter(Boolean).join(' — ') || 'a API recusou');
    return data;
  }
}

module.exports = { RoadmapMover, hasUpdate, stageLabel };

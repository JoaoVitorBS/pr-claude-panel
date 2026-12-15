/**
 * Acompanha os itens da revisão em lote (`BatchReview.onChange`) e diz quando uma rodada terminou:
 * do primeiro item ativo até não sobrar nenhum na fila nem rodando.
 */
const { Status } = require('../batch');

const ACTIVE = [Status.Queued, Status.Preparing, Status.Running, Status.Waiting];
const FINISHED = [Status.Done, Status.Failed];

class BatchSummary {
  constructor() {
    this.round = new Set();
  }

  /** Lote de verdade (duas PRs ou mais) que ainda está rodando e inclui a PR. */
  covers(url) {
    return this.round.size > 1 && this.round.has(url);
  }

  /** Recebe o mapa de itens; devolve o resumo quando a rodada acabou de terminar, senão undefined. */
  observe(items) {
    const active = [...items].filter(([, item]) => ACTIVE.includes(item.status)).map(([url]) => url);
    for (const url of active) this.round.add(url);
    if (active.length || !this.round.size) return undefined;
    const finished = [...this.round]
      .map((url) => [url, items.get(url)])
      .filter(([, item]) => item && FINISHED.includes(item.status))
      .map(([url, item]) => ({ url, repo: item.repo, number: item.number, title: item.title, verdict: item.verdict, cost: item.cost, failed: item.status === Status.Failed }));
    this.round = new Set();
    return finished.length ? { items: finished } : undefined;
  }
}

module.exports = { BatchSummary };

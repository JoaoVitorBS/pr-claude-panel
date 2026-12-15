const { verdictOf } = require('./claude');

const STORE_KEY = 'prClaude.reviewedHeads';
const MAX_ENTRIES = 400;

class ReviewLog {
  constructor(context) {
    this.context = context;
    this.listeners = new Set();
  }

  all() {
    return this.context.globalState.get(STORE_KEY, {});
  }

  get(url) {
    return this.all()[url];
  }

  record(url, { oid, verdict, cost, title }) {
    if (!url || !oid) return;
    const entries = Object.entries({ ...this.all(), [url]: { oid, verdict, at: Date.now() } })
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MAX_ENTRIES);
    const all = Object.fromEntries(entries);
    this.context.globalState.update(STORE_KEY, all);
    for (const listener of this.listeners) listener(all, { url, oid, verdict, cost, title });
  }

  track(session, { url, oid }) {
    if (!oid) return;
    session.idle().then(() => {
      const result = session.lastResult;
      if (result && !result.isError) this.record(url, { oid, verdict: verdictOf(result.text), cost: result.cost });
    });
  }

  onChange(listener) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
}

function changedSince(entry, headOid) {
  return Boolean(entry?.oid && headOid && entry.oid !== headOid);
}

module.exports = { ReviewLog, changedSince };

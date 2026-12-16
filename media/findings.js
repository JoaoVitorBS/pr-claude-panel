(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Findings = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const FENCE = /```[ \t]*achados[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```[ \t]*/gi;
  const OPEN_FENCE = /```[ \t]*achados\b/i;
  const SEVERITY = { 'crítica': 'crítica', critica: 'crítica', critical: 'crítica', alta: 'alta', high: 'alta', média: 'média', media: 'média', medium: 'média', baixa: 'baixa', low: 'baixa' };
  const EVENTS = { approve: 'APPROVE', requestChanges: 'REQUEST_CHANGES', comment: 'COMMENT' };
  const ORIGINS = ['both', 'claude', 'codex'];

  function normalizePath(value) {
    return String(value ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.?\//, '');
  }

  function toFinding(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    const path = normalizePath(raw.path ?? raw.file);
    const line = Number(raw.line);
    const body = String(raw.body ?? '').trim();
    if (!path || !Number.isInteger(line) || line < 1 || !body) return undefined;
    const side = String(raw.side ?? 'RIGHT').toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT';
    const severity = SEVERITY[String(raw.severity ?? '').trim().toLowerCase()] ?? 'média';
    const origin = ORIGINS.includes(raw.origin) ? raw.origin : undefined;
    return origin ? { path, line, side, severity, body, origin } : { path, line, side, severity, body };
  }

  function parseFindings(text) {
    const source = String(text ?? '');
    const matches = [...source.matchAll(FENCE)];
    if (!matches.length) return { text: source, findings: undefined };
    const last = matches[matches.length - 1];
    let list;
    try {
      list = JSON.parse(last[1].trim() || '[]');
    } catch (error) {
      return { text: source, findings: undefined, error: `O bloco de achados não é JSON válido: ${error.message}` };
    }
    if (!Array.isArray(list)) return { text: source, findings: undefined, error: 'O bloco de achados não é uma lista.' };
    const findings = list.map(toFinding).filter(Boolean);
    const stripped = `${source.slice(0, last.index)}${source.slice(last.index + last[0].length)}`.replace(/\n{3,}/g, '\n\n').trim();
    return { text: stripped, findings, dropped: list.length - findings.length };
  }

  function liveText(text) {
    const source = String(text ?? '');
    const at = source.search(OPEN_FENCE);
    if (at < 0) return source;
    const rest = source.slice(at);
    const closed = rest.replace(OPEN_FENCE, '').includes('```');
    return closed ? parseFindings(source).text : source.slice(0, at).trimEnd();
  }

  function diffLines(patch) {
    const lines = { RIGHT: new Set(), LEFT: new Set() };
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    for (const row of String(patch ?? '').split('\n')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        inHunk = true;
        continue;
      }
      if (!inHunk || row.startsWith('\\')) continue;
      if (row.startsWith('+')) lines.RIGHT.add(newLine++);
      else if (row.startsWith('-')) lines.LEFT.add(oldLine++);
      else {
        lines.RIGHT.add(newLine++);
        lines.LEFT.add(oldLine++);
      }
    }
    return lines;
  }

  function outsideReason(finding, files) {
    const bare = finding.path.replace(/^[ab]\//, '');
    const file =
      files.find((one) => one.path === finding.path) ?? files.find((one) => one.path === bare) ?? files.find((one) => one.path.endsWith(`/${finding.path}`));
    if (!file) return { reason: 'o arquivo não está na PR' };
    if (!file.patch) return { file, reason: 'o GitHub não mostra o diff deste arquivo' };
    if (!diffLines(file.patch)[finding.side].has(finding.line)) return { file, reason: 'a linha não aparece no diff' };
    return { file, reason: undefined };
  }

  function locate(findings, files) {
    return (findings ?? []).map((finding) => {
      const { file, reason } = outsideReason(finding, files ?? []);
      return { ...finding, path: file?.path ?? finding.path, inDiff: !reason, reason };
    });
  }

  function quoteBody(body) {
    return String(body).trim().split('\n').join('\n  ');
  }

  function outsideSection(findings) {
    if (!findings.length) return '';
    const items = findings.map((one) => `- \`${one.path}:${one.line}\` (${one.severity}): ${quoteBody(one.body)}`);
    return `**Fora do diff** (linhas que o GitHub não aceita como comentário na linha)\n\n${items.join('\n')}`;
  }

  function buildReview({ decision, summary, findings, files, commitId }) {
    const located = locate(findings, files);
    const inline = located.filter((one) => one.inDiff);
    const outside = located.filter((one) => !one.inDiff);
    const body = [String(summary ?? '').trim(), outsideSection(outside)].filter(Boolean).join('\n\n');
    const payload = { event: EVENTS[decision] ?? 'COMMENT', body, commit_id: commitId };
    if (inline.length) payload.comments = inline.map((one) => ({ path: one.path, line: one.line, side: one.side, body: one.body }));
    return { payload, inline, outside };
  }

  return { parseFindings, liveText, diffLines, locate, buildReview, outsideSection, EVENTS };
});

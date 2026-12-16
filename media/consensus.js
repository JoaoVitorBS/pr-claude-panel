(function (root, factory) {
  const findings = typeof module === 'object' && module.exports ? require('./findings') : root.Findings;
  const api = factory(findings);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Consensus = api;
})(typeof self !== 'undefined' ? self : this, function (Findings) {
  const ENGINES = ['claude', 'codex'];
  const NAMES = { claude: 'Claude', codex: 'Codex' };
  const ORIGIN = { both: 'Claude e Codex', claude: 'só Claude', codex: 'só Codex' };
  const RANK = { crítica: 4, alta: 3, média: 2, baixa: 1 };
  const VERDICT = /\n*\s*Veredito:\s*\**\s*(APROVAR|PEDIR MUDAN[ÇC]AS|COMENTAR)\**\.?\s*$/i;
  const WORD = { approve: 'APROVAR', requestChanges: 'PEDIR MUDANÇAS', comment: 'COMENTAR' };
  const LABEL = { approve: 'aprovar', requestChanges: 'pedir mudanças', comment: 'só comentar' };
  const LINE_TOLERANCE = 3;
  const MIN_SIMILARITY = 0.2;
  const STOP = new Set(['que', 'para', 'com', 'uma', 'por', 'dos', 'das', 'não', 'nao', 'the', 'and', 'this', 'that', 'aqui', 'isso', 'esse', 'essa', 'está', 'esta', 'como', 'mais', 'linha']);

  function engines(value) {
    const list = (Array.isArray(value) ? value : [value]).map((one) => String(one ?? '').toLowerCase()).filter((one) => ENGINES.includes(one));
    const unique = ENGINES.filter((one) => list.includes(one));
    return unique.length ? unique : ['claude'];
  }

  function usesCodex(value) {
    return engines(value).includes('codex');
  }

  function engineLabel(value) {
    return engines(value)
      .map((one) => NAMES[one])
      .join(' + ');
  }

  function words(text) {
    return new Set(
      String(text ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .split(/[^a-z0-9_]+/)
        .filter((word) => word.length >= 3 && !STOP.has(word)),
    );
  }

  /** Jaccard over meaningful words: two engines rarely phrase a finding alike, so the bar is low. */
  function similarity(a, b) {
    const left = words(a);
    const right = words(b);
    if (!left.size || !right.size) return 0;
    let shared = 0;
    for (const word of left) if (right.has(word)) shared++;
    return shared / (left.size + right.size - shared);
  }

  function samePlace(a, b) {
    return a.path === b.path && (a.side ?? 'RIGHT') === (b.side ?? 'RIGHT') && Math.abs(a.line - b.line) <= LINE_TOLERANCE;
  }

  function matches(a, b) {
    if (!samePlace(a, b)) return false;
    return a.line === b.line || similarity(a.body, b.body) >= MIN_SIMILARITY;
  }

  function worse(a, b) {
    return (RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a;
  }

  /** Pairs findings on the same file within ±3 lines and similar text, closest pairs first, each finding used once. */
  function merge(claudeFindings, codexFindings) {
    const claude = claudeFindings ?? [];
    const codex = codexFindings ?? [];
    const candidates = [];
    claude.forEach((left, i) =>
      codex.forEach((right, j) => {
        if (matches(left, right)) candidates.push({ i, j, distance: Math.abs(left.line - right.line), score: similarity(left.body, right.body) });
      }),
    );
    candidates.sort((a, b) => a.distance - b.distance || b.score - a.score || a.i - b.i);
    const pairOf = new Map();
    const taken = new Set();
    for (const one of candidates) {
      if (pairOf.has(one.i) || taken.has(one.j)) continue;
      pairOf.set(one.i, one.j);
      taken.add(one.j);
    }
    const both = [];
    const onlyClaude = [];
    claude.forEach((finding, i) => {
      if (!pairOf.has(i)) return onlyClaude.push({ ...finding, origin: 'claude' });
      const other = codex[pairOf.get(i)];
      both.push({ ...finding, severity: worse(finding.severity, other.severity), origin: 'both', codexBody: other.body, codexLine: other.line });
    });
    const onlyCodex = codex.filter((finding, j) => !taken.has(j)).map((finding) => ({ ...finding, origin: 'codex' }));
    return { both, claude: onlyClaude, codex: onlyCodex };
  }

  function combineVerdict(claude, codex) {
    if (claude === 'requestChanges' || codex === 'requestChanges') return 'requestChanges';
    if (claude === 'approve' && codex === 'approve') return 'approve';
    return 'comment';
  }

  function verdictOf(text) {
    const match = VERDICT.exec(String(text ?? ''));
    if (!match) return undefined;
    const word = match[1].toUpperCase();
    if (word === 'APROVAR') return 'approve';
    if (word.startsWith('PEDIR')) return 'requestChanges';
    return 'comment';
  }

  function side(result) {
    if (!result || result.isError) return { ok: false, error: result?.text || 'não respondeu', findings: [], summary: '' };
    const parsed = Findings.parseFindings(result.text);
    return {
      ok: true,
      verdict: verdictOf(result.text),
      findings: parsed.findings ?? [],
      summary: String(parsed.text ?? '').replace(VERDICT, '').trim(),
      warning: parsed.error,
    };
  }

  function section(name, one) {
    if (!one.ok) return `### ${name}\n\n${name} não concluiu a revisão: ${one.error}`;
    const verdict = one.verdict ? ` (sugere ${LABEL[one.verdict]})` : '';
    return `### ${name}${verdict}\n\n${one.summary || '_Sem resumo._'}`;
  }

  /** Builds the chat item: combined verdict, the three groups and a review text with every finding marked by origin. */
  function build({ claude, codex }) {
    const left = side(claude);
    const right = side(codex);
    const groups = merge(left.findings, right.findings);
    const verdict = combineVerdict(left.verdict, right.verdict);
    const all = [...groups.both, ...groups.claude, ...groups.codex].map(({ codexBody, codexLine, ...finding }) => finding);
    const head = `Revisão com Claude e Codex: ${groups.both.length} achado(s) dos dois, ${groups.claude.length} só do Claude, ${groups.codex.length} só do Codex.`;
    const text = [head, section('Claude', left), section('Codex', right), `\`\`\`achados\n${JSON.stringify(all, null, 2)}\n\`\`\``, `Veredito: ${WORD[verdict]}`].join('\n\n');
    return {
      role: 'consensus',
      verdict,
      engines: {
        claude: { ok: left.ok, verdict: left.verdict, error: left.ok ? undefined : left.error, count: left.findings.length },
        codex: { ok: right.ok, verdict: right.verdict, error: right.ok ? undefined : right.error, count: right.findings.length },
      },
      groups,
      text,
      at: Date.now(),
    };
  }

  /** What the publish bar reads: undefined when the engines are not involved, '' while Codex still runs. */
  function lastAnswer(items) {
    const list = items ?? [];
    let start = list.length - 1;
    while (start >= 0 && list[start].role !== 'user') start--;
    const turn = list.slice(start + 1);
    if (turn.some((item) => item.role === 'codex' && item.state === 'running')) return '';
    const last = list[list.length - 1];
    if (last?.role === 'consensus') return last.text;
    if (last?.role === 'codex') return last.state === 'done' && !last.isError ? last.text : '';
    return undefined;
  }

  function author(items) {
    const last = (items ?? [])[(items ?? []).length - 1];
    if (last?.role === 'consensus') return 'Claude + Codex';
    if (last?.role === 'codex') return 'Codex';
    return 'Claude';
  }

  function tokens(usage) {
    if (!usage) return '';
    const count = (value) => Number(value || 0).toLocaleString('pt-BR');
    const cached = usage.cached ? ` (${count(usage.cached)} em cache)` : '';
    return `${count(usage.input)} tokens de entrada${cached} · ${count(usage.output)} de saída`;
  }

  function ui() {
    return (typeof window !== 'undefined' && window.UI) || {};
  }

  function originPill(finding) {
    const { h } = ui();
    if (!finding?.origin || !h) return undefined;
    return h('span', { class: `pill-badge ${finding.origin === 'both' ? 'success' : ''}`, title: 'Quem apontou este achado' }, ORIGIN[finding.origin]);
  }

  function engineSwitch(current, onChange) {
    const { h } = ui();
    const choices = [
      [['claude'], 'Claude'],
      [['codex'], 'Codex'],
      [['claude', 'codex'], 'Claude + Codex'],
    ];
    const seg = h('span', { class: 'segmented', title: 'Quem revisa' });
    let chosen = engines(current);
    const draw = () =>
      seg.replaceChildren(
        ...choices.map(([value, text]) =>
          h(
            'button',
            {
              class: engineLabel(value) === engineLabel(chosen) ? 'on' : '',
              onClick: (event) => {
                event.stopPropagation();
                chosen = value;
                draw();
                onChange(value);
              },
            },
            text,
          ),
        ),
      );
    draw();
    return seg;
  }

  function engineSelect(current) {
    const { h } = ui();
    const select = h(
      'select',
      { title: 'Quem revisa cada PR do lote' },
      ['claude', 'codex', 'claude,codex'].map((value) => h('option', { value }, engineLabel(value.split(',')))),
    );
    select.value = engines(current).join(',');
    return select;
  }

  const CARD = { border: '1px solid var(--border-default)', borderRadius: '6px', padding: '6px 8px', margin: '6px 0' };
  const DECISION_TONE = { approve: 'fg-success', requestChanges: 'fg-danger', comment: 'fg-attention' };

  function groupView(title, list, iconName) {
    const { h, icon } = ui();
    if (!list.length) return undefined;
    return h(
      'div',
      { class: 'findings' },
      h('div', { class: 'findings-head' }, icon(iconName), ` ${title} (${list.length})`),
      list.map((finding) =>
        h(
          'div',
          { class: 'finding-row', title: finding.codexBody ? `Claude: ${finding.body}\n\nCodex: ${finding.codexBody}` : finding.body },
          h('span', { class: 'pill-badge' }, finding.severity),
          h('code', { class: 'finding-loc' }, `${finding.path}:${finding.line}${finding.codexLine !== undefined && finding.codexLine !== finding.line ? `~${finding.codexLine}` : ''}`),
          h('span', { class: 'finding-text' }, headline(finding.body)),
        ),
      ),
    );
  }

  function headline(body) {
    const line = String(body).split('\n').find((one) => one.trim()) ?? '';
    const plain = line.replace(/[`*_>#]/g, '').trim();
    return plain.length > 140 ? `${plain.slice(0, 137)}…` : plain;
  }

  function engineLine(name, one) {
    const { h, icon } = ui();
    if (!one.ok) return h('div', { class: 'chat-note fg-danger' }, icon('alert'), ` ${name}: ${one.error}`);
    return h('div', { class: 'chat-note' }, icon('check', 'fg-success'), ` ${name}: ${one.verdict ? `sugere ${LABEL[one.verdict]}` : 'sem veredito'} · ${one.count} achado(s) na linha`);
  }

  function consensusCard(item) {
    const { h, icon } = ui();
    return h(
      'div',
      { class: 'chat-assistant consensus-card', style: CARD },
      h('div', { class: 'findings-head' }, icon('people'), h('strong', {}, ' Consenso Claude + Codex · '), h('strong', { class: DECISION_TONE[item.verdict] ?? '' }, LABEL[item.verdict] ?? 'só comentar')),
      engineLine('Claude', item.engines.claude),
      engineLine('Codex', item.engines.codex),
      groupView('Os dois apontaram', item.groups.both, 'check-circle-fill'),
      groupView('Só o Claude', item.groups.claude, 'sparkle-fill'),
      groupView('Só o Codex', item.groups.codex, 'terminal'),
      !item.groups.both.length && !item.groups.claude.length && !item.groups.codex.length && h('div', { class: 'chat-note' }, icon('check', 'fg-success'), ' Nenhum achado na linha.'),
    );
  }

  /** Renders the Codex answer with the same view the Claude answer uses (passed in by the dashboard). */
  function codexCard(item, assistantView) {
    const { h, icon } = ui();
    const head = h('div', { class: 'findings-head' }, icon('terminal'), h('strong', {}, ' Codex'), item.model ? h('span', { class: 'muted' }, ` · ${item.model}`) : '');
    if (item.state === 'running') {
      const step = item.commands ? ` · ${item.commands} comando(s) de leitura` : '';
      return h('div', { class: 'chat-assistant codex-card', style: CARD }, head, h('div', { class: 'chat-note' }, h('span', { class: 'spinner' }), ` Codex revisando (só leitura)${step}…`));
    }
    if (item.isError) return h('div', { class: 'chat-assistant codex-card', style: CARD }, head, h('div', { class: 'chat-note fg-danger' }, icon('alert'), ` ${item.text}`));
    const seconds = item.ms ? ` em ${Math.round(item.ms / 1000)}s` : '';
    return h(
      'div',
      { class: 'chat-assistant codex-card', style: CARD },
      head,
      assistantView(item.text),
      h('div', { class: 'chat-note', title: 'Tempo e tokens informados pelo Codex CLI; o Codex não informa custo em dólar' }, icon('check', 'fg-success'), ` Pronto${seconds}${item.usage ? ` · ${tokens(item.usage)}` : ''}`),
    );
  }

  return { engines, usesCodex, engineLabel, similarity, merge, combineVerdict, verdictOf, build, lastAnswer, author, tokens, originPill, engineSwitch, engineSelect, consensusCard, codexCard, ORIGIN, LINE_TOLERANCE };
});

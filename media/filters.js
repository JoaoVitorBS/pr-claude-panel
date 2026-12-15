(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ListFilters = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const DAY = 24 * 60 * 60 * 1000;

  const Size = { Small: 'S', Medium: 'M', Large: 'L' };
  const SIZE_LIMIT = { [Size.Small]: 100, [Size.Medium]: 500 };
  const SIZE_LABEL = { [Size.Small]: 'P', [Size.Medium]: 'M', [Size.Large]: 'G' };
  const SIZE_HELP = { [Size.Small]: 'até 100 linhas', [Size.Medium]: '101 a 500 linhas', [Size.Large]: 'mais de 500 linhas' };

  const Ci = { Red: 'red', Yellow: 'yellow', Green: 'green', None: 'none' };
  const CI_LABEL = { [Ci.Red]: 'vermelho', [Ci.Yellow]: 'amarelo', [Ci.Green]: 'verde', [Ci.None]: 'sem CI' };
  const CI_ROLLUP = { FAILURE: Ci.Red, ERROR: Ci.Red, PENDING: Ci.Yellow, EXPECTED: Ci.Yellow, SUCCESS: Ci.Green };

  const Flag = { BlockingMe: 'blockingMe', WaitingAuthor: 'waitingAuthor', NoReviewer: 'noReviewer' };
  const FLAG_LABEL = { [Flag.BlockingMe]: 'Eu estou travando', [Flag.WaitingAuthor]: 'Esperando o autor', [Flag.NoReviewer]: 'Sem revisor' };
  const FLAG_HELP = {
    [Flag.BlockingMe]: 'Pediram a sua review e você ainda não deu',
    [Flag.WaitingAuthor]: 'Pediram mudanças e não houve commit depois',
    [Flag.NoReviewer]: 'Ninguém foi chamado para revisar e ninguém revisou',
  };

  const Sort = { Newest: 'newest', Oldest: 'oldest', Largest: 'largest', Smallest: 'smallest', CiRed: 'ciRed', MostCommented: 'mostCommented' };
  const SORT_LABEL = {
    [Sort.Newest]: 'Mais recentes',
    [Sort.Oldest]: 'Mais antigas',
    [Sort.Largest]: 'Maiores',
    [Sort.Smallest]: 'Menores',
    [Sort.CiRed]: 'CI vermelho primeiro',
    [Sort.MostCommented]: 'Mais comentadas',
  };
  const SORT_HELP = {
    [Sort.Newest]: 'Atividade mais recente primeiro',
    [Sort.Oldest]: 'Abertas há mais tempo primeiro',
    [Sort.Largest]: 'Mais linhas alteradas primeiro',
    [Sort.Smallest]: 'Menos linhas alteradas primeiro',
    [Sort.CiRed]: 'CI vermelho, depois amarelo, sem CI e verde',
    [Sort.MostCommented]: 'Mais comentários primeiro',
  };
  const CI_RANK = { [Ci.Red]: 0, [Ci.Yellow]: 1, [Ci.None]: 2, [Ci.Green]: 3 };

  const LISTS = ['authors', 'labels', 'sizes', 'ci'];

  function empty() {
    return { authors: [], labels: [], sizes: [], ci: [], olderThan: undefined, blockingMe: false, waitingAuthor: false, noReviewer: false };
  }

  function normalize(raw) {
    const base = empty();
    if (!raw || typeof raw !== 'object') return base;
    for (const key of LISTS) base[key] = Array.isArray(raw[key]) ? [...new Set(raw[key].filter((one) => typeof one === 'string' && one))] : [];
    base.sizes = base.sizes.filter((one) => Object.values(Size).includes(one));
    base.ci = base.ci.filter((one) => Object.values(Ci).includes(one));
    const days = Number(raw.olderThan);
    base.olderThan = Number.isFinite(days) && days > 0 ? Math.floor(days) : undefined;
    for (const flag of Object.values(Flag)) base[flag] = raw[flag] === true;
    return base;
  }

  function normalizeSort(value) {
    return Object.values(Sort).includes(value) ? value : Sort.Newest;
  }

  function changedLines(pr) {
    return (Number(pr.additions) || 0) + (Number(pr.deletions) || 0);
  }

  function sizeOf(pr) {
    const lines = changedLines(pr);
    if (lines <= SIZE_LIMIT[Size.Small]) return Size.Small;
    if (lines <= SIZE_LIMIT[Size.Medium]) return Size.Medium;
    return Size.Large;
  }

  function ciOf(pr) {
    return CI_ROLLUP[pr.checks] ?? Ci.None;
  }

  function ageDays(pr, now) {
    const created = Date.parse(pr.createdAt);
    return Number.isFinite(created) ? Math.floor((now - created) / DAY) : 0;
  }

  function sameLogin(a, b) {
    return Boolean(a) && Boolean(b) && String(a).toLowerCase() === String(b).toLowerCase();
  }

  function isBlockingMe(pr, viewer) {
    if (!viewer || sameLogin(pr.author, viewer)) return false;
    return (pr.requested ?? []).some((one) => !one.isTeam && sameLogin(one.login, viewer));
  }

  function lastChangeRequest(pr) {
    const dates = (pr.reviewers ?? []).filter((one) => one.state === 'CHANGES_REQUESTED').map((one) => Date.parse(one.at)).filter(Number.isFinite);
    return dates.length ? Math.max(...dates) : undefined;
  }

  function isWaitingAuthor(pr) {
    const asked = (pr.reviewers ?? []).some((one) => one.state === 'CHANGES_REQUESTED');
    if (pr.review !== 'CHANGES_REQUESTED' && !asked) return false;
    const requestedAt = lastChangeRequest(pr);
    const committedAt = Date.parse(pr.lastCommitAt);
    if (requestedAt === undefined || !Number.isFinite(committedAt)) return true;
    return committedAt <= requestedAt;
  }

  function hasNoReviewer(pr) {
    if ((pr.requested ?? []).length) return false;
    return !(pr.reviewers ?? []).some((one) => !sameLogin(one.login, pr.author));
  }

  function matches(pr, filters, { viewer, now = Date.now() } = {}) {
    if (filters.authors.length && !filters.authors.some((one) => sameLogin(one, pr.author))) return false;
    if (filters.labels.length && !(pr.labels ?? []).some((one) => filters.labels.includes(one.name))) return false;
    if (filters.sizes.length && !filters.sizes.includes(sizeOf(pr))) return false;
    if (filters.ci.length && !filters.ci.includes(ciOf(pr))) return false;
    if (filters.olderThan && ageDays(pr, now) <= filters.olderThan) return false;
    if (filters.blockingMe && !isBlockingMe(pr, viewer)) return false;
    if (filters.waitingAuthor && !isWaitingAuthor(pr)) return false;
    if (filters.noReviewer && !hasNoReviewer(pr)) return false;
    return true;
  }

  function activeCount(filters) {
    return LISTS.reduce((sum, key) => sum + filters[key].length, 0) + (filters.olderThan ? 1 : 0) + Object.values(Flag).filter((flag) => filters[flag]).length;
  }

  function time(value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  const COMPARE = {
    [Sort.Newest]: (a, b) => time(b.updatedAt) - time(a.updatedAt),
    [Sort.Oldest]: (a, b) => time(a.createdAt) - time(b.createdAt),
    [Sort.Largest]: (a, b) => changedLines(b) - changedLines(a),
    [Sort.Smallest]: (a, b) => changedLines(a) - changedLines(b),
    [Sort.CiRed]: (a, b) => CI_RANK[ciOf(a)] - CI_RANK[ciOf(b)],
    [Sort.MostCommented]: (a, b) => (Number(b.comments) || 0) - (Number(a.comments) || 0),
  };

  function sortItems(items, sort) {
    const compare = COMPARE[normalizeSort(sort)];
    return items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => compare(a.item, b.item) || COMPARE[Sort.Newest](a.item, b.item) || a.index - b.index)
      .map((one) => one.item);
  }

  function facets(items) {
    const authors = new Map();
    const labels = new Map();
    for (const pr of items) {
      if (pr.author && !authors.has(pr.author)) authors.set(pr.author, { login: pr.author, avatar: pr.avatar ?? '' });
      for (const one of pr.labels ?? []) if (!labels.has(one.name)) labels.set(one.name, one);
    }
    const byName = (a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' });
    return {
      authors: [...authors.values()].sort((a, b) => byName(a.login, b.login)),
      labels: [...labels.values()].sort((a, b) => byName(a.name, b.name)),
    };
  }

  function describe(filters) {
    const chips = [];
    for (const login of filters.authors) chips.push({ key: 'authors', value: login, text: `Autor: ${login}` });
    for (const name of filters.labels) chips.push({ key: 'labels', value: name, text: `Label: ${name}` });
    for (const size of filters.sizes) chips.push({ key: 'sizes', value: size, text: `Tamanho: ${SIZE_LABEL[size]}` });
    for (const ci of filters.ci) chips.push({ key: 'ci', value: ci, text: `CI ${CI_LABEL[ci]}` });
    if (filters.olderThan) chips.push({ key: 'olderThan', text: `Aberta há mais de ${filters.olderThan} ${filters.olderThan === 1 ? 'dia' : 'dias'}` });
    for (const flag of Object.values(Flag)) if (filters[flag]) chips.push({ key: flag, text: FLAG_LABEL[flag] });
    return chips;
  }

  function without(filters, key, value) {
    const next = normalize(filters);
    if (LISTS.includes(key)) next[key] = next[key].filter((one) => one !== value);
    else if (key === 'olderThan') next.olderThan = undefined;
    else if (Object.values(Flag).includes(key)) next[key] = false;
    return next;
  }

  function toggle(filters, key, value) {
    const next = normalize(filters);
    next[key] = next[key].includes(value) ? next[key].filter((one) => one !== value) : [...next[key], value];
    return next;
  }

  function normalizeSaved(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    return list
      .filter((one) => one && typeof one.name === 'string' && one.name.trim())
      .map((one) => ({ name: one.name.trim(), filters: normalize(one.filters), sort: normalizeSort(one.sort) }))
      .filter((one) => (seen.has(one.name.toLowerCase()) ? false : seen.add(one.name.toLowerCase())));
  }

  function saveAs(list, { name, filters, sort }) {
    const clean = String(name ?? '').trim();
    if (!clean) throw new Error('Dê um nome ao filtro.');
    const entry = { name: clean, filters: normalize(filters), sort: normalizeSort(sort) };
    const current = normalizeSaved(list);
    const at = current.findIndex((one) => one.name.toLowerCase() === clean.toLowerCase());
    if (at >= 0) current[at] = entry;
    else current.push(entry);
    return current;
  }

  function sameFilters(a, b) {
    return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
  }

  return {
    Size,
    SIZE_LABEL,
    SIZE_HELP,
    Ci,
    CI_LABEL,
    Flag,
    FLAG_LABEL,
    FLAG_HELP,
    Sort,
    SORT_LABEL,
    SORT_HELP,
    empty,
    normalize,
    normalizeSort,
    changedLines,
    sizeOf,
    ciOf,
    ageDays,
    isBlockingMe,
    isWaitingAuthor,
    hasNoReviewer,
    matches,
    activeCount,
    sortItems,
    facets,
    describe,
    without,
    toggle,
    normalizeSaved,
    saveAs,
    sameFilters,
  };
});

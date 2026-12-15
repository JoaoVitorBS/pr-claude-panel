const test = require('node:test');
const assert = require('node:assert/strict');

const C = require('../media/consensus');
const F = require('../media/findings');

const finding = (path, line, body, extra = {}) => ({ path, line, side: 'RIGHT', severity: 'média', body, ...extra });

function answer(findings, verdict) {
  return [`Resumo da revisão.`, '', '```achados', JSON.stringify(findings), '```', '', `Veredito: ${verdict}`].join('\n');
}

test('engines normaliza a escolha e cai no Claude quando vem vazia ou inválida', () => {
  assert.deepEqual(C.engines(['codex', 'claude', 'codex']), ['claude', 'codex']);
  assert.deepEqual(C.engines(['CODEX']), ['codex']);
  assert.deepEqual(C.engines([]), ['claude']);
  assert.deepEqual(C.engines(undefined), ['claude']);
  assert.deepEqual(C.engines(['gemini']), ['claude']);
  assert.equal(C.usesCodex(['claude']), false);
  assert.equal(C.usesCodex(['claude', 'codex']), true);
  assert.equal(C.engineLabel(['codex', 'claude']), 'Claude + Codex');
});

test('combineVerdict: os dois aprovam aprova; algum pede mudanças pede; o resto comenta', () => {
  const table = [
    ['approve', 'approve', 'approve'],
    ['approve', 'requestChanges', 'requestChanges'],
    ['requestChanges', 'comment', 'requestChanges'],
    ['requestChanges', undefined, 'requestChanges'],
    ['approve', 'comment', 'comment'],
    ['comment', 'comment', 'comment'],
    ['approve', undefined, 'comment'],
    [undefined, undefined, 'comment'],
  ];
  for (const [claude, codex, expected] of table) assert.equal(C.combineVerdict(claude, codex), expected, `${claude} + ${codex}`);
});

test('similarity ignora acento, caixa e palavras vazias', () => {
  assert.equal(C.similarity('Desconto aplicado DUAS vezes', 'desconto aplicado duas vezes'), 1);
  assert.ok(C.similarity('O desconto é aplicado duas vezes no total', 'Aqui o desconto entra duas vezes') >= 0.2);
  assert.ok(C.similarity('Falta teste do carrinho vazio', 'Nome de variável em português') < 0.2);
  assert.equal(C.similarity('', 'algo'), 0);
});

test('merge junta por arquivo e linha com tolerância de 3 e texto parecido', () => {
  const claude = [
    finding('src/cart.js', 12, 'O desconto é aplicado duas vezes no total.', { severity: 'média' }),
    finding('src/cart.js', 30, 'Falta teste para o carrinho vazio.'),
    finding('src/api.js', 5, 'Timeout sem tratamento.'),
    finding('src/cart.js', 50, 'Variável com nome confuso.'),
  ];
  const codex = [
    finding('src/cart.js', 14, 'Desconto aplicado duas vezes: o total fica errado.', { severity: 'alta' }),
    finding('src/cart.js', 31, 'Nome de função em português, fora do padrão.'),
    finding('src/other.js', 5, 'Timeout sem tratamento.'),
    finding('src/cart.js', 54, 'Variável com nome confuso.'),
  ];
  const groups = C.merge(claude, codex);
  assert.equal(groups.both.length, 1);
  assert.equal(groups.both[0].line, 12);
  assert.equal(groups.both[0].codexLine, 14);
  assert.equal(groups.both[0].severity, 'alta', 'fica a severidade mais alta');
  assert.equal(groups.both[0].origin, 'both');
  assert.ok(groups.both[0].codexBody.includes('total fica errado'));
  assert.deepEqual(groups.claude.map((one) => one.line), [30, 5, 50], 'texto diferente, outro arquivo e linha a 4 de distância não juntam');
  assert.deepEqual(groups.codex.map((one) => `${one.path}:${one.line}`), ['src/cart.js:31', 'src/other.js:5', 'src/cart.js:54']);
  assert.ok(groups.claude.every((one) => one.origin === 'claude'));
  assert.ok(groups.codex.every((one) => one.origin === 'codex'));
});

test('merge na mesma linha junta mesmo com texto diferente, e lado diferente não junta', () => {
  const groups = C.merge([finding('a.js', 3, 'x quebra y')], [finding('a.js', 3, 'problema totalmente outro')]);
  assert.equal(groups.both.length, 1);
  const sides = C.merge([finding('a.js', 3, 'igual')], [finding('a.js', 3, 'igual', { side: 'LEFT' })]);
  assert.equal(sides.both.length, 0);
});

test('merge pareia cada achado do Codex uma vez só, com o mais próximo', () => {
  const groups = C.merge([finding('a.js', 10, 'erro de arredondamento no total'), finding('a.js', 12, 'erro de arredondamento no total')], [finding('a.js', 12, 'erro de arredondamento no total')]);
  assert.equal(groups.both.length, 1);
  assert.equal(groups.both[0].line, 12, 'o par vai para a linha mais próxima, não para o primeiro da lista');
  assert.equal(groups.claude[0].line, 10, 'o achado do Codex não é reusado');
  assert.equal(groups.claude.length, 1);
  assert.equal(groups.codex.length, 0);
});

test('build monta o item de consenso com veredito combinado e o texto publicável com a origem de cada achado', () => {
  const claude = { isError: false, text: answer([finding('src/cart.js', 12, 'Desconto aplicado duas vezes.'), finding('src/cart.js', 40, 'Só o Claude viu.')], 'APROVAR'), cost: 0.2 };
  const codex = { isError: false, text: answer([finding('src/cart.js', 13, 'Desconto aplicado duas vezes no total.'), finding('lib/x.js', 2, 'Só o Codex viu.')], 'PEDIR MUDANÇAS') };
  const item = C.build({ claude, codex });
  assert.equal(item.role, 'consensus');
  assert.equal(item.verdict, 'requestChanges');
  assert.deepEqual(item.engines.claude, { ok: true, verdict: 'approve', error: undefined, count: 2 });
  assert.equal(item.engines.codex.verdict, 'requestChanges');
  assert.equal(item.groups.both.length, 1);
  assert.equal(item.groups.claude.length, 1);
  assert.equal(item.groups.codex.length, 1);
  assert.ok(item.text.trim().endsWith('Veredito: PEDIR MUDANÇAS'));
  assert.equal(C.verdictOf(item.text), 'requestChanges');
  const parsed = F.parseFindings(item.text);
  assert.equal(parsed.error, undefined);
  assert.deepEqual(
    parsed.findings.map((one) => [one.path, one.line, one.origin]),
    [
      ['src/cart.js', 12, 'both'],
      ['src/cart.js', 40, 'claude'],
      ['lib/x.js', 2, 'codex'],
    ],
  );
  assert.ok(!parsed.findings.some((one) => 'codexBody' in one), 'o texto do Codex do par não vai para o comentário');
  assert.ok(parsed.text.includes('### Claude (sugere aprovar)'));
  assert.ok(parsed.text.includes('### Codex (sugere pedir mudanças)'));
  assert.ok(!/Veredito: APROVAR/.test(parsed.text), 'o veredito de cada um sai do resumo');
});

test('build com o Codex fora do ar: o card diz o motivo e o veredito vira comentar', () => {
  const claude = { isError: false, text: answer([finding('a.js', 1, 'x')], 'APROVAR') };
  const item = C.build({ claude, codex: { isError: true, text: 'O Codex CLI não foi encontrado.' } });
  assert.equal(item.verdict, 'comment');
  assert.equal(item.engines.codex.ok, false);
  assert.equal(item.engines.codex.error, 'O Codex CLI não foi encontrado.');
  assert.equal(item.groups.claude.length, 1);
  assert.ok(item.text.includes('Codex não concluiu a revisão'));
});

test('lastAnswer: espera o Codex, depois lê o consenso ou a resposta do Codex', () => {
  const user = { role: 'user', text: 'revise' };
  assert.equal(C.lastAnswer([user, { role: 'assistant', text: 'a' }, { role: 'result' }]), undefined, 'conversa só do Claude segue o caminho de sempre');
  assert.equal(C.lastAnswer([user, { role: 'codex', state: 'running' }, { role: 'assistant', text: 'a' }, { role: 'result' }]), '');
  assert.equal(C.lastAnswer([user, { role: 'codex', state: 'done', text: 'r' }]), 'r');
  assert.equal(C.lastAnswer([user, { role: 'codex', state: 'done', isError: true, text: 'falhou' }]), '');
  assert.equal(C.lastAnswer([user, { role: 'codex', state: 'done', text: 'r' }, { role: 'result' }, { role: 'consensus', text: 'junto' }]), 'junto');
  assert.equal(C.lastAnswer([{ role: 'codex', state: 'running' }, user, { role: 'assistant', text: 'a' }, { role: 'result' }]), undefined, 'Codex de um turno anterior não segura o atual');
  assert.equal(C.author([user, { role: 'consensus' }]), 'Claude + Codex');
  assert.equal(C.author([user, { role: 'codex' }]), 'Codex');
  assert.equal(C.author([user, { role: 'result' }]), 'Claude');
});

test('parseFindings preserva só origens conhecidas', () => {
  const parsed = F.parseFindings(answer([finding('a.js', 1, 'x', { origin: 'codex' }), finding('a.js', 2, 'y', { origin: 'gemini' })], 'COMENTAR'));
  assert.equal(parsed.findings[0].origin, 'codex');
  assert.equal('origin' in parsed.findings[1], false);
});

test('tokens formata o uso informado pelo Codex', () => {
  assert.equal(C.tokens(undefined), '');
  assert.ok(C.tokens({ input: 24763, cached: 24448, output: 122 }).includes('em cache'));
});

/** UI falsa do webview: nós em objeto simples, para conferir o que os cartões desenham sem DOM. */
function fakeUi() {
  const text = (node) => (typeof node === 'string' ? node : (node.children ?? []).map(text).join(''));
  const h = (tag, props, ...children) => ({
    tag,
    props: props ?? {},
    children: children.flat(Infinity).filter((one) => one !== undefined && one !== null && one !== false && one !== ''),
    replaceChildren(...nodes) {
      this.children = nodes;
    },
  });
  const icon = (name) => ({ tag: 'svg', props: { name }, children: [] });
  return { h, icon, text };
}

test('cartões do chat: consenso com os três grupos, Codex rodando, pronto e com erro', () => {
  const ui = fakeUi();
  global.window = { UI: ui };
  try {
    const claude = { isError: false, text: answer([finding('a.js', 1, 'erro de soma no total'), finding('b.js', 9, 'só claude')], 'APROVAR') };
    const codex = { isError: false, text: answer([finding('a.js', 2, 'erro de soma no total geral'), finding('c.js', 4, 'só codex')], 'COMENTAR') };
    const card = ui.text(C.consensusCard(C.build({ claude, codex })));
    assert.ok(card.includes('Consenso Claude + Codex'));
    assert.ok(card.includes('só comentar'));
    assert.ok(card.includes('Os dois apontaram (1)') && card.includes('Só o Claude (1)') && card.includes('Só o Codex (1)'));
    assert.ok(card.includes('a.js:1~2'), 'mostra a linha de cada um quando diferem');

    assert.ok(ui.text(C.codexCard({ role: 'codex', state: 'running', commands: 3 })).includes('3 comando(s)'));
    const done = ui.text(C.codexCard({ role: 'codex', state: 'done', text: 'resposta', usage: { input: 1000, cached: 0, output: 20 }, ms: 4000 }, (value) => ui.h('div', {}, `[${value}]`)));
    assert.ok(done.includes('[resposta]') && done.includes('4s') && done.includes('tokens de entrada'));
    assert.ok(ui.text(C.codexCard({ role: 'codex', state: 'done', isError: true, text: 'npm i -g @openai/codex' })).includes('npm i -g @openai/codex'));

    const pill = C.originPill({ origin: 'both' });
    assert.equal(ui.text(pill), 'Claude e Codex');
    assert.equal(C.originPill({}), undefined);

    const chosen = [];
    const seg = C.engineSwitch(['claude'], (value) => chosen.push(value));
    assert.deepEqual(seg.children.map((one) => [ui.text(one), one.props.class]), [
      ['Claude', 'on'],
      ['Codex', ''],
      ['Claude + Codex', ''],
    ]);
    seg.children[2].props.onClick({ stopPropagation() {} });
    assert.deepEqual(chosen, [['claude', 'codex']]);
    assert.equal(seg.children[2].props.class, 'on');
  } finally {
    delete global.window;
  }
});

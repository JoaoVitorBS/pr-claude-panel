const test = require('node:test');
const assert = require('node:assert/strict');

const Author = require('../media/author');

/** `h` falso que monta árvore de objetos, para ler os rótulos dos botões sem DOM. */
const h = (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(Infinity).filter((one) => one !== undefined && one !== null && one !== false && one !== '') });
const text = (node) => (typeof node === 'string' || typeof node === 'number' ? String(node) : (node?.children ?? []).map(text).join(''));
const labels = (bar) => bar.children.filter((one) => one.tag === 'button').map(text);

async function author(login) {
  global.window = { addEventListener() {} };
  let rendered = 0;
  const api = {
    h,
    icon: () => undefined,
    md: (value) => value,
    call: async (type) => (type === 'authorViewer' ? { login } : {}),
    send() {},
    toast: () => ({ remove() {} }),
    openModal() {},
    closeModal() {},
    renderDetail: () => (rendered += 1),
  };
  const tools = Author.create(api);
  await new Promise((resolve) => setImmediate(resolve));
  return { tools, rendered: () => rendered };
}

const pr = (extra) => ({ url: 'https://github.com/acme/api/pull/7', author: 'Ana', state: 'OPEN', checks: 'SUCCESS', checksList: [], threads: [{ resolved: false }, { resolved: true }], ...extra });

test.after(() => delete global.window);

test('os botões só aparecem para o autor, em PR aberta, depois de saber o login do gh', async () => {
  const { tools, rendered } = await author('ana');
  assert.equal(rendered(), 1, 'redesenha quando o login chega');
  assert.deepEqual(labels(tools.buttons(pr())), ['Responder comentários1', 'Corrigir o que pediram', 'Descrição']);
  assert.equal(tools.buttons(pr({ author: 'bia' })), null);
  assert.equal(tools.buttons(pr({ state: 'MERGED' })), null);
  assert.equal(tools.buttons(undefined), null);
});

test('Consertar o CI só aparece com check falhando', async () => {
  const { tools } = await author('ANA');
  assert.ok(labels(tools.buttons(pr({ checks: 'FAILURE' }))).includes('Consertar o CI'));
  assert.ok(labels(tools.buttons(pr({ checksList: [{ state: 'failed' }] }))).includes('Consertar o CI'));
  assert.ok(!labels(tools.buttons(pr())).includes('Consertar o CI'));
});

test('sem login do gh não mostra nada', async () => {
  const { tools } = await author(undefined);
  assert.equal(tools.buttons(pr()), null);
});

test('isAuthorOf compara sem caixa e exige login', () => {
  assert.equal(Author.isAuthorOf({ author: 'Ana' }, 'ana'), true);
  assert.equal(Author.isAuthorOf({ author: 'Ana' }, ''), false);
  assert.equal(Author.isAuthorOf(undefined, 'ana'), false);
});

test('chosenReplies leva só o marcado com texto, ou a conversa só para resolver', () => {
  const chosen = Author.chosenReplies([
    { key: 'c1', kind: 'thread', id: 'T1', on: true, body: ' ok ', resolve: true },
    { key: 'c2', kind: 'thread', id: 'T2', on: false, body: 'desmarcada', resolve: false },
    { key: 'c3', kind: 'thread', id: 'T3', on: true, body: '', resolve: true },
    { key: 'c4', kind: 'comment', id: 'C1', on: true, body: '  ', resolve: true },
    { key: 'c5', kind: 'comment', id: 'C2', on: true, body: 'oi', resolve: true },
  ]);
  assert.deepEqual(
    chosen.map((one) => [one.key, one.body, one.resolve]),
    [
      ['c1', 'ok', true],
      ['c3', '', true],
      ['c5', 'oi', false],
    ],
  );
});

test('patchRows pinta cabeçalho, hunk, adição e remoção', () => {
  const rows = Author.patchRows('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n c');
  assert.deepEqual(
    rows.map((one) => one.tone),
    ['file', 'file', 'file', 'hunk', 'del', 'add', ''],
  );
});

const test = require('node:test');
const assert = require('node:assert/strict');

const C = require('../lib/author/conversations');

const comment = (login, body, at) => ({ login, body, at });

const detail = {
  url: 'https://github.com/acme/api/pull/7',
  number: 7,
  title: 'feat: cache',
  nameWithOwner: 'acme/api',
  author: 'Ana',
  head: 'feat/cache',
  base: 'main',
  threads: [
    { id: 'T1', resolved: false, path: 'src/a.js', line: 10, comments: [comment('bia', 'Falta tratar o null aqui.', '2026-01-01T10:00:00Z')] },
    { id: 'T2', resolved: true, path: 'src/b.js', line: 3, comments: [comment('bia', 'Nome ruim.', '2026-01-01T10:00:00Z')] },
    { id: 'T3', resolved: false, path: 'src/c.js', line: 5, comments: [comment('bia', 'Por que isto?', '2026-01-01T10:00:00Z'), comment('ana', 'Explicado.', '2026-01-01T11:00:00Z')] },
    { id: 'T4', resolved: false, path: 'src/d.js', line: 1, comments: [comment('github-actions[bot]', 'lint', '2026-01-01T10:00:00Z')] },
    { id: 'T5', resolved: false, outdated: true, path: 'src/e.js', line: 8, comments: [comment('ana', 'nota minha', '2026-01-01T09:00:00Z'), comment('caio', 'e o teste?', '2026-01-01T12:00:00Z')] },
  ],
  timeline: [
    { type: 'IssueComment', id: 'IC1', actor: { login: 'caio' }, body: 'Antiga, já respondida.', at: '2026-01-01T08:00:00Z' },
    { type: 'IssueComment', id: 'IC2', actor: { login: 'ana' }, body: 'Respondi.', at: '2026-01-01T09:00:00Z' },
    { type: 'IssueComment', id: 'IC3', actor: { login: 'caio' }, body: 'Pode separar em dois commits?', at: '2026-01-01T10:00:00Z', url: 'https://x/ic3' },
    { type: 'IssueComment', id: 'IC4', actor: { login: 'sonarcloud' }, body: 'Quality gate', at: '2026-01-01T10:30:00Z' },
    { type: 'PullRequestReview', id: 'R1', actor: { login: 'bia' }, state: 'CHANGES_REQUESTED', body: 'Ver os comentários.', at: '2026-01-01T10:40:00Z' },
    { type: 'PullRequestReview', id: 'R2', actor: { login: 'bia' }, state: 'APPROVED', body: '', at: '2026-01-01T10:50:00Z' },
  ],
};

test('openConversations pega conversas abertas sem resposta do autor e comentários depois da última resposta dele', () => {
  const items = C.openConversations(detail);
  assert.deepEqual(
    items.map((one) => [one.key, one.kind, one.id]),
    [
      ['c1', 'thread', 'T1'],
      ['c2', 'thread', 'T5'],
      ['c3', 'comment', 'IC3'],
      ['c4', 'comment', 'R1'],
    ],
  );
  assert.equal(items[1].who, 'caio', 'quem pediu é o outro, não o autor');
  assert.equal(items[1].outdated, true);
  assert.equal(items[3].review, 'CHANGES_REQUESTED');
});

test('openConversations sem nada pendente devolve lista vazia', () => {
  assert.deepEqual(C.openConversations({ author: 'ana', threads: [], timeline: [] }), []);
  assert.deepEqual(C.openConversations({ author: 'ana' }), []);
});

test('repliesPrompt lista cada conversa pelo código e pede o bloco respostas', () => {
  const items = C.openConversations(detail);
  const prompt = C.repliesPrompt(detail, items);
  assert.match(prompt, /### c1 · src\/a\.js:10/);
  assert.match(prompt, /### c2 · src\/e\.js:8 \(linha desatualizada\)/);
  assert.match(prompt, /### c3 · comentário geral da PR/);
  assert.match(prompt, /```respostas/);
  assert.match(prompt, /Não publique nada/);
});

test('parseReplies junta as respostas às conversas e só resolve conversa de linha', () => {
  const items = C.openConversations(detail);
  const answer = [
    'Segue.',
    '```respostas',
    '[{"id":"c1","body":"Boa, trato o null.","resolve":true},{"id":"c3","body":"Separo, sim.","resolve":true},{"id":"c9","body":"intrusa"},{"id":"c2","body":"  "}]',
    '```',
  ].join('\n');
  const parsed = C.parseReplies(answer, items);
  assert.equal(parsed.error, undefined);
  const byKey = Object.fromEntries(parsed.items.map((one) => [one.key, one]));
  assert.deepEqual([byKey.c1.body, byKey.c1.resolve], ['Boa, trato o null.', true]);
  assert.deepEqual([byKey.c3.body, byKey.c3.resolve], ['Separo, sim.', false], 'comentário geral não tem conversa para resolver');
  assert.equal(byKey.c2.body, '');
  assert.equal(byKey.c4.body, '');
  assert.equal(parsed.items.length, 4, 'id desconhecido é ignorado');
});

test('parseReplies sem bloco ou com JSON quebrado devolve as conversas vazias e o erro', () => {
  const items = C.openConversations(detail);
  assert.match(C.parseReplies('Sem bloco.', items).error, /não devolveu/);
  const broken = C.parseReplies('```respostas\n[{"id":\n```', items);
  assert.match(broken.error, /não é JSON válido/);
  assert.ok(broken.items.every((one) => one.body === '' && one.resolve === false));
});

test('replyBody cita o comentário geral e marca quem pediu; em conversa de linha vai só a resposta', () => {
  const [thread, , general] = C.openConversations(detail);
  assert.equal(C.replyBody(thread, 'ok'), 'ok');
  assert.equal(C.replyBody(general, 'Separo, sim.'), '@caio\n\n> Pode separar em dois commits?\n\nSeparo, sim.');
});

test('fencedBlock pega o último bloco e aceita cerca de quatro crases com ``` dentro', () => {
  const text = 'a\n````descricao\n## Por quê\n\n```js\nx()\n```\nfim\n````\nb';
  assert.equal(C.fencedBlock(text, 'descricao'), '## Por quê\n\n```js\nx()\n```\nfim');
  assert.equal(C.fencedBlock('```commit\nfix: a\n```\n```commit\nfix: b\n```', 'commit'), 'fix: b');
  assert.equal(C.fencedBlock('nada', 'commit'), undefined);
});

test('parseDescription sem bloco usa a resposta inteira e avisa', () => {
  assert.deepEqual(C.parseDescription('````descricao\nTexto\n````'), { body: 'Texto' });
  const loose = C.parseDescription('Texto solto');
  assert.equal(loose.body, 'Texto solto');
  assert.match(loose.error, /bloco/);
});

test('commitMessage tira o trailer de coautoria e cai no padrão sem bloco', () => {
  const text = 'Feito.\n```commit\nfix: trata null\n\nCorpo.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nco-authored-by: outro <x@y>\n```';
  assert.equal(C.commitMessage(text, 'fallback'), 'fix: trata null\n\nCorpo.');
  assert.equal(C.commitMessage('sem bloco', 'fix: padrão'), 'fix: padrão');
  assert.equal(C.commitMessage(undefined, 'fix: padrão'), 'fix: padrão');
});

test('summaryOf tira os blocos de máquina e mantém o texto', () => {
  assert.equal(C.summaryOf('Mudei X.\n\n```commit\nfix: x\n```'), 'Mudei X.');
});

test('fixPrompt de CI lista os checks que falharam e proíbe commit e push', () => {
  const prompt = C.fixPrompt(detail, { kind: 'ci', checks: [{ name: 'test', group: 'CI', state: 'failed', runId: 42 }, { name: 'lint', state: 'ok' }] });
  assert.match(prompt, /- CI \/ test \(run 42\)/);
  assert.doesNotMatch(prompt, /- lint/);
  assert.ok(prompt.startsWith('O CI falhou na PR https://github.com/acme/api/pull/7 '));
  assert.match(prompt, /gh run view <run> --log-failed -R acme\/api/);
  assert.match(prompt, /Não faça commit nem push/);
  assert.match(prompt, /"commit"/);
});

test('fixPrompt de pedidos traz as conversas e o contexto fala da pasta de trabalho', () => {
  const prompt = C.fixPrompt(detail, { kind: 'requests', items: C.openConversations(detail) });
  assert.match(prompt, /Falta tratar o null/);
  assert.match(C.fixContext(detail, '/tmp/fix'), /A pasta de trabalho é \/tmp\/fix/);
});

test('descriptionPrompt usa commits, demanda e a descrição atual', () => {
  const pr = { ...detail, body: 'Antiga', commitList: [{ short: 'abc1234', headline: 'feat: cache' }] };
  const prompt = C.descriptionPrompt(pr, { tasks: [{ code: 'ABC-12', url: 'https://tracker.example.com/ABC-12' }] });
  assert.match(prompt, /abc1234 feat: cache/);
  assert.match(prompt, /ABC-12: https:\/\/tracker\.example\.com\/ABC-12/);
  assert.match(prompt, /Descrição atual, para melhorar[\s\S]*Antiga/);
  assert.match(prompt, /````descricao/);
  assert.match(C.descriptionPrompt({ ...detail, body: '' }, {}), /ainda não tem descrição/);
});

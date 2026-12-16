const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('../media/findings');
const raw = require('./fixtures/diff-sample.json');

const files = raw.map((file) => ({ path: file.filename, patch: file.patch ?? '' }));
const patchOf = (name) => files.find((one) => one.path.endsWith(name)).patch;

const answer = [
  '**2 achados**, do mais grave:',
  '',
  '1. `app/scheduling/periods.py:15` nova função sem teste de fuso.',
  '2. `app/Dockerfile` tirou o gcc.',
  '',
  '```achados',
  '[',
  '  {"path":"app/scheduling/periods.py","line":15,"side":"RIGHT","severity":"alta","body":"Aqui o `valor` ...\\n\\nRegra: CLAUDE.md, seção X.\\n\\nDeveria ficar: ..."},',
  '  {"path":"./app/Dockerfile","line":9,"side":"left","severity":"Média","body":"Tirou o gcc."},',
  '  {"path":"app/scheduling/periods.py","line":31,"severity":"low","body":"Fora do hunk."},',
  '  {"path":"nao/existe.py","line":3,"severity":"baixa","body":"Arquivo que não está na PR."},',
  '  {"path":"x.py","line":"abc","body":"linha inválida"},',
  '  {"path":"x.py","line":2,"body":"   "}',
  ']',
  '```',
  '',
  'Veredito: PEDIR MUDANÇAS',
].join('\r\n');

test('parseFindings tira o bloco, mantém o veredito, normaliza os campos e descarta os inválidos', () => {
  const parsed = F.parseFindings(answer);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.findings.length, 4);
  assert.equal(parsed.dropped, 2);
  assert.ok(!parsed.text.includes('```'));
  assert.ok(parsed.text.trim().endsWith('Veredito: PEDIR MUDANÇAS'));
  assert.deepEqual(parsed.findings[1], { path: 'app/Dockerfile', line: 9, side: 'LEFT', severity: 'média', body: 'Tirou o gcc.' });
  assert.equal(parsed.findings[2].side, 'RIGHT');
  assert.equal(parsed.findings[2].severity, 'baixa');
  assert.ok(parsed.findings[0].body.includes('\n\nRegra:'));
});

test('parseFindings aceita file no lugar de path, barra invertida e severidade desconhecida vira média', () => {
  const parsed = F.parseFindings('```achados\n[{"file":"src\\\\app.ts","line":"7","severity":"bloqueante","body":" x "}]\n```');
  assert.deepEqual(parsed.findings, [{ path: 'src/app.ts', line: 7, side: 'RIGHT', severity: 'média', body: 'x' }]);
});

test('parseFindings descarta linha zero, negativa e fracionária', () => {
  const parsed = F.parseFindings('```achados\n[{"path":"a","line":0,"body":"x"},{"path":"a","line":-1,"body":"x"},{"path":"a","line":1.5,"body":"x"},"texto",null]\n```');
  assert.deepEqual(parsed.findings, []);
  assert.equal(parsed.dropped, 5);
});

test('parseFindings deixa a resposta antiga, sem bloco, igual e sem achados', () => {
  const old = 'Tudo certo.\n\nVeredito: APROVAR';
  assert.deepEqual(F.parseFindings(old), { text: old, findings: undefined });
  assert.deepEqual(F.parseFindings(undefined), { text: '', findings: undefined });
});

test('parseFindings com JSON quebrado devolve erro e mantém o texto inteiro', () => {
  const broken = 'Resumo\n\n```achados\n[{"path": "a.py", line: 1}]\n```\n\nVeredito: COMENTAR';
  const parsed = F.parseFindings(broken);
  assert.equal(parsed.findings, undefined);
  assert.match(parsed.error, /não é JSON válido/);
  assert.equal(parsed.text, broken);
});

test('parseFindings recusa bloco que não é lista', () => {
  const parsed = F.parseFindings('```achados\n{"path":"a"}\n```');
  assert.equal(parsed.error, 'O bloco de achados não é uma lista.');
  assert.equal(parsed.findings, undefined);
});

test('parseFindings: bloco vazio é lista vazia e, com dois blocos, vale o último', () => {
  assert.deepEqual(F.parseFindings('ok\n```achados\n[]\n```\nVeredito: APROVAR').findings, []);
  assert.deepEqual(F.parseFindings('ok\n```achados\n\n```').findings, []);
  const two = '```achados\n[{"path":"a","line":1,"body":"x"}]\n```\nmeio\n```achados\n[{"path":"b","line":2,"body":"y"}]\n```';
  const parsed = F.parseFindings(two);
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].path, 'b');
  assert.ok(parsed.text.includes('```achados'), 'o primeiro bloco continua no texto');
});

test('liveText esconde o bloco ainda aberto e o já fechado', () => {
  assert.equal(F.liveText('Resumo\n\n```achados\n[{"path":"a'), 'Resumo');
  assert.equal(F.liveText('Resumo\n\n```achados\n[]\n```\n\nVeredito: APROVAR'), 'Resumo\n\nVeredito: APROVAR');
  assert.equal(F.liveText('sem bloco'), 'sem bloco');
  assert.equal(F.liveText(undefined), '');
});

test('diffLines lê os hunks de um diff de exemplo', () => {
  const docker = F.diffLines(patchOf('Dockerfile'));
  assert.deepEqual([...docker.RIGHT], [5, 6, 7, 8, 9, 10]);
  assert.deepEqual([...docker.LEFT], [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

  const periods = F.diffLines(patchOf('scheduling/periods.py'));
  for (const line of [4, 15, 23, 30, 33, 36, 39]) assert.ok(periods.RIGHT.has(line), `RIGHT ${line} está no diff`);
  for (const line of [3, 31, 32, 40]) assert.ok(!periods.RIGHT.has(line), `RIGHT ${line} está fora do diff`);

  const added = F.diffLines(patchOf('0001_exemplo.py'));
  assert.ok(added.RIGHT.has(1) && added.RIGHT.has(63) && !added.RIGHT.has(64));
  assert.equal(added.LEFT.size, 0);
});

test('diffLines dá o mesmo resultado com CRLF e ignora "\\ No newline at end of file"', () => {
  const lf = patchOf('scheduling/periods.py');
  const crlf = F.diffLines(lf.replace(/\n/g, '\r\n'));
  const plain = F.diffLines(lf);
  assert.deepEqual([...crlf.RIGHT], [...plain.RIGHT]);
  assert.deepEqual([...crlf.LEFT], [...plain.LEFT]);

  const tail = F.diffLines('@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file');
  assert.deepEqual([...tail.RIGHT], [1, 2]);
  assert.deepEqual([...tail.LEFT], [1, 2]);
  assert.deepEqual([...F.diffLines(undefined).RIGHT], []);
});

test('locate separa o que cai na linha do que fica fora do diff, com o motivo', () => {
  const located = F.locate(F.parseFindings(answer).findings, files);
  assert.deepEqual(
    located.map((one) => [one.path, one.line, one.side, one.inDiff, one.reason]),
    [
      ['app/scheduling/periods.py', 15, 'RIGHT', true, undefined],
      ['app/Dockerfile', 9, 'LEFT', true, undefined],
      ['app/scheduling/periods.py', 31, 'RIGHT', false, 'a linha não aparece no diff'],
      ['nao/existe.py', 3, 'RIGHT', false, 'o arquivo não está na PR'],
    ],
  );
});

test('locate acha o arquivo com prefixo a/ ou b/, por sufixo, e avisa quando não há patch', () => {
  const list = [
    { path: 'src/app.ts', patch: '@@ -1,1 +1,2 @@\n a\n+b' },
    { path: 'img/logo.png', patch: '' },
  ];
  const located = F.locate(
    [
      { path: 'b/src/app.ts', line: 2, side: 'RIGHT', severity: 'alta', body: 'x' },
      { path: 'app.ts', line: 1, side: 'RIGHT', severity: 'alta', body: 'x' },
      { path: 'img/logo.png', line: 1, side: 'RIGHT', severity: 'baixa', body: 'x' },
    ],
    list,
  );
  assert.deepEqual(
    located.map((one) => [one.path, one.inDiff, one.reason]),
    [
      ['src/app.ts', true, undefined],
      ['src/app.ts', true, undefined],
      ['img/logo.png', false, 'o GitHub não mostra o diff deste arquivo'],
    ],
  );
  assert.deepEqual(F.locate(undefined, list), []);
});

test('buildReview monta uma review com os comentários na linha e o que ficou fora do diff no corpo', () => {
  const summary = 'Resumo da revisão.';
  const { payload, inline, outside } = F.buildReview({ decision: 'requestChanges', summary, findings: F.parseFindings(answer).findings, files, commitId: 'abc123' });
  assert.equal(payload.event, 'REQUEST_CHANGES');
  assert.equal(payload.commit_id, 'abc123');
  assert.equal(inline.length, 2);
  assert.equal(outside.length, 2);
  assert.deepEqual(
    payload.comments.map((one) => Object.keys(one)),
    [
      ['path', 'line', 'side', 'body'],
      ['path', 'line', 'side', 'body'],
    ],
  );
  assert.deepEqual(payload.comments[1], { path: 'app/Dockerfile', line: 9, side: 'LEFT', body: 'Tirou o gcc.' });
  assert.ok(payload.body.startsWith(summary));
  assert.ok(payload.body.includes('**Fora do diff**'));
  assert.ok(payload.body.includes('- `app/scheduling/periods.py:31` (baixa): Fora do hunk.'));
  assert.ok(payload.body.includes('- `nao/existe.py:3` (baixa): Arquivo que não está na PR.'));
});

test('buildReview sem achados não manda comments; approve vira APPROVE e decisão desconhecida vira COMMENT', () => {
  assert.deepEqual(F.buildReview({ decision: 'approve', summary: '', findings: [], files, commitId: 'x' }).payload, { event: 'APPROVE', body: '', commit_id: 'x' });
  assert.equal(F.buildReview({ decision: 'qualquer', summary: 's', findings: undefined, files, commitId: 'x' }).payload.event, 'COMMENT');
});

test('outsideSection indenta o corpo de várias linhas para ficar dentro do item da lista', () => {
  const text = F.outsideSection([{ path: 'a.py', line: 3, severity: 'alta', body: 'linha 1\nlinha 2' }]);
  assert.ok(text.endsWith('- `a.py:3` (alta): linha 1\n  linha 2'));
  assert.equal(F.outsideSection([]), '');
});

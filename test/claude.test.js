const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const fake = require('./fake-vscode');
const claude = require('../lib/claude');

const pr = {
  url: 'https://github.com/acme/api/pull/42',
  number: 42,
  title: 'feat: AX-10 novo endpoint',
  owner: 'acme',
  repo: 'api',
  author: 'ana',
  base: 'main',
  head: 'feat/AX-10-endpoint',
};

test.beforeEach(() => fake.reset());

test('verdictOf reconhece as três decisões, com negrito, sem cedilha e em minúsculas', () => {
  assert.equal(claude.verdictOf('Tudo ok.\n\nVeredito: APROVAR'), 'approve');
  assert.equal(claude.verdictOf('Veredito: **PEDIR MUDANÇAS**'), 'requestChanges');
  assert.equal(claude.verdictOf('veredito: pedir mudancas'), 'requestChanges');
  assert.equal(claude.verdictOf('Veredito:COMENTAR'), 'comment');
});

test('verdictOf devolve undefined sem a linha do veredito', () => {
  assert.equal(claude.verdictOf('Achei dois problemas.'), undefined);
  assert.equal(claude.verdictOf('Veredito: TALVEZ'), undefined);
  assert.equal(claude.verdictOf(undefined), undefined);
  assert.equal(claude.verdictOf(null), undefined);
});

test('fill troca as variáveis conhecidas e deixa as desconhecidas como estão', () => {
  const text = claude.fill('${url} #${number} ${title} ${owner}/${repo} @${author} ${base}<-${head} ${old}..${new} ${nada}', { ...pr, reviewedOid: 'aaa', headOid: 'bbb' });
  assert.equal(text, 'https://github.com/acme/api/pull/42 #42 feat: AX-10 novo endpoint acme/api @ana main<-feat/AX-10-endpoint aaa..bbb ${nada}');
  assert.equal(claude.fill('[${title}][${path}]', { url: 'u', number: 1 }), '[][]');
});

test('promptFor de review usa o comando padrão do package.json', () => {
  assert.equal(claude.promptFor('review', pr), '/code-review https://github.com/acme/api/pull/42');
});

test('promptFor de review escolhe o comando do repositório sem diferenciar maiúsculas e cai no *', () => {
  fake.configure({ reviewPrompts: { API: '/executar-review ${url} (#${number})', '*': '/revisar ${url}' } });
  assert.equal(claude.promptFor('review', pr), '/executar-review https://github.com/acme/api/pull/42 (#42)');
  assert.equal(claude.promptFor('review', { ...pr, repo: 'web' }), '/revisar https://github.com/acme/api/pull/42');
  fake.configure({ reviewPrompts: {} });
  assert.equal(claude.promptFor('review', pr), '/code-review https://github.com/acme/api/pull/42');
});

test('promptFor de review com template escolhido (skill) usa o template no lugar do configurado', () => {
  fake.configure({ reviewPrompts: { '*': '/code-review ${url}' } });
  assert.equal(claude.promptFor('review', pr, '/security-review ${url}'), '/security-review https://github.com/acme/api/pull/42');
});

test('promptFor das outras ações lê o template de cada configuração', () => {
  assert.match(claude.promptFor('summary', pr), /^Resuma a PR https:\/\/github\.com\/acme\/api\/pull\/42 /);
  assert.equal(claude.promptFor('gitflow', pr), '/gitflow https://github.com/acme/api/pull/42');
  assert.match(claude.promptFor('conflict', pr), /com a base \(main\)/);
  assert.equal(claude.promptFor('ask', pr, 'quem chama isso?'), 'Sobre a PR https://github.com/acme/api/pull/42 ("feat: AX-10 novo endpoint"): quem chama isso?');
  const delta = claude.promptFor('delta', { ...pr, reviewedOid: 'old123', headOid: 'new456' });
  assert.match(delta, /no commit old123/);
  assert.match(delta, /compare\/old123\.\.\.new456/);
});

test('promptFor recusa pedido desconhecido', () => {
  assert.throws(() => claude.promptFor('deploy', pr), /pedido desconhecido: deploy/);
});

test('languageRule segue a configuração e some quando vazia', () => {
  assert.match(claude.languageRule(), /^Responda inteiramente em pt-BR:/);
  fake.configure({ responseLanguage: 'en-US' });
  assert.match(claude.languageRule(), /^Responda inteiramente em en-US:/);
  fake.configure({ responseLanguage: '   ' });
  assert.equal(claude.languageRule(), '');
});

test('buildPrompt junta pedido, repositório local, contexto extra, regras e idioma, nessa ordem', () => {
  const repoPath = path.resolve('repo-local');
  fake.configure({ extraContext: 'Repo ${repo}, base ${base}.' });
  const text = claude.buildPrompt('review', { ...pr, path: repoPath, rulesText: 'REGRAS DA BASE' }, undefined, 'panel');
  const parts = text.split('\n\n');
  assert.equal(parts[0], '/code-review https://github.com/acme/api/pull/42');
  assert.equal(parts[1], `Repositório local: ${repoPath}`);
  assert.equal(parts[2], 'Repo api, base main.');
  assert.equal(parts[3], 'REGRAS DA BASE');
  assert.match(parts[4], /^Responda inteiramente em pt-BR/);
});

test('buildPrompt não repete a pasta quando ela é o primeiro workspace, nem no terminal', () => {
  const repoPath = path.resolve('repo-local');
  fake.vscode.workspace.workspaceFolders = [{ uri: fake.uri(repoPath) }];
  assert.ok(!claude.buildPrompt('summary', { ...pr, path: repoPath }, undefined, 'panel').includes('Repositório local'));
  fake.vscode.workspace.workspaceFolders = [];
  assert.ok(!claude.buildPrompt('summary', { ...pr, path: repoPath }, undefined, 'terminal').includes('Repositório local'));
  assert.ok(claude.buildPrompt('summary', { ...pr, path: repoPath }, undefined, 'chat').includes('Repositório local'));
});

test('buildPrompt sem idioma configurado não acrescenta a regra de idioma', () => {
  fake.configure({ responseLanguage: '' });
  assert.equal(claude.buildPrompt('gitflow', pr, undefined, 'panel'), '/gitflow https://github.com/acme/api/pull/42');
});

test('findingsRule usa o estilo configurado e volta ao padrão quando vazio', () => {
  fake.configure({ lineCommentStyle: 'Seja breve.' });
  assert.match(claude.findingsRule(), /em markdown: Seja breve\.$/m);
  fake.configure({ lineCommentStyle: '' });
  assert.ok(claude.findingsRule().includes(claude.DEFAULT_LINE_COMMENT_STYLE));
  assert.ok(claude.findingsRule().includes('```achados'));
});

test('deliver no terminal de uma review só leitura passa os bloqueios ao CLI', async () => {
  await claude.deliver({ ...pr, path: path.resolve('repo') }, 'texto', 'terminal', { review: true });
  const [terminal] = fake.state.terminals;
  assert.equal(terminal.options.shellPath, 'claude');
  assert.equal(terminal.options.shellArgs[0], 'texto');
  assert.equal(terminal.options.shellArgs[1], '--disallowedTools');
  assert.ok(terminal.shown);

  fake.configure({ readOnlyReview: false });
  await claude.deliver({ ...pr, path: path.resolve('repo') }, 'texto', 'terminal', { review: true });
  assert.deepEqual(fake.state.terminals[1].options.shellArgs, ['texto']);
});

test('deliver no terminal sem clone avisa e abre no painel do Claude Code', async () => {
  await claude.deliver(pr, 'texto', 'terminal');
  assert.match(fake.state.messages.warning[0].text, /não está aberto neste workspace/);
  assert.deepEqual(fake.state.executed, [{ id: 'claude-vscode.primaryEditor.open', args: [undefined, 'texto'] }]);
});


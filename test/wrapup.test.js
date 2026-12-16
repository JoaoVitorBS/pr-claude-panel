const test = require('node:test');
const assert = require('node:assert/strict');

const { needsWrapUp, wrapUpPrompt } = require('../lib/wrapup');

test('pede consolidação quando falta veredito, tabela de severidade ou bloco de achados', () => {
  assert.equal(needsWrapUp('10 findings, most severe first'), true);
  assert.equal(needsWrapUp('## Veredito: APROVAR\n```achados\n[]\n```'), true);
  assert.equal(needsWrapUp('## Veredito: APROVAR\n| Severidade | Onde |\n```achados\n[]\n```\nVeredito: APROVAR'), false);
  assert.equal(needsWrapUp(''), false);
});

test('o pedido de consolidação define as severidades, exige ler as regras e fecha com o veredito', () => {
  const prompt = wrapUpPrompt();
  for (const piece of ['Crítica', 'Alta', 'Média', 'Baixa', '## Regras conferidas', '```achados', 'Veredito: PEDIR MUDANÇAS', 'segurança']) assert.ok(prompt.includes(piece), piece);
});

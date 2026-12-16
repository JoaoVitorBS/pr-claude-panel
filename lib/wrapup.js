const VERDICT_HEADING = /^#{1,3}\s*Veredito\b/im;
const FINDINGS_BLOCK = /```achados\s*\n[\s\S]*?```/i;
const SEVERITY_TABLE = /\|\s*Severidade\s*\|/i;

/** A review command (a skill such as /code-review) answers in its own format; the panel needs verdict, severity and rules in one shape. */
function needsWrapUp(text) {
  const answer = String(text ?? '');
  if (!answer.trim()) return false;
  return !(VERDICT_HEADING.test(answer) && FINDINGS_BLOCK.test(answer) && SEVERITY_TABLE.test(answer));
}

function wrapUpPrompt() {
  return [
    'Consolide a revisão que você acabou de fazer, em português do Brasil, neste formato e nesta ordem, sem repetir a análise inteira:',
    '',
    '## Veredito: APROVAR | PEDIR MUDANÇAS | COMENTAR',
    'Uma ou duas frases com o porquê da decisão.',
    '',
    '## Achados por severidade',
    'Uma tabela `| Severidade | Onde | O que está errado | Regra |`, da mais grave para a mais leve. Onde é `arquivo:linha`. Regra é o arquivo de regra do repositório que o achado contraria (AGENTS.md, CLAUDE.md, .agents/rules/…, BRANCHING.md, CONTEXT.md, glossário, ADR) ou "—" quando é bug sem regra escrita.',
    'Severidade:',
    '- Crítica: falha de segurança ou de autorização, perda ou corrupção de dado, quebra em produção ou de contrato com outro sistema.',
    '- Alta: bug provável num fluxo principal, ou quebra de uma regra que o repositório trata como lei (arquitetura, isolamento, segurança, migração).',
    '- Média: bug em caso de borda, falta de teste para um comportamento novo, quebra de convenção escrita.',
    '- Baixa: legibilidade, nome, estilo, sugestão.',
    '',
    '## Regras conferidas',
    'Antes de escrever esta seção, abra de fato, na branch base da PR, os arquivos de regra, de domínio e as ADRs listados no seu contexto que tocam os arquivos alterados (inclusive segurança, infraestrutura, deploy e migração quando a PR mexe nisso). Liste quais leu e, para cada um, se a PR está de acordo ou qual trecho contraria. Se algum achado anterior não se sustenta diante das regras, retire-o; se as regras revelam um problema que a revisão não viu, acrescente.',
    '',
    'Depois, o bloco ```achados com os achados de linha (severity "crítica", "alta", "média" ou "baixa") e, por último, a linha "Veredito: APROVAR", "Veredito: PEDIR MUDANÇAS" ou "Veredito: COMENTAR". Qualquer achado crítico ou alto leva a PEDIR MUDANÇAS. Não comente nem publique nada no GitHub.',
  ].join('\n');
}

module.exports = { needsWrapUp, wrapUpPrompt };

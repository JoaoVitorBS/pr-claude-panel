# Changelog

## 1.7.2

- Consolidação da revisão (`prClaude.reviewWrapUp`, ligada): quando a skill de review responde no formato dela (ex.: "10 findings" em inglês), o Claude fecha na mesma conversa, em pt-BR, com o veredito e o porquê, a tabela de achados por severidade (crítica, alta, média, baixa) com a regra do repositório que cada um contraria, as regras e ADRs que ele abriu de fato e o bloco de achados de linha. Achado crítico ou alto leva a pedir mudanças.
- Severidade crítica nos achados; a faixa de publicar mostra a contagem por severidade.
- O contexto lista as ADRs cujo nome casa com os arquivos alterados, para o Claude começar por elas.

## 1.7.0

Codex
- Codex como segundo revisor: na seta do Revisar e no lote, escolha Claude, Codex ou Claude + Codex (`prClaude.reviewEngines`). O Codex roda pelo Codex CLI em sandbox só leitura, no head da PR (`npm i -g @openai/codex` e `codex login`).
- Com os dois, o chat mostra o consenso (os dois apontaram, só o Claude, só o Codex) e o veredito combinado; o modal de publicar recebe os achados juntos, marcados pela origem.

Suas PRs
- Barra "Sua PR": **Responder comentários** (sugestão editável por conversa aberta, publica como resposta e opcionalmente resolve), **Corrigir o que pediram** e **Consertar o CI** (o Claude escreve só num worktree na branch da PR, com push, commit e escrita no GitHub bloqueados; você vê o diff e escolhe descartar, abrir no editor ou commitar e enviar) e **Descrição** (gera ou melhora a partir do diff, dos commits e da demanda).

Git Flow
- Tela **Promoção**: por repositório e demanda, o que entrou numa etapa e falta subir, o que espera aceite e o que está dentro ou fora do pacote de release, com o motivo e o check que guarda o pacote.
- Avisos na lista e na PR: branch sem demanda, passagem sem a PR de trabalho, PR parada há N dias e base errada, com "Ajustar ao fluxo" e "Abrir o pacote de release". Configuração `prClaude.flow` (desligada por padrão).

Lista
- Filtros: autor, label, tamanho, idade, CI, "Eu estou travando", "Esperando o autor" e "Sem revisor", combináveis, com filtros salvos (`prClaude.savedFilters`).
- Ordenação: mais recentes, mais antigas, maiores, menores, CI vermelho primeiro e mais comentadas.
- Seleção múltipla com ações em massa (aprovar, label, revisor, re-rodar CI, revisar com o Claude, abrir no GitHub), sempre com confirmação, progresso e resumo das falhas.
- Tela **Métricas**: tempo até a 1ª review e até o merge (mediana e p90), PRs paradas, fila de review por pessoa e merges por semana.

Conectores
- Avisos no Slack e no Teams por webhook, com a URL no cofre de segredos do VS Code: revisão terminou, lote terminou, sua PR recebeu aprovação ou pedido de mudança, CI da sua PR falhou (`prClaude.connectors.events`).
- `prClaude.taskApi.<prefixo>.update`: no merge de uma PR com código de demanda, pergunta "Mover AX-NNN para <etapa>?" e só então chama a API.
- `prClaude.observabilityHint`: texto somado ao "Diagnosticar CI" (por exemplo, consultar Grafana/Loki pelos MCPs).

## 1.6.2

- Testes automatizados (`npm test`, 121 casos) e CI no GitHub, que verifica a sintaxe, roda os testes e empacota a cada push.
- O aviso de fim da revisão em lote conta só as PRs daquela rodada e volta a avisar quando a mesma PR é revisada de novo.
- A limpeza de worktrees antigos apaga também pastas em caminho com acento no Windows.

## 1.6.1

- Corrige o chat que só respondia "Terminou com erro": quando o Claude não acha a conversa anterior da PR (aberta noutra pasta), a extensão começa uma nova com o mesmo pedido e avisa no chat. A pasta passa a usar a letra do drive em minúscula, como o VS Code, para não perder a conversa ao retomar.
- O erro do Claude aparece com o motivo, e o chat não mostra mais um "undefined" solto quando as informações do repositório não carregam.

## 1.6.0

Segurança da revisão
- Revisão só leitura (`prClaude.readOnlyReview`, ligada): no Revisar, na escolha de skill, no lote e no terminal o Claude não edita arquivos, não commita, não troca de branch, não dá push e não comenta, aprova nem faz merge no GitHub. O bloqueio é do próprio Claude Code (`--disallowedTools`), não depende do modelo obedecer. A próxima pergunta livre volta ao normal e o chat mostra o selo "Só leitura".
- A revisão lê o código no head da PR (`prClaude.reviewInWorktree`, ligada): um worktree temporário na pasta da extensão, sem mexer na branch nem nos arquivos da sua cópia local. O lote o apaga ao terminar; os com mais de 1 dia são limpos sozinhos.

Publicar a review
- Cada achado vira comentário na linha: o Claude devolve um bloco de achados, o chat mostra uma lista compacta e o modal publica uma review só, com o resumo e os comentários marcados (texto editável). Achado fora do diff vai para o corpo da review em "Fora do diff", sem 422 do GitHub.
- `prClaude.lineCommentStyle`: estilo do comentário na linha (padrão: informal, em três partes, sem emoji).

Lote e acompanhamento
- O lote e os chats continuam rodando com a aba do painel fechada; ao reabrir, o painel mostra o lote, os chats em andamento e o chat ao vivo.
- "Mudou desde a revisão do Claude" na lista e na árvore, e o botão "Revisar só o novo" (`prClaude.deltaReviewPrompt`).
- Revisão automática opcional (`prClaude.autoReview`): quando pedem a sua review numa PR aberta, ela entra na fila do lote, sem publicar nada.
- Tempo e custo do Claude no chat ("Pronto em 41s · US$ 0,32"), em cada PR do lote e no total do lote.
- A árvore da barra lateral mostra o andamento e o veredito de cada PR e um contador das revisões prontas ainda não abertas ou aguardando a sua permissão.

Demanda
- O código da demanda no título ou na branch vira link para o card (`prClaude.taskLinks`) na lista, no detalhe e na árvore, com "Abrir o card da demanda". Opcional: `prClaude.taskApi` mostra a etapa do card ao lado (`AX-2291 · Em andamento`), com a credencial lida do ambiente ou de um `.env`, nunca da configuração.

## 1.5.0

- Seta ao lado de "Revisar" escolhe a skill ou o comando de review: as skills de revisão do repositório, o /code-review em quatro profundidades, o /security-review e a busca entre todas as skills e comandos. Dá para salvar a escolha como padrão do repositório.
- A revisão em lote também escolhe o comando; quando um repositório não tem a skill escolhida, vale o padrão dele, e a PR avisa.

## 1.4.0

- Depois de uma resposta do Claude no chat, botões "Só comentar" e "Comentar e aprovar / pedir mudanças" publicam a resposta como review no GitHub, com a decisão sugerida pelo Claude já escolhida. O texto abre num modal para editar e trocar a decisão antes de publicar.
- O Claude fecha toda revisão com um veredito (aprovar, pedir mudanças ou comentar); a revisão em lote mostra a sugestão em cada PR.

## 1.3.0

- Revisão em lote: botão "Revisar em lote" em cada seção do painel. Você marca as PRs, escolhe quantas rodam ao mesmo tempo, e cada uma é revisada no chat dela, em segundo plano. Cada PR mostra na lista se está na fila, revisando, aguardando permissão, pronta ou com falha, e um aviso chega quando o lote termina.
- Regras do repositório em todo pedido ao Claude: CLAUDE.md, AGENTS.md, regras em .agents/rules, BRANCHING.md, CONTEXT.md, glossários, ADRs e a especificação da demanda (AX-NNN do título ou da branch), lidos da branch base da PR. O chat mostra a lista do que foi carregado.
- A PR de um repositório aberto no workspace roda na pasta certa mesmo quando a extensão Git ainda não o detectou; sem clone local, o Claude roda numa pasta neutra e lê tudo pelo gh, em vez de herdar as regras de outro repositório.
- Configurações `prClaude.batchConcurrency` e `prClaude.repoContext`.

## 1.2.1

- Respostas do Claude sempre em pt-BR, inclusive de comandos com relatório em inglês como `/code-review`; idioma configurável em `prClaude.responseLanguage`.
- "Default (recommended)" do seletor de modelo aparece como "Padrão (recomendado)".

## 1.2.0

- Árvore de PRs própria na barra lateral (ícone de pull request): categorias por repositório aberto, configuráveis em `prClaude.tree.queries`, no mesmo formato do `githubPullRequests.queries`. Clicar numa PR abre o painel; a cor do ícone mostra o CI. Substitui a árvore da extensão GitHub Pull Requests.

## 1.1.0

- Notificações de PR do GitHub (review pedida, menção, comentário, CI, atividade nas suas PRs): popup no VS Code com "Abrir no painel", notificação do sistema quando o VS Code não está em foco e um sino no painel com a lista e "marcar como lida".
- Configurações `prClaude.notifications.*` para ligar, escolher os motivos e o intervalo.

## 1.0.2

- Faixa do GitHub no topo da PR: Aprovar, Pedir mudanças, Comentar, Merge (com a opção de ignorar as regras para admins), Atualizar branch e Re-rodar CI, com atalhos `a`, `x`, `c` e `m`.
- Menu de `/` no chat com os comandos e skills do repositório, troca de modo e de modelo, nova conversa e continuar no terminal.
- Seletor de modelo no chat.

## 1.0.1

- Chat do Claude começa no modo Auto, como no Claude Code, e o modo troca no próprio chat (Auto, Perguntar antes, Aceitar edições, Só planejar) sem reiniciar a conversa.

## 1.0.0

Primeira versão pública.

- Painel de PRs no layout e nas cores do GitHub (tema escuro e claro).
- Conversa, commits, checks e arquivos alterados, com as ações do GitHub pela sua conta do `gh`.
- Caixa de merge com método, auto-merge, atualização da branch e merge ignorando as regras para admins.
- Chat do Claude Code ao lado da PR, com pedidos de permissão no painel e conversa por PR.
- Fontes, contexto, comandos e aparência configuráveis.

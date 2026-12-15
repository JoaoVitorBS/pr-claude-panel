# PR Panel for Claude Code

GitHub pull requests in a GitHub-style panel inside VS Code, with **Claude Code built in**. Review, chat with Claude about the PR, read checks and diffs, comment on lines, approve, request changes and merge — all with **your own** GitHub CLI login and **your own** Claude Code account. No bot, no shared key.

> The interface is in Brazilian Portuguese (pt-BR).

![Conversa, caixa de merge e chat do Claude](images/chat.png)

**Requirements:** [GitHub CLI](https://cli.github.com) logged in (`gh auth login`) and [Claude Code](https://claude.com/claude-code) installed and logged in.

---

## Português

Painel de pull requests do GitHub dentro do VS Code, no layout e nas cores do próprio GitHub, com o **Claude Code integrado**. Tudo sai pela **sua** conta: as ações do GitHub pelo `gh`, as do Claude pela sua conta do Claude Code.

### Abrir

- `PR com Claude: Abrir o painel de PRs` na paleta de comandos;
- o ícone **Pull Requests** na barra de atividades: uma árvore por repositório aberto, com as categorias de `prClaude.tree.queries`; clicar numa PR abre o painel nela;
- o contador de PRs esperando a sua review na barra de status.

A árvore dispensa a extensão GitHub Pull Requests. Se você já configurou `githubPullRequests.queries`, ela usa as mesmas categorias até você definir as suas.

### O que tem

- **Lista** por fontes configuráveis (qualquer busca do GitHub), com CI, situação da review, conflito, labels, revisores, comentários e tamanho. Filtros por texto, repositório, CI vermelho, conflito, mudanças pedidas, aprovadas e rascunhos.
- **Conversa**: descrição (editável), comentários, reviews com as conversas de código (responder, resolver, reabrir) e a linha do tempo da PR.
- **Caixa de merge**: situação da review e dos checks, conflito ou branch desatualizada (atualizar com merge ou rebase), método de merge, título e descrição do commit, excluir a branch, auto-merge e merge ignorando as regras da branch para quem é admin.
- **Barra lateral**: revisores (pedir, remover, pedir de novo, descartar review), responsáveis, labels, milestone, issues vinculadas e troca da branch base.
- **Commits**, **Checks** (por workflow, re-rodar os que falharam) e **Arquivos alterados** (árvore, diff com número de linha, marcar como visto, comentar numa linha, concluir a review).
- **Chat do Claude ao lado da PR**: a sessão roda com a sua conta do Claude Code, na pasta do repositório. Respostas chegam em tempo real, os comandos que o Claude roda aparecem no chat e os pedidos de permissão aparecem para você permitir ou negar. Cada PR tem a sua conversa, que continua depois de fechar o VS Code e pode ser retomada num terminal.
- **Escolher a review**: a seta ao lado de "Revisar" lista as skills de revisão do repositório, o /code-review por profundidade e o /security-review, com busca entre todas as skills e comandos; a escolha pode virar o padrão do repositório.
- **Publicar a review**: depois de uma resposta do Claude, "Só comentar" ou "Comentar e aprovar / pedir mudanças" publicam o texto como review no GitHub, com a decisão sugerida pelo Claude já escolhida e editável antes de enviar.
- **Revisão em lote**: "Revisar em lote" em cada seção revisa as PRs marcadas numa fila em segundo plano, com o andamento de cada uma na lista. Nada é postado no GitHub.
- **Regras do repositório**: todo pedido ao Claude leva a lista de regras e de contexto de domínio do repositório (CLAUDE.md, AGENTS.md, .agents/rules, BRANCHING.md, CONTEXT.md, glossários, ADRs, especificação da demanda), tirada da branch base da PR, e o chat mostra o que foi carregado.
- **Atalhos do Claude**: revisar, resumir, diagnosticar CI, resolver conflito, checkout, perguntar sobre um arquivo, uma linha, um commit ou um comentário de review, e melhorar um comentário antes de postar.
- **Notificações**: a cada 2 minutos a extensão lê as notificações de PR do GitHub (review pedida, menção, comentário, CI, atividade nas suas PRs) e avisa no VS Code, no sistema operacional quando o VS Code não está em foco e no sino do painel. No celular, use o app do GitHub (mesmas notificações) ou o do Claude.
- **Revisão segura**: toda revisão roda só leitura (o Claude Code bloqueia edição, commit, push e ações no GitHub) e lê o código no head da PR num worktree temporário, sem mexer na sua cópia local.
- **Comentário na linha**: os achados da revisão viram comentários nas linhas do diff, publicados numa review só depois de você conferir e editar.
- **Acompanhamento**: o lote sobrevive a fechar o painel; a lista e a árvore avisam quando a PR mudou desde a revisão ("Revisar só o novo"); tempo e custo de cada revisão; revisão automática opcional quando pedem a sua review.
- **Demanda**: o código da demanda no título ou na branch vira link para o card do seu gestor de tarefas, com a etapa quando houver API de leitura.
- **Codex como segundo revisor**: Claude, Codex ou os dois, com o consenso dos achados e o veredito combinado.
- **Suas PRs**: responder comentários, corrigir o que pediram e consertar o CI num worktree (push só no seu clique) e gerar a descrição.
- **Git Flow**: tela de promoção entre as etapas, pacote de release e avisos de fluxo (`prClaude.flow`).
- **Lista**: filtros salvos, ordenação, ações em massa e tela de métricas.
- **Conectores**: avisos no Slack/Teams, mover o card da demanda no merge e dica de observabilidade no diagnóstico de CI.
- **Configurar**: fontes, contexto extra enviado em todo pedido, comando de review por repositório, texto de cada ação, modelo e permissões do chat, tema (segue o VS Code, GitHub escuro ou claro), fonte, tamanho, densidade e cor de destaque.

Atalhos de teclado: `/` busca, `r` atualiza, `j`/`k` navegam, `1`–`4` trocam de aba, `a` aprova, `x` pede mudanças, `c` comenta, `m` faz merge, `Esc` fecha. No chat, `/` abre o menu de comandos e skills do repositório, modo e modelo.

![Arquivos alterados](images/files.png)

![Caixa de merge](images/merge.png)

### Configurações principais

| Configuração | Para quê |
|---|---|
| `prClaude.sections` | As seções da lista. Cada uma é uma busca do GitHub; `\|\|` soma buscas. |
| `prClaude.tree.queries` | Categorias da árvore da barra lateral. Variáveis `${owner}`, `${repository}`, `${user}`, `${today-3d}`; `default` = todas as abertas. |
| `prClaude.batchConcurrency` | Quantas PRs a revisão em lote revisa ao mesmo tempo (1 a 4). |
| `prClaude.repoContext` | Contexto extra por repositório, somado às regras lidas da branch base. |
| `prClaude.readOnlyReview` / `prClaude.reviewInWorktree` | Revisão só leitura e leitura do código no head da PR. |
| `prClaude.autoReview` | Revisa sozinho quando pedem a sua review (não publica nada). |
| `prClaude.taskLinks` / `prClaude.taskApi` | Link e etapa do card da demanda (`ABC-123`). |
| `prClaude.reviewPrompts` | Comando de review por repositório (`*` vale para os demais). |
| `prClaude.extraContext` | Texto enviado em todo pedido ao Claude. |
| `prClaude.claudeTarget` | Onde o Claude abre: chat no painel, painel do Claude Code ou terminal. |
| `prClaude.chatModel` / `prClaude.chatPermissionMode` | Modelo e modo de permissão do chat. |
| `prClaude.statusBarOwner` | Restringe o contador da barra de status a um usuário ou organização. |

### Privacidade

A extensão não tem servidor. Ela chama o `gh` e o `claude` instalados na sua máquina; nada passa por terceiros além do GitHub e da Anthropic, pelas suas próprias contas.

---

Este projeto não é afiliado à Anthropic nem ao GitHub. Claude é marca da Anthropic; GitHub é marca da GitHub, Inc. Ícones: [Primer Octicons](https://github.com/primer/octicons) (MIT).

Licença [MIT](LICENSE) · [João Vitor Siqueira](https://github.com/JoaoVitorBS)

# Changelog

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

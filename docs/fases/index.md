# Decisões de engenharia por fase

Este índice acompanha a evolução da API de pagamentos Pix. Cada registro explica **o que mudou, qual problema motivou a mudança, por que escolhemos aquele desenho e como verificamos o resultado**. Instruções gerais de execução pertencem ao README da raiz; aqui ficam as decisões e suas evidências.

| Fase | Registro | Resultado observado |
| --- | --- | --- |
| 0 — Validação do provedor | [Sandbox do Juntos Se Faz](00-validacao-sandbox.md) | Acesso e criação de Pix simulado demonstrados no Thunder Client |
| 1 — Fundação | [API versionada, banco e Swagger](01-fundacao-api.md) | Fundação exercitada no Compose isolado, com migração e testes |
| 2 — Pagamentos Pix | [Criação, consulta e idempotência](02-pagamentos-pix.md) | Pix criado no staging pelo Swagger; mesmo registro consultado após reiniciar a API |
| 3 — Segurança e falhas | [Credencial de operador e erros seguros](03-seguranca-e-falhas.md) | Consulta rejeitada sem credencial e recuperada no Swagger após autorização |
| 4 — Entrega reproduzível | [Ensaio limpo e aceite final](04-entrega-reproduzivel.md) | Instalação e testes em ambiente isolado; criação, consulta e replay pelo Swagger no staging |

## Como registrar as próximas fases

1. **O que foi feito:** comportamento que existe ao fim da fase e os arquivos que ajudam a rastreá-lo.
2. **Por que fizemos:** problema concreto, restrição ou risco que motivou a mudança.
3. **Por que desse jeito:** alternativa considerada, benefício e custo da escolha.
4. **Como verificamos:** cenário, resultado e o que a evidência não demonstra. Separe teste automatizado, prova no sandbox e revisão de código.
5. **O que ficou de fora:** limites e próximas decisões. Não descreva um plano como funcionalidade já entregue.

Adicione o registro e atualize este índice no fechamento da fase. Use dados fictícios e resultados sanitizados; não inclua credenciais, dados pessoais ou exportações autenticadas de clientes HTTP.

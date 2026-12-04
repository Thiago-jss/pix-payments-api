# Fase 1 — Fundação da API

## O que foi feito

A aplicação NestJS sobe pelo Docker Compose com PostgreSQL e uma migração versionada do Prisma. A rota `GET /api/v1/health` verifica a conexão com o banco: devolve `200` quando a consulta de saúde responde e `503` com um corpo genérico quando ela falha. O Swagger UI está em `/docs`, e a especificação gerada, em `/docs-json`.

## Por que fizemos

O avaliador precisa conseguir subir o projeto do zero sem depender de um PostgreSQL já instalado, de ajustes manuais no schema ou de um token de pagamentos para abrir a documentação. A fundação também precisava expor erros de banco sem vazá-los na resposta HTTP e manter configuração, migração e documentação alinhadas antes de acrescentarmos a criação de pagamentos.

## Por que desse jeito

| Decisão | Motivo e alternativa |
| --- | --- |
| **Banco → migração → API** em [`compose.yaml`](../../compose.yaml) | Um banco que aceita conexões não necessariamente tem o schema aplicado. Um serviço de migração separado espera o banco, roda `prisma migrate deploy` e precisa terminar com sucesso para a API iniciar. Isso evita depender de `db push` ou de uma etapa manual. O banco fica na rede do Compose, sem publicar sua porta no host. |
| **Prefixo global `api` e versão URI `v1`** em [`src/app.setup.ts`](../../src/app.setup.ts) | Colocar `api/v1` em cada controller duplicaria a convenção e dificultaria trocar a versão de uma rota sem mexer nas demais. O bootstrap é compartilhado entre o runtime e os testes HTTP; o Swagger documenta o caminho gerado, sem duplicar o prefixo. |
| **Health consulta o banco** em [`health.controller.ts`](../../src/health/health.controller.ts) e [`prisma.service.ts`](../../src/prisma/prisma.service.ts) | Retornar um `200` fixo só mostraria que o processo HTTP está vivo. O `SELECT 1` verifica a conectividade necessária à aplicação. O limite de espera do HTTP e o timeout da consulta no driver tratam problemas diferentes: um não substitui o outro. |
| **Invariantes na [migração SQL](../../prisma/migrations/20261203120101_create_payments/migration.sql)** | Valor positivo em centavos, moeda BRL e unicidade da chave de idempotência são protegidos no PostgreSQL. Uma validação só em código não impediria escritas concorrentes de gravar a mesma chave. A constraint impede registros duplicados; a prevenção de chamadas externas duplicadas ainda depende do fluxo de reserva da fase de pagamentos. |

## Como verificamos

- O Compose foi exercitado com banco e volume locais descartáveis. A migração aplicou em banco vazio, e o PostgreSQL aceitou dados sintéticos válidos e rejeitou valor não positivo, moeda inválida e duplicidade de chave.
- O `/api/v1/health` passou por `200 → 503 → 200` conforme o banco ficou indisponível e se recuperou. O Swagger abriu, a especificação listou a rota versionada com as duas respostas, e os caminhos fora do contrato retornaram `404`.
- O [teste de consulta lenta](../../test/prisma.query-timeout.spec.ts) usa uma conexão PostgreSQL estabelecida e chama o driver por meio do Prisma, sem passar pelo timeout HTTP. Antes da correção, a consulta completava; depois, o driver a rejeitou e a consulta seguinte funcionou sem reiniciar a aplicação.
- O Claude Code executou a suíte: 8 testes passaram com PostgreSQL descartável; sem `TEST_DATABASE_URL`, o teste de integração é pulado. Typecheck, lint e build também passaram. O código e as saídas foram revisados separadamente.

## Limites e continuidade

Ainda não há endpoints de pagamento nem integração da aplicação com o gateway. A espera por uma conexão e a consulta têm limites de 2 segundos no cliente; **isso não comprova que o PostgreSQL cancelou a execução nem que uma escrita falhou**. Na fase de pagamentos, uma escrita de resultado desconhecido não poderá ser tratada como autorização para reenviar. O [aviso em `effect`](https://github.com/advisories/GHSA-7589-6fvf-x4pw) em uma dependência transitiva continua registrado; não identificamos uso da funcionalidade afetada na rota atual, e não foi aplicado downgrade automático do Prisma.

**Como explicar na entrevista:** “O ponto da fundação foi subir de forma reproduzível, com banco, migração e API em ordem. Em revisão, percebemos que devolver `503` rápido não bastava: a consulta ainda podia ocupar uma conexão. Colocamos o timeout no driver e provamos o comportamento com uma consulta lenta em PostgreSQL real.”

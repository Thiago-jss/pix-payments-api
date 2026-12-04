# Fase 2 — Criação e consulta de pagamentos Pix

## O que foi feito

- `POST /api/v1/payments` recebe `productId` e o cabeçalho `Idempotency-Key`. Para o produto `digital-guide`, o servidor usa o preço do catálogo: `3990` centavos em BRL. Uma criação validada e gravada retorna `201` com `Location`; a repetição da mesma intenção retorna `200` com o registro existente. A mesma chave para outro produto retorna `409`.
- `GET /api/v1/payments/{id}` consulta o registro pelo UUID local, sem pedir dados ao provedor. O Swagger documenta os dois endpoints, os campos e os erros.
- A integração usa o staging da Juntos Se Faz. A API só aceita o código Pix simulado, não pagável, vinculado ao ID devolvido pelo provedor. `201` confirma criação do registro simulado, não pagamento.

## Por que fizemos

A API precisava criar um Pix de teste e depois consultar **a mesma transação**. O staging da Juntos Se Faz gera respostas simuladas, mas não persiste as transações: o GET do provedor apenas devolve o ID informado. Por isso o PostgreSQL guarda os registros que a nossa API consegue consultar. Também era necessário evitar um novo envio ao gateway se o cliente repetir a mesma intenção, inclusive quando a primeira resposta não chegar.

## Por que desse jeito

| Decisão | Motivo e alternativa |
| --- | --- |
| **Preço definido no servidor** em [`catalog.ts`](../../src/payments/services/catalog.ts) | O cliente escolhe o produto, não o preço nem a moeda. Guardamos o valor em centavos e convertemos para reais somente na integração. Um catálogo pequeno resolve o escopo sem criar CRUD de produtos. |
| **Reserva atômica antes do HTTP** em [`prisma-payment.repository.ts`](../../src/payments/repositories/prisma-payment.repository.ts) | `INSERT … ON CONFLICT (idempotency_key) DO NOTHING RETURNING` concede a reserva a uma só requisição. Consultar a chave e depois chamar o gateway sem reservar deixaria duas requisições concorrentes passarem. Não mantemos transação aberta durante a chamada externa. |
| **Resultado incerto não vira rejeição** em [`payments.service.ts`](../../src/payments/services/payments.service.ts) | Só a rejeição reconhecida do provedor vira `INTEGRATION_ERROR`. Timeout ou resposta que não pode ser validada viram `UNKNOWN` quando a escrita é confirmada. Se o banco não confirmar a escrita, a API devolve `503`: uma escrita sem confirmação já pode ter sido efetivada. A chave existente não autoriza reenviar. |
| **Contrato externo isolado** em [`juntos-se-faz.gateway.ts`](../../src/payments/gateways/juntos-se-faz.gateway.ts) | O adaptador traduz e valida o protocolo do staging: valor, referência local, ambiente, estados esperados e formato Pix. O serviço coordena o pagamento sem conhecer o JSON do provedor; os testes substituem o adaptador sem precisar de um segundo gateway. |

## Como verificamos

- **Staging, operação manual pelo candidato:** no Swagger da API local, uma criação real contra o sandbox retornou `201`, `Location`, `PENDING`, `3990` centavos em BRL e `simulated: true`. Após reiniciar apenas a API no Compose, o GET pelo mesmo UUID retornou `200` com os mesmos dados. O POST verificou a integração com o staging; o GET pós-reinício verificou a consulta ao registro local.
- **PostgreSQL descartável e gateway controlado em teste:** duas requisições concorrentes e uma rajada de dez com a mesma chave resultaram em um só registro e um envio por cenário. Também foi observado `503` por atraso na confirmação da escrita final seguido de leitura de `PENDING`, sem novo envio. Veja [`payments.database.spec.ts`](../../test/payments.database.spec.ts).
- **Correções de revisão:** requisições com e sem barra final passaram a devolver `Location` que leva a `GET 200`; o mapeamento do gateway passou a aceitar somente os quatro estados documentados. A limpeza da suíte de banco ficou restrita às linhas que cada teste criou; três registros alheios permaneceram intactos.
- **Resultados automatizados:** Claude Code executou 112 testes com PostgreSQL recém-migrado, além de typecheck, lint e build. O código e os registros da execução foram revisados separadamente. A integração de staging foi verificada manualmente, não pela suíte automatizada.

## Limites e continuidade

A solução não confirma liquidação nem garante execução exatamente uma vez no provedor. Um registro pode ficar em `CREATING` após uma interrupção ou em `UNKNOWN` após resultado incerto; ambos bloqueiam o reenvio pela mesma chave. Não há reconciliação automática: a consulta do staging não é uma fonte de verdade sobre transações anteriores. Nesta fase, a API é uma demonstração local de um único comerciante, não um serviço público nem uma solução multiusuário.

**Como explicar na entrevista:** “O sandbox simula a criação, mas não guarda o que devolveu. Usei PostgreSQL para poder consultar a transação depois. Antes de chamar o gateway, reservo a chave no banco: só quem reservou chama o provedor. Se a resposta se perder, não tento outra vez por conta própria, porque perder a resposta não prova que a operação falhou.”

# Fase 0 — Validação do sandbox

## O que foi feito

Validamos manualmente o ambiente de testes do Juntos Se Faz no Thunder Client antes de escrever o adaptador. O `GET /gateway/api/v1/health` retornou `200 OK`. O `POST /gateway/api/v1/payments`, com dados fictícios e `method: pix`, retornou `201 Created`, um identificador do provedor e um código Pix simulado não pagável. A resposta indicou `environment: staging`, `simulated: true` e `status: pending`.

## Por que fizemos

O desafio exige integração com um provedor em ambiente de testes. Validar o acesso e a criação primeiro reduziu o risco de escrever um adaptador para um fluxo indisponível ou interpretar uma resposta de exemplo como uma transação real. O `201` mostrou que a solicitação de criação simulada foi aceita, não que houve pagamento ou liquidação.

## Por que desse jeito

Usamos **um provedor e um método de pagamento** para priorizar o fluxo completo de Pix em vez de dividir o esforço entre integrações que o desafio não exige. O teste foi feito diretamente no sandbox para observar o contrato antes de encapsulá-lo no código da aplicação.

A [referência oficial do gateway](https://www.juntosefaz.com.br/gateway/docs) esclarece que o simulador **não grava transações**. A listagem devolve um recurso demonstrativo e a consulta por ID não recupera o registro de uma criação anterior. Usar essas respostas como histórico seria incorreto. Por isso, a API do projeto vai gravar o resultado da criação no PostgreSQL e consultar seu próprio registro pelo ID local.

## O que essa validação não prova

Ela prova acesso e criação simulada no **sandbox do fornecedor**. Não prova a integração pela aplicação, persistência local do pagamento ou liquidação. Os caminhos acima são do provedor; as rotas da nossa API serão publicadas sob `/api/v1`.

**Como explicar na entrevista:** “Validei o Pix no sandbox antes de escrever o adaptador. A integração simulava a criação, mas não gravava os pagamentos. Isso determinou que o nosso histórico ficasse no PostgreSQL, não na listagem demonstrativa do gateway.”

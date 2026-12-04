# Fase 3 — Segurança e tratamento de falhas

## O que foi feito

O POST e o GET de pagamentos agora exigem uma credencial de operador via Bearer. Health e Swagger continuam acessíveis localmente sem autenticação. O Swagger permite autorizar chamadas com o token de operador, sem preencher uma credencial por padrão nem manter a autorização após recarregar a página.

Credenciais ausentes ou inválidas na requisição resultam em `401` com `WWW-Authenticate`. Se a credencial de operador não estiver configurada corretamente na API, as operações de pagamento que chegarem ao guard retornam `503`. A API não devolve trechos de JSON malformado nem detalhes do parser na resposta.

## Por que fizemos

A credencial da Juntos Se Faz só autoriza a aplicação a chamar o gateway. Ela não define quem pode criar ou ler registros locais. Um UUID ou uma chave de idempotência também não concede acesso. Precisávamos proteger a operação antes de acessar o banco ou consumir a cota do provedor, incluindo consultas por IDs conhecidos e repetições com chaves existentes.

## Por que desse jeito

| Decisão | Motivo e alternativa |
| --- | --- |
| **Guard no controller de pagamentos** em [`payments-auth.guard.ts`](../../src/payments/guards/payments-auth.guard.ts) | O guard aplica a mesma política ao POST, ao GET e aos replays antes de chamar o serviço. Um único token atende a demonstração local de um comerciante sem introduzir contas, sessões ou JWT. O health não depende dessa credencial. |
| **Duas credenciais independentes** em [`operator-credential.ts`](../../src/payments/guards/operator-credential.ts) e no [`compose.yaml`](../../compose.yaml) | `PAYMENTS_API_TOKEN` autoriza chamadas à nossa API; `JUNTOS_GATEWAY_TOKEN` autentica a aplicação no staging. A configuração recusa reutilizar o mesmo valor. Ambos entram só no contêiner da API em execução e ficam vazios no exemplo. |
| **Resposta de erro na fronteira HTTP** em [`body-parser-error.filter.ts`](../../src/http/body-parser-error.filter.ts) | O parser roda antes do guard e pode incluir trechos da entrada na mensagem original. O filtro reescreve os erros reconhecidos do parser sem apagar mensagens úteis de validação de negócio nem alterar o limite de tamanho. Por isso um JSON malformado pode receber `400` antes de uma eventual recusa `401`. |
| **Swagger usa a mesma política da API** em [`openapi.ts`](../../src/openapi.ts) | O botão **Authorize** apenas envia o Bearer. Quem decide se a operação pode avançar é o servidor. Documentamos um token opaco, não JWT, e não persistimos a autorização entre páginas recarregadas. |

## Como verificamos

- **API local:** após recriar somente a API, o PostgreSQL permaneceu em execução. A consulta sem credencial ao registro criado na Fase 2 retornou `401` com o desafio Bearer. Após autorizar no Swagger, o candidato recuperou o mesmo registro com `PENDING`, `3990` centavos em BRL e `simulated: true`. Não foi feito outro POST ao gateway para validar autenticação.
- **Testes automatizados:** Claude Code executou 165 testes com PostgreSQL descartável e recém-migrado, além de typecheck, lint e build. Os [testes HTTP](../../test/payments.auth.spec.ts) cobrem recusa sem consulta ao banco ou chamada externa, separação das credenciais, JSON inválido sem eco e limite de corpo. As regressões de concorrência e de reenvio passaram usando o guard real.
- **Compose isolado e navegador:** com credenciais sintéticas, o navegador exercitou o `Try it out` com e sem autorização e verificou que o Swagger não mantém a autorização após recarga. Esse teste não chamou o gateway real. Código, testes e registros da execução foram revisados separadamente.

## Limites e continuidade

O operador autorizado tem acesso à coleção inteira do comerciante. Não há isolamento por usuário, papéis, limite de requisições ou rotação sem recriar a API. A porta publicada pelo Compose fica em loopback; esta é uma demonstração local, não uma configuração pronta para publicação na internet. Capturas do Swagger após autenticação devem excluir o cURL gerado e os headers, pois podem mostrar o Bearer.

**Como explicar na entrevista:** “Separei quem pode operar nossa API de como ela se autentica no gateway. O guard barra a requisição antes de consultar o banco ou chamar o provedor. No Swagger, demonstrei isso consultando o mesmo Pix: sem credencial deu `401`; depois de autorizar, recuperei o registro que já estava no banco.”

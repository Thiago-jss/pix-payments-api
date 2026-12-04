# Fase 4 — Entrega reproduzível

## O que foi feito

O [README](../../README.md) passou a reunir instalação via Compose, configuração do banco e das duas credenciais, roteiro no Swagger, execução dos testes, limites do sandbox e declaração de uso de IA. A [documentação do POST](../../src/payments/controllers/payments.controller.ts) passou a listar o `415` que o parser já devolvia; uma [asserção sobre o OpenAPI](../../test/payments.http.spec.ts) protege esse contrato. O comportamento dos pagamentos e o schema não mudaram.

## Por que fizemos

Um avaliador precisa conseguir executar as instruções a partir de um clone, sem depender do banco, dos containers ou das credenciais usados durante o desenvolvimento. Separar o ensaio de instalação do teste com o provedor também deixa claro o que a suíte automatizada comprova e o que só uma chamada ao staging demonstra.

## Por que desse jeito

- **Exportação limpa e volume novo.** A exportação do commit de base recebeu apenas os quatro arquivos revisados da entrega. A conferência de arquivos e bytes foi feita antes do ensaio; não foram copiados `.env` real, dependências instaladas, artefatos de build nem cliente Prisma gerado. Assim, o build e a migração não poderiam passar por depender de artefatos da máquina original.
- **Ensaio automatizado sem credencial do gateway.** O ambiente isolado preservou a mesma aplicação e a mesma migração, mas não tinha autorização para criar pagamentos via staging. Isso comprovou tanto a instalação quanto a falha controlada sem credencial, sem depender da disponibilidade do provedor.
- **Aceite separado, pelo Swagger.** A verificação manual usou a integração real de teste, com o token do operador no Swagger e a credencial do provedor restrita à API. Não foi necessário hospedar a aplicação nem simular um pagamento liquidado.

## Como verificamos

| Verificação | Evidência |
| --- | --- |
| Instalação isolada | O Compose iniciou com banco e volume novos, aplicou a migração e serviu health, Swagger e OpenAPI. Foram observados `401` sem autorização, `404` para ID ausente, `503` controlado sem credencial do gateway e `415` para conteúdo com codificação não suportada. |
| Testes automatizados | Claude Code executou `npm ci`, `prisma migrate deploy`, `npm test`, `typecheck`, `lint` e `build` no Node 24.19.0 com PostgreSQL 17 descartável. Os 165 testes passaram, sem pulos. As duas alterações de texto posteriores não modificaram comandos ou exemplos. |
| Aceite no staging | Na versão final, o candidato criou um Pix simulado pelo Swagger (`201`, `Location`, `PENDING`, `simulated: true`), consultou o mesmo UUID (`200`) e repetiu o POST com a mesma chave e corpo (`200`, mesmo UUID). Os testes de banco verificam separadamente que a repetição não dispara outra chamada ao gateway. |

## Limites

O aceite comprova criação simulada, consulta persistida e reaproveitamento do registro pela mesma chave. Não comprova liquidação, operação em produção nem acesso da equipe avaliadora ao GitHub. As credenciais e as capturas autenticadas não fazem parte da entrega.

**Como explicar na entrevista:** “Validei duas coisas separadamente. Primeiro, que alguém consegue subir o projeto do zero e rodar os testes sem depender da minha máquina. Depois, no Swagger, criei o Pix no sandbox, consultei pelo UUID e repeti o POST com a mesma chave para confirmar que recebi o mesmo registro.”

# Pix Payments API

API de uma loja de produtos digitais que cria cobranças **Pix simuladas** no staging do [Juntos Se Faz](https://www.juntosefaz.com.br/gateway) e guarda o histórico no PostgreSQL. O catálogo tem um produto: `digital-guide`, de R$ 39,90. O cliente informa o produto, não o preço. Nenhum dos códigos Pix gerados pode ser pago.

O caso que guia o projeto: **se a resposta de um POST se perder, como tentar de novo sem enviar outra cobrança?** A API reserva uma chave no banco antes de falar com o gateway. No Swagger, você pode repetir o POST e encontrar o mesmo pagamento no histórico.

[Rodar localmente](#rodar-localmente) · [Testar no Swagger](#testar-no-swagger) · [Decisões de projeto](#decisões-de-projeto) · [Testes](#testes)

## Rodar localmente

Requisitos: Docker com Compose v2 e `openssl`. **Não é preciso ter Node instalado** para subir a API.

1. Na raiz do repositório, crie o `.env` se ainda não existir e gere o token de operador:

   ```bash
   test -f .env || cp .env.example .env
   chmod 600 .env
   openssl rand -hex 32
   ```

2. Edite o `.env`:
   - `PAYMENTS_API_TOKEN`: cole o valor gerado acima.
   - `JUNTOS_GATEWAY_TOKEN`: cole seu token de staging do [Juntos Se Faz](https://www.juntosefaz.com.br/gateway) para criar um Pix simulado. **Sem token do provedor?** Deixe vazio e siga o teste de consulta no Swagger abaixo.
   - `API_PORT`: se a porta 3000 estiver ocupada, escolha outra livre, por exemplo `3001`.

3. Suba tudo e confira o health (ajuste a porta se você mudou `API_PORT`):

   ```bash
   docker compose up --build -d
   curl -fsS --retry 10 --retry-delay 1 --retry-all-errors http://127.0.0.1:3000/api/v1/health
   ```

   Resposta esperada: `{"status":"ok"}`. O `curl` pode mostrar um erro de conexão antes dela, enquanto a API inicia.

4. Abra o [Swagger UI](http://127.0.0.1:3000/docs). A especificação OpenAPI está em [`/docs-json`](http://127.0.0.1:3000/docs-json).

As migrações são automáticas: o serviço `migrate` aplica `prisma migrate deploy` depois que o banco fica saudável, e a API só inicia se ele terminar com sucesso.

### Mudou o `.env` depois de subir?

Se mudou só os tokens e o banco já está rodando, recrie a API para ela carregar os novos valores:

```bash
docker compose up -d --no-deps --force-recreate api
```

Se a stack estiver parada ou se você mudou a porta, use o comando de subida normal. Para encerrar, `docker compose down` preserva os dados; `docker compose down -v` **apaga o volume do banco**. Alterar `POSTGRES_*` no `.env` não troca as credenciais de um banco já inicializado.

## Variáveis de ambiente

| Variável | Para que serve |
| --- | --- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Banco local do Compose. Os valores de exemplo bastam; o banco não publica porta no host. |
| `API_PORT` | Porta da API no host, publicada só em `127.0.0.1`. |
| `PAYMENTS_API_TOKEN` | Credencial do operador, exigida no POST e no GET de pagamentos. São 64 caracteres hexadecimais minúsculos. |
| `JUNTOS_GATEWAY_TOKEN` | Credencial que a API usa para chamar o staging do Juntos Se Faz. |

Os dois tokens são independentes e não podem ter o mesmo valor. O `.env` é ignorado pelo Git e fica fora da imagem Docker: **nunca versione esses valores**. Variáveis com o mesmo nome exportadas no seu shell têm precedência sobre o `.env`.

## Testar no Swagger

**Sem conta no gateway:** execute `GET /api/v1/payments` sem autorização para ver `401`. Depois clique em **Authorize**, cole apenas o valor de `PAYMENTS_API_TOKEN`, **sem o prefixo `Bearer`**, e repita. Em um banco novo, o resultado é `200` com `{"items":[],"nextCursor":null}`. Sem o token do gateway, um POST autorizado com produto válido e chave nova devolve `503`; consultas e replays de registros existentes continuam disponíveis.

**Com o staging configurado:** autorize com o token de operador e siga o fluxo abaixo.

1. **Crie um pagamento.** Em `POST /api/v1/payments`, clique em **Try it out**, escolha uma `Idempotency-Key` inédita no seu banco (por exemplo, `avaliacao-001`) e envie:

   ```json
   { "productId": "digital-guide" }
   ```

   Espere `201 Created`, um `id` local e o cabeçalho `Location` apontando para o registro. O corpo traz `amountCents: 3990`, `currency: "BRL"`, `simulated: true` e um código iniciado por `SIMULATED_PIX_NOT_PAYABLE_`. **A cobrança foi criada na simulação, não liquidada.**

2. **Repita o POST** sem alterar a chave nem o corpo. Espere `200 OK` com o mesmo `id`, sem nova chamada ao provedor. Use esse ID em `GET /api/v1/payments/{id}` para consultar o detalhe persistido.
3. **Encontre no histórico.** Em `GET /api/v1/payments`, filtre pelo `status` devolvido no POST, por exemplo `PENDING`. O mesmo `id` deve aparecer uma vez. Para avançar, envie `nextCursor` como `cursor` mantendo o filtro. `nextCursor: null` indica que não há outra página. O limite padrão é 20 itens, com máximo de 50.

O Swagger perde a autorização ao recarregar. Não compartilhe o cURL gerado depois de **Authorize**: ele pode conter o token de operador.

### Respostas de erro

| Status | O que significa |
| --- | --- |
| `400` | JSON malformado, corpo inválido, `Idempotency-Key` ausente ou inválida, ID que não é UUID, ou filtro, limite ou cursor inválido no histórico. |
| `401` | Credencial de operador ausente ou incorreta **na requisição**. |
| `404` | Pagamento ou produto inexistente. |
| `409` | A chave já foi usada para outro produto. |
| `413`, `415` | Corpo acima de 100 kB; charset ou `Content-Encoding` não suportado. O parser recusa antes de verificar a credencial. |
| `502` | O provedor recusou a criação (registro `INTEGRATION_ERROR`) ou a API não conseguiu confirmar o resultado (registro `UNKNOWN`). |
| `503` | A credencial de operador não está configurada corretamente no servidor, o gateway não está configurado para aceitar criações novas ou houve falha no banco. Se você já tentou criar a cobrança, preserve a chave ao consultar o resultado. |
| `504` | O provedor não respondeu a tempo (registro `UNKNOWN`). |

## Decisões de projeto

**Consultar não deveria depender do gateway.** O staging simula a criação, mas não mantém um registro recuperável para esta integração. O PostgreSQL guarda o que a API conseguiu registrar; tanto a consulta por ID quanto o histórico leem só desse banco.

**A chave precisa ser reservada antes do envio.** Uma restrição única e um `INSERT … ON CONFLICT DO NOTHING` escolhem a requisição que pode enviar a cobrança. A chamada HTTP não mantém uma transação de banco aberta. Repetir a chave com o mesmo produto retorna o registro; usar a mesma chave para outro produto devolve `409`. O `201` só sai depois de a API validar a resposta do gateway e confirmar a gravação.

**Timeout não é recusa.** Uma recusa confirmada vira `INTEGRATION_ERROR`; um resultado inconclusivo vira `UNKNOWN` se a gravação for confirmada. Se o processo parar antes, o registro pode ficar em `CREATING`. Em dúvida, repita com a **mesma chave**: gerar outra não prova que a primeira falhou. Não há reenvio automático nem garantia de execução exatamente uma vez no provedor.

**O histórico mostra o estado atual.** A lista vem do mais novo para o mais antigo; o cursor guarda `createdAt` e `id`, que desempata cobranças criadas no mesmo horário. A consulta não busca código Pix, chave de idempotência nem ID do provedor. Não é uma trilha de mudanças de estado: um pagamento pode entrar ou sair do filtro entre páginas.

### Onde isso está no código

Node.js 24, TypeScript, NestJS 12, Prisma 7, PostgreSQL 17, Swagger/OpenAPI, Vitest e Docker Compose.

O [serviço de pagamentos](src/payments/services/payments.service.ts) coordena o fluxo sem importar Prisma nem conhecer o formato do gateway. A composição do módulo liga os contratos às implementações:

| Parte | Responsabilidade |
| --- | --- |
| [`payments.module.ts`](src/payments/payments.module.ts) | Composição: liga cada contrato à sua implementação |
| [`controllers/`](src/payments/controllers/payments.controller.ts) | Rotas HTTP e documentação OpenAPI |
| DTOs de [criação e detalhe](src/payments/dtos/payment.dto.ts) e [histórico](src/payments/dtos/payment-history.dto.ts) | Validação da entrada e formato da resposta |
| [`guards/`](src/payments/guards/payments-auth.guard.ts) | Credencial do operador |
| [`services/`](src/payments/services/payments.service.ts) | Fluxo de criação, idempotência, estados e catálogo |
| Contratos de [persistência](src/payments/ports/payment-repository.port.ts) e [gateway](src/payments/ports/payment-gateway.port.ts) | Operações que o serviço precisa, sem depender dos adapters |
| [`repositories/`](src/payments/repositories/prisma-payment.repository.ts) | Reserva e gravação no PostgreSQL com Prisma |
| [`gateways/`](src/payments/gateways/juntos-se-faz.gateway.ts) | Chamada ao staging e validação da resposta |

As decisões de projeto, com alternativas e evidências, estão em [docs/fases/index.md](docs/fases/index.md).

## Testes

O Vitest verifica, entre outros casos, duas requisições concorrendo pela mesma chave, respostas ambíguas do provedor e páginas com empates de horário. A suíte não chama o staging: usa um gateway controlado. Os casos de persistência usam um PostgreSQL descartável e **são pulados sem `TEST_DATABASE_URL`**.

Para rodar a suíte completa, use Node 24 e Docker. O exemplo é para Bash e pressupõe a porta local `55432` livre:

```bash
npm ci

docker run -d --rm --name pix-test-db -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=pix_test_only -e POSTGRES_DB=pix_test postgres:17-alpine
docker exec pix-test-db pg_isready -h 127.0.0.1 -U postgres -d pix_test
```

Se o PostgreSQL ainda estiver iniciando, repita o `pg_isready`. Depois de obter `accepting connections`:

```bash
export TEST_DATABASE_URL='postgresql://postgres:pix_test_only@127.0.0.1:55432/pix_test'
DATABASE_URL="$TEST_DATABASE_URL" npx --no-install prisma migrate deploy
npm test

npm run typecheck
npm run lint
npm run build

docker stop pix-test-db
```

## Integração contínua

O [workflow de CI](.github/workflows/ci.yml) roda em PRs para `main` e em pushes nessa branch. Instala as dependências, aplica a migração em PostgreSQL 17, roda typecheck, lint e testes, e constrói os alvos Docker `api` e `migrate`. Falha se houver testes pulados: uma CI verde sem os casos de banco não valida a reserva concorrente nem a paginação. O workflow não usa segredos do projeto, não publica imagens e não faz deploy.

## Por que a imagem da API ficou menor

O Dockerfile já era multi-stage, mas `npm ci --omit=dev` ainda deixava Prisma CLI e TypeScript na imagem da API. O `npm explain` mostrou por quê: eles também entram como *peers* opcionais de dependências de produção. O estágio `api` passou a usar `--omit=dev --omit=optional`; `migrate` continua com o Prisma CLI. Além das ferramentas e suas árvores, saiu `pg-cloudflare`, que o `pg` carrega em Cloudflare Workers, não neste runtime.

A opção `--omit=optional` vale para toda a árvore de dependências da API. Se uma mudança de dependências tornar necessário um pacote opcional em tempo de execução, reavalie essa opção e valide a imagem final com o Compose.

Medição local (amd64, Docker 29.10.1 com o builder clássico, mesma base `node:24.19.0-bookworm-slim` e mesmo builder nas duas medições):

| Imagem `api` | Bytes |
| --- | --- |
| Antes (`2203ed6`) | 625.202.514 |
| Depois | 347.387.248 |

Redução de **277.815.266 bytes (44,4%)**. São tamanhos locais de imagem, não de download. Para reproduzir, compare `2203ed6` e `b5bd95f` com a mesma base e builder:

```bash
docker build --no-cache --target api -t pix-api:size .
docker image inspect pix-api:size --format '{{.Size}}'
```

## O que fica fora

- Não há API hospedada, Pix pagável, liquidação, webhooks ou reconciliação automática.
- Um único token de operador dá acesso a todos os registros: não há usuários, papéis nem limite de requisições.
- O histórico filtra só por estado e não tem índice próprio: serve ao volume desta demonstração. O catálogo tem um produto.
- Registros em `CREATING` ou `UNKNOWN` exigem análise manual.
- A porta fica restrita a `127.0.0.1`; a configuração não foi preparada para exposição na internet.

## Uso de IA

Usei **Claude Code** na implementação e nos testes da base NestJS/Prisma, da integração com o staging, da idempotência, da autenticação, do histórico, do Docker e da CI. Usei **Hermes** para especificar as etapas, revisar código e logs e editar a documentação. A revisão comparou os contratos com o código e com os resultados dos testes em PostgreSQL descartável, typecheck, lint e builds.

Eu executei o fluxo no Swagger com o staging da Juntos Se Faz: criei um Pix simulado, recuperei um registro depois de reiniciar só a API, verifiquei a recusa sem token e, na versão com histórico, repeti o POST com a mesma chave e conferi que o ID apareceu uma única vez na lista. Os [registros por fase](docs/fases/index.md) documentam as verificações da entrega principal.

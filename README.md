# Pix Payments API

API HTTP para uma pequena loja de produtos digitais **criar e consultar cobranças Pix simuladas**. A criação passa pelo ambiente de staging do [Juntos Se Faz](https://www.juntosefaz.com.br/gateway); a consulta lê o registro gravado no PostgreSQL da própria API.

> **Escopo:** demonstração local, de um único comerciante, em sandbox. Não é um serviço de pagamentos hospedado nem pronto para produção, e nenhum Pix gerado aqui pode ser pago. Não há API hospedada.

## Início rápido

Requisitos: Docker com Compose v2 e `openssl`. **Não é preciso ter Node instalado** para subir a API.

1. Na raiz do repositório, crie o seu `.env` e gere o token de operador:

   ```bash
   cp .env.example .env
   openssl rand -hex 32
   ```

2. Edite o `.env`:
   - `PAYMENTS_API_TOKEN`: cole o valor gerado acima.
   - `JUNTOS_GATEWAY_TOKEN`: cole o seu token de staging do Juntos Se Faz. Para obtê-lo, crie uma conta no [gateway](https://www.juntosefaz.com.br/gateway) e ative o acesso. Sem ele, deixe vazio: health e Swagger funcionam, mas criar um pagamento novo responde `503`.
   - `API_PORT`: se a porta 3000 estiver ocupada, escolha outra livre, por exemplo `3001`.

3. Suba tudo e confira o health (ajuste a porta se você mudou `API_PORT`):

   ```bash
   docker compose up --build -d
   curl -fsS --retry 10 --retry-delay 1 --retry-all-errors http://127.0.0.1:3000/api/v1/health
   ```

   Resposta esperada: `{"status":"ok"}`. O `curl` pode mostrar um erro de conexão antes dela, enquanto a API inicia.

4. Abra o Swagger UI em **<http://127.0.0.1:3000/docs>**.

As migrações são automáticas: o serviço `migrate` aplica `prisma migrate deploy` depois que o banco fica saudável, e a API só inicia se ele terminar com sucesso.

### Mudou o `.env` depois de subir?

Recrie só a API. O banco continua rodando, e os dados ficam no volume:

```bash
docker compose up -d --no-deps --force-recreate api
```

Para encerrar, use `docker compose down`, que preserva os dados. `docker compose down -v` **apaga o volume do banco**. Defina as variáveis `POSTGRES_*` antes da primeira subida: depois que o volume existe, mudá-las no `.env` não altera o banco.

## Variáveis de ambiente

| Variável | Para que serve |
| --- | --- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Banco local do Compose. Os valores de exemplo bastam; o banco não publica porta no host. |
| `API_PORT` | Porta da API no host, publicada só em `127.0.0.1`. |
| `PAYMENTS_API_TOKEN` | Credencial do operador, exigida no POST e no GET de pagamentos. São 64 caracteres hexadecimais minúsculos. |
| `JUNTOS_GATEWAY_TOKEN` | Credencial que a API usa para chamar o staging do Juntos Se Faz. |

Os dois tokens são independentes e não podem ter o mesmo valor. O `.env` é ignorado pelo Git e fica fora da imagem Docker: **nunca versione esses valores**. Variáveis com o mesmo nome exportadas no seu shell têm precedência sobre o `.env`.

## Roteiro no Swagger

O passo 2 precisa dos dois tokens configurados e faz uma chamada ao staging.

1. **Autorize.** Clique em **Authorize** e cole apenas o valor de `PAYMENTS_API_TOKEN`, **sem o prefixo `Bearer`**. A autorização some ao recarregar a página.

2. **Crie um pagamento.** Em `POST /api/v1/payments`, clique em **Try it out**, troque o `Idempotency-Key` de exemplo por um valor inédito (por exemplo, `avaliacao-001`) e envie:

   ```json
   { "productId": "digital-guide" }
   ```

   Espere `201`, o cabeçalho `Location` com a URL local do registro e um corpo com `amountCents: 3990`, `currency: "BRL"`, `simulated: true` e um `pixCode` iniciado por `SIMULATED_PIX_NOT_PAYABLE_`. São 3990 centavos, ou seja, R$ 39,90; o preço vem do catálogo do servidor. **`201` significa que a cobrança simulada foi criada, não que foi paga.**

3. **Consulte.** Copie o `id` da resposta para `GET /api/v1/payments/{id}`. Espere `200` com o mesmo registro, lido do PostgreSQL.

4. **Repita o POST** com a mesma chave e o mesmo corpo. Espere `200` com o registro existente: nada é enviado de novo ao provedor.

5. **Encontre no histórico.** Em `GET /api/v1/payments`, escolha `status: PENDING` e envie. O `id` do passo 2 aparece uma única vez, apesar da repetição. A lista vem do PostgreSQL, do mais novo para o mais antigo. Para ver a próxima página, copie `nextCursor` para `cursor` e mantenha o mesmo `status`.

   O histórico mostra o **estado atual** de cada registro, não as mudanças de estado nem a liquidação, e pode variar entre consultas. `UNKNOWN` é um estado a investigar, não prova de recusa.

> **Cuidado ao compartilhar:** depois do Authorize, o cURL gerado pelo Swagger e os cabeçalhos da requisição contêm o token do operador. Não os inclua em capturas de tela, issues ou mensagens.

### Respostas de erro

| Status | O que significa |
| --- | --- |
| `400` | JSON malformado, corpo inválido, `Idempotency-Key` ausente ou inválida, ID que não é UUID, ou filtro, limite ou cursor inválido no histórico. |
| `401` | Credencial de operador ausente ou incorreta **na requisição**. |
| `404` | Pagamento ou produto inexistente. |
| `409` | A chave já foi usada para outro produto. |
| `413`, `415` | Corpo acima de 100 kB; charset ou `Content-Encoding` não suportado. O parser recusa antes de verificar a credencial. |
| `502` | O provedor recusou a criação (registro `INTEGRATION_ERROR`) ou o resultado não pôde ser comprovado (registro `UNKNOWN`). |
| `503` | **Configuração ausente na API**: token de operador (`Payment operations are temporarily unavailable`, bloqueia todo o acesso a pagamentos) ou token do gateway (`Payment creation is temporarily unavailable`, bloqueia só criações novas). Também ocorre se o banco não confirmar a operação. |
| `504` | O provedor não respondeu a tempo (registro `UNKNOWN`). |

## Como o pagamento funciona

1. O guard valida a credencial do operador antes de qualquer acesso ao banco ou ao provedor.
2. A API reserva a `Idempotency-Key` no PostgreSQL com o estado `CREATING`. Só a requisição que obteve a reserva chama o provedor, uma única vez.
3. A resposta do staging é validada e gravada. O provedor simula a criação, mas não guarda a transação; por isso, **o PostgreSQL é a fonte das consultas**.

Dois estados pedem atenção:

- `CREATING`: a chave foi reservada, mas o resultado ainda não foi gravado. Pode permanecer assim se a API for interrompida.
- `UNKNOWN`: não foi possível comprovar o que aconteceu no provedor.

Depois de um `502`, um `504` ou uma resposta perdida, repita com a **mesma** chave para ler o que foi registrado. Trocar a chave cria outra cobrança, sem provar que a primeira falhou. Não há reenvio nem reconciliação automática.

## Stack e arquitetura

Node.js 24, TypeScript, NestJS 12, Prisma 7, PostgreSQL 17, Swagger/OpenAPI, Vitest e Docker Compose.

O módulo de pagamentos fica em `src/payments`:

| Parte | Responsabilidade |
| --- | --- |
| [`payments.module.ts`](src/payments/payments.module.ts) | Composição: liga cada contrato à sua implementação |
| [`controllers/`](src/payments/controllers/payments.controller.ts) | Rotas HTTP e documentação OpenAPI |
| [`dtos/`](src/payments/dtos/payment.dto.ts) | Validação da entrada e formato da resposta |
| [`guards/`](src/payments/guards/payments-auth.guard.ts) | Credencial do operador |
| [`services/`](src/payments/services/payments.service.ts) | Fluxo de criação, idempotência, estados e catálogo |
| [`ports/`](src/payments/ports/payment-repository.port.ts) | Contratos de persistência e do gateway, usados pelo serviço |
| [`repositories/`](src/payments/repositories/prisma-payment.repository.ts) | Reserva e gravação no PostgreSQL com Prisma |
| [`gateways/`](src/payments/gateways/juntos-se-faz.gateway.ts) | Chamada ao staging e validação da resposta |

As decisões de projeto, com alternativas e evidências, estão em [docs/fases/index.md](docs/fases/index.md).

## Testes

Requisitos: Node 24 e Docker. Os testes de banco usam um PostgreSQL descartável, separado do banco da aplicação; sem `TEST_DATABASE_URL`, eles são pulados. O gateway é substituído por um dublê controlado: a suíte não chama o staging.

```bash
npm ci

docker run -d --rm --name pix-test-db -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=pix_test_only -e POSTGRES_DB=pix_test postgres:17-alpine
until docker exec pix-test-db pg_isready -h 127.0.0.1 -U postgres -d pix_test; do sleep 1; done

export TEST_DATABASE_URL=postgresql://postgres:pix_test_only@127.0.0.1:55432/pix_test
DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
npm test

npm run typecheck
npm run lint
npm run build

docker stop pix-test-db
```

## Integração contínua

O workflow [`.github/workflows/ci.yml`](.github/workflows/ci.yml) roda no GitHub Actions em pull requests para `main` e em pushes para `main`, com permissões somente de leitura, sem segredos e sem deploy. Ele sobe um PostgreSQL 17 descartável com credenciais fictícias e executa: `npm ci`, `prisma migrate deploy`, `npm run typecheck`, `npm run lint`, `npm test` e o build Docker dos alvos `api` e `migrate`. A etapa de testes falha se qualquer teste for pulado, para que os testes com PostgreSQL real não deixem de rodar em silêncio.

Para rodar localmente, siga a seção [Testes](#testes) e depois `docker build --target api .` e `docker build --target migrate .`. A API continua sendo executada localmente com `docker compose up --build -d`; não há hospedagem nem CD.

## Tamanho da imagem da API

O estágio `api` instala só as dependências de produção com `npm ci --omit=dev --omit=optional`. Só `--omit=dev` mantém o Prisma CLI e o TypeScript: `@prisma/client` e `@nestjs/swagger` os declaram como *peers* opcionais, e o npm os marca como `devOptional` no lockfile. `--omit=optional` os remove, e nesta versão o único pacote de produção que sai junto é o `pg-cloudflare`, usado pelo `pg` só em Cloudflare Workers. O estágio `migrate` não muda e segue com o Prisma CLI.

A opção `--omit=optional` vale para toda a árvore de dependências da API. Se uma mudança de dependências tornar necessário um pacote opcional em tempo de execução, reavalie essa opção e valide a imagem final com o Compose.

Medição local (amd64, Docker 29.10.1 com o builder clássico, mesma base `node:24.19.0-bookworm-slim` e mesmo builder nas duas medições):

| Imagem `api` | Bytes |
| --- | --- |
| Antes (`2203ed6`) | 625.202.514 |
| Depois | 347.387.248 |

Redução de 277.815.266 bytes (44,4%). Para reproduzir, em cada versão do `Dockerfile`:

```bash
docker build --no-cache --target api -t pix-api:size .
docker image inspect pix-api:size --format '{{.Size}}'
```

## Limitações

- Cria cobranças simuladas; não confirma pagamento nem liquidação, e não recebe webhooks.
- Um único token de operador dá acesso a todos os registros: não há usuários, papéis nem limite de requisições.
- O histórico filtra só por estado e não tem índice próprio: serve ao volume desta demonstração. O catálogo tem um produto.
- Registros em `CREATING` ou `UNKNOWN` exigem análise manual.
- A porta fica restrita a `127.0.0.1`; a configuração não foi preparada para exposição na internet.

## Uso de inteligência artificial

| Quem | Papel |
| --- | --- |
| **Hermes** | Apoio ao planejamento, à divisão das tarefas, à revisão de código e de evidências e à documentação |
| **Claude Code** | Apoio à implementação, aos testes e às correções |
| **Candidato** | Direção das decisões e execução das verificações reais no sandbox e no Swagger |

A assistência abrangeu a base da API e do Compose, a criação e a consulta de pagamentos com idempotência, a integração com o gateway, a autenticação do operador, o tratamento de erros, os testes e esta documentação.

A validação combinou:

- **Testes automatizados**, executados pelo Claude Code com PostgreSQL descartável e gateway controlado, além de typecheck, lint e build.
- **Revisão** do código e dos registros de execução, separada da implementação e com apoio do Hermes.
- **Verificação manual pelo candidato**: criação de um Pix simulado no staging pelo Swagger, consulta do mesmo registro após reiniciar a API e, depois, recusa sem credencial e acesso com ela.

Os detalhes de cada verificação estão nos [registros por fase](docs/fases/index.md).

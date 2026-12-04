FROM node:24.19.0-bookworm-slim AS base
WORKDIR /app
# Prisma's schema engine needs OpenSSL to run migrations.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma.config.ts tsconfig.json tsconfig.build.json ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build

FROM build AS migrate
USER node
CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

FROM base AS api
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# Prisma CLI and TypeScript are devDependencies, but @prisma/client and @nestjs/swagger list
# them as optional peers, so npm records them (and their trees) as "devOptional" and
# --omit=dev alone keeps them. --omit=optional drops them; the only production package
# it also skips is pg-cloudflare, which pg loads only on Cloudflare Workers.
RUN npm ci --omit=dev --omit=optional && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]

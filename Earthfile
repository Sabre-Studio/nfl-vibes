VERSION 0.8

deps:
    FROM --platform=linux/amd64 oven/bun:1
    WORKDIR /repo
    COPY package.json bun.lock tsconfig.json .oxfmtrc.json ./
    COPY pkgs/db/package.json ./pkgs/db/package.json
    COPY apps/nfl-app/package.json ./apps/nfl-app/package.json
    RUN bun install --frozen-lockfile

workspace:
    FROM +deps
    COPY pkgs/db ./pkgs/db
    COPY apps/nfl-app ./apps/nfl-app
    # Materialize an empty schema-valid nfl.db so Reylo can validate .sql queries at build/check time
    RUN DATABASE_URL=file:../../apps/nfl-app/nfl.db bun --cwd pkgs/db run db:push

check:
    FROM +workspace
    RUN bun --cwd apps/nfl-app run fmt:check
    RUN bun --cwd apps/nfl-app run lint
    RUN bun --cwd pkgs/db run test
    RUN bun --cwd apps/nfl-app run test
    # Run vite build first (or reylo codegen) so .reylo/queries types exist for tsc
    RUN bun --cwd apps/nfl-app run build
    RUN bun --cwd pkgs/db run typecheck
    RUN bun --cwd apps/nfl-app run typecheck

build:
    FROM +workspace
    ENV NODE_ENV=production
    RUN bun --cwd apps/nfl-app run build
    SAVE ARTIFACT apps/nfl-app/.output AS LOCAL .build-output

docker:
    FROM --platform=linux/amd64 node:22-slim
    WORKDIR /app
    COPY +build/.output ./.output
    ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001
    EXPOSE 3001
    CMD ["node", ".output/server/index.mjs"]
    ARG tag=latest
    SAVE IMAGE --push registry.fly.io/sabre-nfl-picks:${tag}

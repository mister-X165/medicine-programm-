# ============================================================================
# СППВР (sppvr-cdss) — production-образ (Next.js standalone + Prisma + SQLite)
# ----------------------------------------------------------------------------
# Сборка:  docker build -t sppvr-cdss:0.2.1 .
# Запуск:  docker run -d --name sppvr -p 3000:3000 \
#            -v sppvr-db:/app/db -e ALLOW_IFRAME_EMBED=false sppvr-cdss:0.2.1
#
# Замечания:
#  • Секреты (JWT_SECRET, ENCRYPTION_KEY) генерируются при старте контейнера
#    скриптом scripts/ensure-env.mjs, если не переданы через -e/env_file.
#    Для перезапуска без потери сессий передавайте их явно.
#  • Каталог /app/db — точка монтирования тома: там лежит SQLite-база
#    (sppvr-cdss.db). Без тома данные исчезнут при пересоздании контейнера.
#  • Образ работает офлайн: ИИ — внешний локальный llama-server/LM Studio,
#    адрес задаётся LLAMA_SERVER_URL.
# ============================================================================

# --- 1. Зависимости (кэшируемый слой) ---------------------------------------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
COPY prisma ./prisma
# postinstall = prisma generate, поэтому схема копируется ДО установки
RUN npm ci --no-audit --no-fund

# --- 2. Сборка ---------------------------------------------------------------
FROM node:22-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# .env с секретами (нужны уже на этапе сборки: env.ts валидирует их fail-fast)
RUN node scripts/ensure-env.mjs \
    && mkdir -p db \
    && npx prisma db push --accept-data-loss \
    && npm run build

# --- 3. Рантайм --------------------------------------------------------------
FROM node:22-bookworm-slim AS runner
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates wget \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r sppvr && useradd -r -g sppvr -m sppvr
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1

# standalone-сборка уже содержит .next/static, public, prisma и db (см. scripts/postbuild.mjs)
COPY --from=builder --chown=sppvr:sppvr /app/.next/standalone ./
COPY --from=builder --chown=sppvr:sppvr /app/scripts ./scripts
COPY --from=builder --chown=sppvr:sppvr /app/.env.example ./.env.example

USER sppvr
EXPOSE 3000
VOLUME ["/app/db"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1

# ensure-env дописывает секреты в /app/.env при первом старте (если не переданы)
CMD ["node", "scripts/start.mjs"]

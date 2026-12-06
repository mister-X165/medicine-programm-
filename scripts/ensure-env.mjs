// СППВР — fail-safe .env bootstrap (запускается ПЕРЕД dev/build/start)
// ============================================================================
// Проблема, которую закрывает скрипт: свежий клон + `cp .env.example .env`
// не содержит JWT_SECRET / ENCRYPTION_KEY (они закомментированы), поэтому
// `next build` и `next dev` падают с FATAL из src/lib/env.ts, а собранный
// standalone-сервер не стартует вовсе. Раньше скрипт существовал, но не был
// подключён к npm-скриптам — теперь он вызывается автоматически:
//
//   predev   → node scripts/ensure-env.mjs
//   prebuild → node scripts/ensure-env.mjs
//   prestart → node scripts/ensure-env.mjs (standalone-деплой)
//
// Что делает:
//   • создаёт .env из шаблона, если файла нет;
//   • сохраняет существующие валидные секреты без изменений;
//   • генерирует свежие 256-битные секреты для отсутствующих/слабых
//     (JWT_SECRET, ENCRYPTION_KEY) — валидация в src/lib/env.ts остаётся
//     строгой (>= 64 символов, чёрный список скомпрометированных значений);
//   • восстанавливает отсутствующие настройки подключений (ИИ-провайдер,
//     сеть, RAG) значениями по умолчанию — ПРАВКИ ПОЛЬЗОВАТЕЛЯ НЕ ТРОГАЮТСЯ;
//   • идемпотентен: повторный запуск ничего не меняет;
//   • пишет отчёт в stdout.
//
// Совместимость: чистый Node ESM (>= 18), без зависимостей и без ts-рантайма —
// работает и с Bun, и с Node, и в standalone-сборке.
// ============================================================================

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = resolve(ROOT, ".env");
const EXAMPLE_PATH = resolve(ROOT, ".env.example");

const REQUIRED = [
  { key: "JWT_SECRET", hint: "auth session tokens" },
  { key: "ENCRYPTION_KEY", hint: "server-side storage/backup encryption" },
];

/**
 * Настройки внешних подключений, которые должны существовать в .env.
 * Если ключ ОТСУТСТВУЕТ — дописывается со значением по умолчанию.
 * Существующие значения (включая пустые, например LLAMA_SERVER_MODEL=)
 * НЕ перезаписываются.
 */
const ENSURE_DEFAULTS = [
  ["DATABASE_URL", "file:../db/sppvr-cdss.db?connection_limit=1", "Изолированный файл БД СППВР"],
  ["AI_PROVIDER", "llama-server", "Провайдер ИИ: llama-server (llama.cpp) | lm-studio"],
  ["LLAMA_SERVER_URL", "http://127.0.0.1:8080/v1", "URL llama-server (дефолт llama.cpp: порт 8080)"],
  ["LLAMA_SERVER_MODEL", "", "Модель llama-server (пусто = первая с сервера)"],
  ["LLAMA_SERVER_API_KEY", "", "API-ключ llama-server (нужен при --api-key)"],
  ["LM_STUDIO_ENABLED", "true", "LM Studio включён (альтернативный провайдер)"],
  ["LM_STUDIO_URL", "http://127.0.0.1:1234/v1", "URL LM Studio (дефолт: порт 1234)"],
  ["LM_STUDIO_TIMEOUT_MS", "600000", "Тайм-аут LLM-запроса (CPU-модель на 8K токенов: 5-8 мин)"],
  ["LM_STUDIO_IDLE_TIMEOUT_MS", "180000", "Idle-тайм-аут streaming-ответа"],
  ["LM_STUDIO_MAX_RETRIES", "2", "Повторы при пустом/оборванном ответе"],
  ["LM_STUDIO_RETRY_BASE_DELAY_MS", "1000", "Базовая задержка между повторами"],
  ["LM_STUDIO_TEMPERATURE", "0.2", "Температура генерации по умолчанию"],
  ["LM_STUDIO_MAX_TOKENS", "8192", "Лимит выходных токенов по умолчанию"],
  ["LM_STUDIO_HEALTH_TIMEOUT_MS", "3000", "Тайм-аут health-проверки"],
  ["LM_STUDIO_HEALTH_CACHE_MS", "15000", "Кеш health-проверки"],
  ["LM_STUDIO_EXTRA_ALLOWED_HOSTS", "", "Доп. хосты ИИ-сервера помимо localhost (SSRF-защита)"],
  ["AI_TOP_P", "0.9", "top_p против случайного мусора (0 — не отправлять)"],
  ["AI_REPEAT_PENALTY", "1.1", "repeat_penalty llama.cpp против циклов (0 — не отправлять)"],
  ["AI_FREQUENCY_PENALTY", "0", "frequency_penalty (0 — не отправлять)"],
  ["AI_MAX_CONCURRENT", "2", "Максимум одновременных LLM-запросов (FIFO-очередь)"],
  ["NETWORK_PROBE_INTERVAL_MS", "60000", "Интервал фонового зонда сети"],
  ["NETWORK_PROBE_TIMEOUT_MS", "8000", "Тайм-аут одного зонда сети"],
  ["NETWORK_OFFLINE_AFTER_FAILURES", "2", "Офлайн после N подряд неудачных циклов"],
  ["NETWORK_CIRCUIT_FAILURE_THRESHOLD", "4", "Порог сбоев хоста для circuit breaker"],
  ["NETWORK_CIRCUIT_COOLDOWN_MS", "30000", "Охлаждение разомкнутой цепи хоста"],
  ["AI_DEEP_ANALYSIS", "true", "Глубокий анализ: черновик -> самопроверка ИИ"],
  ["AI_SELF_VERIFY_PASSES", "1", "Число проходов самопроверки"],
  ["AI_TEMPERATURE_ANALYSIS", "0.2", "Температура заключения анализа"],
  ["AI_MAX_TOKENS_ANALYSIS", "8192", "Лимит токенов заключения анализа"],
  ["INTL_RAG_ENABLED", "true", "PubMed/ВОЗ/NICE/Cochrane/CDC/ESC в дополнение к КР Минздрава"],
  ["INTL_RAG_MAX_RESULTS", "6", "Максимум результатов международных источников"],
  ["INTL_RAG_TIMEOUT_MS", "12000", "Тайм-аут загрузки внешней страницы"],
];

function parseEnv(raw) {
  const out = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

function generateSecret() {
  // 64 hex-символа = 256 бит энтропии; удовлетворяет MIN_SECRET_LENGTH (64) в env.ts.
  return randomBytes(32).toString("hex");
}

export function ensureEnv({ quiet = false } = {}) {
  const log = (...args) => {
    if (!quiet) console.log(...args);
  };

  if (!existsSync(ENV_PATH)) {
    if (existsSync(EXAMPLE_PATH)) {
      writeFileSync(ENV_PATH, readFileSync(EXAMPLE_PATH, "utf8"));
      log("[ensure-env] .env created from .env.example");
    } else {
      // Портативный относительный путь (резолвится от prisma/schema.prisma → <root>/db)
      writeFileSync(ENV_PATH, "DATABASE_URL=file:../db/sppvr-cdss.db?connection_limit=1\n");
      log("[ensure-env] .env created with DATABASE_URL only");
    }
  }

  let raw = readFileSync(ENV_PATH, "utf8");
  let parsed = parseEnv(raw);

  // --- 1. Секреты -----------------------------------------------------------
  const missing = REQUIRED.filter((r) => !parsed[r.key] || parsed[r.key].length < 64);
  const weak = missing.filter((r) => parsed[r.key] && parsed[r.key].length < 64);

  if (missing.length > 0) {
    for (const { key, hint } of missing) {
      const value = generateSecret();
      if (weak.some((w) => w.key === key)) {
        // Заменяем слабую строку на месте, а не дописываем дубликат ключа.
        const re = new RegExp(`^\\s*${key}\\s*=.*$`, "m");
        raw = raw.replace(re, `${key}=${value}`);
        writeFileSync(ENV_PATH, raw);
        log(`[ensure-env] rotated weak ${key} (${hint}) → fresh 256-bit secret`);
      } else {
        const prefix = raw.endsWith("\n") || raw.length === 0 ? "" : "\n";
        raw += `${prefix}${key}=${value}\n`;
        writeFileSync(ENV_PATH, raw);
        log(`[ensure-env] generated ${key} (${hint}) → fresh 256-bit secret`);
      }
    }
    parsed = parseEnv(raw);
  } else {
    log("[ensure-env] required secrets present — nothing to do");
  }

  // --- 2. Настройки подключений (только отсутствующие ключи) ----------------
  const missingSettings = ENSURE_DEFAULTS.filter(([key]) => !(key in parsed));
  if (missingSettings.length > 0) {
    const prefix = raw.endsWith("\n") ? "" : "\n";
    const block =
      `${prefix}\n# === Автовосстановление ensure-env: отсутствовавшие настройки подключений ===\n` +
      missingSettings.map(([key, value, comment]) => `# ${comment}\n${key}=${value}`).join("\n") +
      "\n";
    appendFileSync(ENV_PATH, block);
    for (const [key] of missingSettings) {
      log(`[ensure-env] restored missing setting ${key} → default`);
    }
    log("[ensure-env] connection settings restored (user values preserved)");
  }

  log("[ensure-env] .env is valid");
  return { ENV_PATH };
}

// Запуск как CLI (npm predev/prebuild/prestart).
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  ensureEnv();
}

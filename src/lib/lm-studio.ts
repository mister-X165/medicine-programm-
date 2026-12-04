// СППВР v5.2 — клиент ЛОКАЛЬНОГО ИИ-сервера (OpenAI-compatible инференс).
// ТЗ п. 4.1: прямой HTTP-вызов /v1/chat/completions.
//
// v5.2 — ИСПРАВЛЕНИЕ «ЗАЛИПАНИЯ МОДЕЛИ» (модель молотит случайные токены,
// а сервер перестаёт отвечать на новые запросы). Найденные причины и решения:
//
//   ПРИЧИНА 1. Брошенный запрос НЕ отменялся: readChatStream() при
//   idle-тайм-ауте / ошибке в потоке просто выходил, а AbortController.abort()
//   не вызывался. llama-server/LM Studio продолжали ГЕНЕРИРОВАТЬ до
//   max_tokens (до 8K токенов = 5-10 мин на CPU), слот модели был занят,
//   все следующие запросы вставали в очередь → «залипание».
//   РЕШЕНИЕ: при любом раннем выходе из потока — abort() + reader.cancel().
//   Сервер видит разрыв соединения и мгновенно останавливает генерацию,
//   освобождая слот.
//
//   ПРИЧИНА 2. Idle-тайм-аут не срабатывал при «тишине»: проверка времени
//   стояла ПЕРЕД await reader.read(), но если read() зависал (сервер принял
//   запрос и молчит), до проверки дело не доходило — висели все 10 минут
//   общего тайм-аута. РЕШЕНИЕ: гонка read() против таймера (Promise.race).
//
//   ПРИЧИНА 3. Ничто не останавливало вырожденную генерацию (модель
//   зациклилась или сыплет случайными токенами): не задавались top_p и
//   repeat_penalty, finish_reason игнорировался. РЕШЕНИЕ: сэмплинг-параметры
//   (AI_TOP_P, AI_REPEAT_PENALTY, AI_FREQUENCY_PENALTY), детектор повторов,
//   жёсткий лимит длины ответа в символах (max_tokens * 4).
//
//   ПРИЧИНА 4. Оборванный/мусорный поток принимался за валидный ответ
//   (накопленный текст возвращался, проверка длины его пропускала).
//   РЕШЕНИЕ: ответ валиден ТОЛЬКО если поток дошёл до [DONE]/finish_reason;
//   иначе — null (наверху сработает retry/ручной режим).
//
//   ПРИЧИНА 5. Параллельные LLM-вызовы из разных API-маршрутов штурмовали
//   сервер и усугубляли очередь. РЕШЕНИЕ: in-process семафор AI_MAX_CONCURRENT.
//
// v5.1: ПОДДЕРЖКА llama-server (llama.cpp) — выбор провайдера через AI_PROVIDER:
//
//   AI_PROVIDER=llama-server  → llama.cpp llama-server (рекомендуется):
//       запуск на рабочей станции:  .\llama-server.exe -m model.gguf --port 8080
//       (или --host 127.0.0.1 --port 8080 -c 16384 --alias <имя>)
//       дефолтный URL: http://127.0.0.1:8080/v1
//       Особенности учтены:
//         • Health: GET /v1/models, при сбое — фолбэк на нативный GET /health
//         • cache_prompt: true — переиспользование KV-кеша (быстрее повторные
//           вызовы с длинным системным промптом)
//         • HTTP 404 «model not found» (если запущен с --alias) — автоматический
//           резолв реального id модели из /models и повтор запроса
//
//   AI_PROVIDER=lm-studio  → LM Studio (прежний режим):
//       дефолтный URL: http://127.0.0.1:1234/v1
//
// ОБЩИЕ параметры (тайм-ауты, ретраи, генерация) читаются из AI_* переменных
// с фолбэком на прежние LM_STUDIO_* (обратная совместимость .env v5.0).
//
// STREAMING (stream: true) — КРИТИЧНО для небольших моделей на CPU, которые
// генерируют длинные ответы (до 8K токенов) по 5-10 минут. Без streaming
// HTTP-соединение разрывается по тайм-ауту промежуточных прокси.
//
// ВАЖНО (контекст llama-server): max_tokens + размер промпта должны быть
// МЕНЬШЕ -c сервера, иначе промпт обрезается, чат-шаблон ломается и модель
// выдаёт случайные токены. Рекомендация: llama-server -c 16384 при
// AI_MAX_TOKENS=8192 и промптах до ~6K токенов.

import { logger } from "@/lib/logger";

export type AIProviderName = "llama-server" | "lm-studio";

export interface LMStudioConfig {
  provider: AIProviderName;
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  idleTimeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  healthTimeoutMs: number;
  healthCacheMs: number;
  /** top_p сэмплинг (0 = не отправлять). Снижает зацикливание. */
  topP: number;
  /** repeat_penalty (только llama-server, 0 = не отправлять). */
  repeatPenalty: number;
  /** frequency_penalty OpenAI-стандарт (0 = не отправлять). */
  frequencyPenalty: number;
  /** Максимум одновременных LLM-вызовов из приложения. */
  maxConcurrent: number;
}

function num(value: string | undefined, fallback: number): number {
  const n = parseInt((value ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function numFloat(value: string | undefined, fallback: number): number {
  const n = parseFloat((value ?? "").trim());
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Человекочитаемая метка провайдера (для логов, UI, ошибок). */
export function providerLabel(provider: AIProviderName): string {
  return provider === "llama-server" ? "llama-server" : "LM Studio";
}

/**
 * Активный провайдер из .env (AI_PROVIDER).
 * Значения: "llama-server" (llama.cpp), "lm-studio" (LM Studio).
 * Если AI_PROVIDER не задан: при наличии LLAMA_SERVER_URL — llama-server,
 * иначе LM Studio (обратная совместимость с .env v5.0).
 */
export function getAIProvider(): AIProviderName {
  const raw = (process.env.AI_PROVIDER ?? "").trim().toLowerCase();
  if (["llama-server", "llama", "llama.cpp", "llamacpp", "llama_cpp"].includes(raw)) {
    return "llama-server";
  }
  if (["lm-studio", "lmstudio", "lm_studio"].includes(raw)) {
    return "lm-studio";
  }
  if (raw.length === 0 && (process.env.LLAMA_SERVER_URL ?? "").trim().length > 0) {
    return "llama-server";
  }
  return "lm-studio";
}

/**
 * Общая переменная: сначала AI_<name>, при пустом значении — LM_STUDIO_<name>.
 * Так настройки v5.0 продолжают работать, а новые деплои могут использовать AI_*.
 */
function sharedEnv(name: string): string | undefined {
  const generic = (process.env[`AI_${name}`] ?? "").trim();
  if (generic.length > 0) return generic;
  return process.env[`LM_STUDIO_${name}`];
}

const PROVIDER_DEFAULT_URL: Record<AIProviderName, string> = {
  "llama-server": "http://127.0.0.1:8080/v1",
  "lm-studio": "http://127.0.0.1:1234/v1",
};

/**
 * Чтение конфигурации ИИ-провайдера из переменных окружения (.env).
 * Дефолты: llama-server → 127.0.0.1:8080, LM Studio → 127.0.0.1:1234.
 */
export function getLMStudioConfig(): LMStudioConfig {
  const provider = getAIProvider();
  const DEFAULT_URL = PROVIDER_DEFAULT_URL[provider];

  const enabled = (sharedEnv("ENABLED") ?? "true").toLowerCase() !== "false";

  // URL: провайдероспецифичная переменная (LLAMA_SERVER_URL / LM_STUDIO_URL),
  // иначе общий AI_URL / LM_STUDIO_URL, иначе дефолт порта провайдера.
  const providerUrl = (
    provider === "llama-server"
      ? process.env.LLAMA_SERVER_URL
      : process.env.LM_STUDIO_URL
  )?.trim();
  const rawUrl = (providerUrl || sharedEnv("URL") || DEFAULT_URL).trim();
  let baseUrl = rawUrl.replace(/\/+$/, "");

  // SSRF defense: URL должен указывать на локальный адрес ЛИБО на
  // хост, явно разрешённый оператором в AI_EXTRA_ALLOWED_HOSTS.
  // Неверный env (или инъекция в CI/CD), указывающий на внутренний хост
  // (например cloud metadata 169.254.169.254), превратил бы каждый LLM-вызов
  // в SSRF-пробу — такие хосты отклоняются жёстко.
  try {
    const u = new URL(baseUrl);
    const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
    const extra = (sharedEnv("EXTRA_ALLOWED_HOSTS") ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    for (const h of extra) ALLOWED_HOSTS.add(h);
    if (!ALLOWED_HOSTS.has(u.hostname)) {
      logger.error(
        "lm-studio",
        `ИИ-сервер: hostname "${u.hostname}" не разрешён (localhost или AI_EXTRA_ALLOWED_HOSTS) — использую дефолт ${DEFAULT_URL} (SSRF-защита).`,
      );
      baseUrl = DEFAULT_URL;
    }
  } catch {
    logger.error("lm-studio", `Некорректный URL ИИ-сервера "${rawUrl}" — использую дефолт ${DEFAULT_URL}.`);
    baseUrl = DEFAULT_URL;
  }

  // Модель/ключ: провайдероспецифичная переменная с фолбэком на общую.
  const providerModel = (
    provider === "llama-server"
      ? process.env.LLAMA_SERVER_MODEL
      : process.env.LM_STUDIO_MODEL
  )?.trim();
  const model = (providerModel || sharedEnv("MODEL") || "").trim();

  const providerKey = (
    provider === "llama-server"
      ? process.env.LLAMA_SERVER_API_KEY
      : process.env.LM_STUDIO_API_KEY
  )?.trim();
  const apiKey = (providerKey || sharedEnv("API_KEY") || "").trim();

  return {
    provider,
    enabled,
    baseUrl,
    model,
    apiKey: apiKey.length > 0 ? apiKey : undefined,
    temperature: numFloat(sharedEnv("TEMPERATURE"), 0.2),
    maxTokens: num(sharedEnv("MAX_TOKENS"), 8192),
    timeoutMs: num(sharedEnv("TIMEOUT_MS"), 600_000),
    idleTimeoutMs: num(sharedEnv("IDLE_TIMEOUT_MS"), 180_000),
    maxRetries: Math.max(1, num(sharedEnv("MAX_RETRIES"), 2)),
    retryBaseDelayMs: num(sharedEnv("RETRY_BASE_DELAY_MS"), 1000),
    healthTimeoutMs: num(sharedEnv("HEALTH_TIMEOUT_MS"), 3000),
    healthCacheMs: num(sharedEnv("HEALTH_CACHE_MS"), 15_000),
    topP: numFloat(sharedEnv("TOP_P"), 0.9),
    repeatPenalty: numFloat(sharedEnv("REPEAT_PENALTY"), 1.1),
    frequencyPenalty: numFloat(sharedEnv("FREQUENCY_PENALTY"), 0),
    maxConcurrent: Math.max(1, num(sharedEnv("MAX_CONCURRENT"), 2)),
  };
}

/** Алиас с нейтральным именем — новая точка входа для конфигурации. */
export const getAIProviderConfig = getLMStudioConfig;

interface LMChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface LMChatCompletionResponse {
  id?: string;
  choices?: Array<{
    index?: number;
    message?: { role?: string; content?: string };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

interface LMModelsResponse {
  object?: string;
  data?: Array<{
    id: string;
    object?: string;
    owned_by?: string;
  }>;
}

// ---------------------------------------------------------------------------
// Health check c кешем (v5.0) + llama-server /health fallback (v5.1)
// ---------------------------------------------------------------------------

export interface LMHealthResult {
  ok: boolean;
  error?: string;
  models?: string[];
  latencyMs?: number;
  /** Каким зондом проверено: "/models" (OpenAI) или "/health" (нативный llama-server). */
  via?: "models" | "health";
}

let healthCache: { result: LMHealthResult; expiresAt: number } | null = null;

/** Сбросить кеш доступности (вызывается при сетевом сбое чата). */
export function invalidateLMHealthCache(): void {
  healthCache = null;
}

// ---------------------------------------------------------------------------
// СЕМАФОР ОДНОВРЕМЕННЫХ LLM-ВЫЗОВОВ (v5.2)
// llama-server/LM Studio обрабатывают запросы по очереди (1 слот по умолчанию).
// Параллельные вызовы из разных API-маршрутов + ретраи нарастают снежным
// комом и усугубляют «залипание». Ограничиваем параллелизм на стороне
// приложения (AI_MAX_CONCURRENT, дефолт 2), остальные ждут в FIFO-очереди.
// ---------------------------------------------------------------------------

const llmQueue: Array<() => void> = [];
let llmActive = 0;

async function acquireLLMSlot(maxConcurrent: number): Promise<void> {
  if (llmActive < maxConcurrent) {
    llmActive++;
    return;
  }
  await new Promise<void>((resolve) => {
    llmQueue.push(() => {
      llmActive++;
      resolve();
    });
  });
}

function releaseLLMSlot(): void {
  llmActive = Math.max(0, llmActive - 1);
  const next = llmQueue.shift();
  if (next) next();
}

// ---------------------------------------------------------------------------
// Общий чтение SSE-потока (DRY): chat и vision используют один и тот же
// парсер OpenAI-совместимого text/event-stream. Вызывает onDelta для каждой
// текстовой дельты и возвращает управление при [DONE], ошибке в потоке или
// idle-тайм-ауте.
//
// v5.2: каждая дельта дополнительно прогоняется через детектор вырожденной
// генерации (повторы и превышение длины); при срабатывании поток
// ПРЕРЫВАЕТСЯ (abort + reader.cancel) — иначе модель продолжала бы молотить
// случайные токены до max_tokens, занимая слот сервера («залипание»).
// ---------------------------------------------------------------------------

/** Итог чтения SSE-потока. */
export interface StreamReadResult {
  /** Накопленный текст (может быть частичным при прерывании). */
  text: string;
  /** true — поток завершился штатно: [DONE] или finish_reason от сервера. */
  completed: boolean;
  /** finish_reason из последнего чанка (stop | length | …). */
  finishReason?: string;
  /** Почему поток прерван (если completed = false). */
  stoppedReason?: "idle-timeout" | "stream-error" | "loop-detected" | "char-cap" | "no-deltas";
}

const LOOP_SEGMENT_CHARS = 80; // длина проверяемого сегмента повтора
const LOOP_REPEATS = 3; // сколько раз подряд сегмент должен повториться

interface StreamGuardOptions {
  /** Прервать HTTP-запрос (вызывается при любом раннем выходе из потока). */
  abort: () => void;
  /** Жёсткий лимит длины ответа в символах (≈ 4 символа на токен). */
  maxChars: number;
  /** Idle-тайм-аут: максимальная пауза между чанками от сервера, мс. */
  idleTimeoutMs: number;
  /** Провайдер (для логов). */
  provider: AIProviderName;
}

async function readChatStream(
  body: ReadableStream<Uint8Array>,
  onDelta: (text: string) => void,
  guard: StreamGuardOptions,
): Promise<StreamReadResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let finishReason: string | undefined;
  let stoppedReason: StreamReadResult["stoppedReason"];
  let sawAnyDelta = false;
  // Хвост текста для детектора повторов (обрезаем, чтобы не рос бесконечно)
  let tail = "";

  /**
   * Прервать запрос и поток, освободить слот сервера.
   * ВАЖНО: сначала abort() — он мгновенно разблокирует зависший reader.read();
   * reader.cancel() — чистка без await: на «молчащем» сервере cancel может
   * не вернуться, и ожидание подвесило бы обработку (наблюдалось в undici).
   */
  const abandon = (reason: NonNullable<StreamReadResult["stoppedReason"]>) => {
    stoppedReason = reason;
    guard.abort();
    void reader.cancel().catch(() => {
      // поток уже закрыт — не важно
    });
  };

  // Читаем чанки с гонкой против idle-тайм-аута: если сервер замолчал,
  // read() может висеть бесконечно — Promise.race гарантирует контроль.
  while (true) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const idlePromise = new Promise<{ idle: true }>((resolve) => {
      timer = setTimeout(() => resolve({ idle: true }), guard.idleTimeoutMs);
    });
    let chunk: ReadableStreamReadResult<Uint8Array> | { idle: true };
    try {
      chunk = await Promise.race([reader.read(), idlePromise]);
    } catch {
      clearTimeout(timer);
      // read() отклонился (например, общий тайм-аут за-abort'ил fetch)
      stoppedReason = "stream-error";
      guard.abort();
      return { text, completed: false, finishReason, stoppedReason };
    }
    if (timer) clearTimeout(timer);
    if ("idle" in chunk) {
      abandon("idle-timeout");
      logger.error("lm-studio", "ИИ-сервер: idle-тайм-аут streaming — поток прерван, слот освобождён", {
        provider: guard.provider,
        idleTimeoutMs: guard.idleTimeoutMs,
        charsSoFar: text.length,
      });
      break;
    }
    const { done, value } = chunk;
    if (done) {
      // Поток закрыт без [DONE]. Если был finish_reason — считаем штатным
      // завершением (некоторые сборки не шлют [DONE]), иначе — обрыв.
      if (finishReason) {
        return { text, completed: true, finishReason };
      }
      stoppedReason = "stream-error";
      guard.abort();
      break;
    }
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // последняя неполная строка остаётся в буфере

    let abortReason: NonNullable<StreamReadResult["stoppedReason"]> | undefined;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") {
        return { text, completed: true, finishReason: finishReason ?? "stop" };
      }
      try {
        const parsed = JSON.parse(data) as {
          choices?: Array<{ delta?: { content?: string }; finish_reason?: string }>;
          error?: unknown;
        };
        // llama-server может прислать ошибку прямо в потоке — прекращаем
        if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
          logger.error("lm-studio", "ИИ-сервер: ошибка в streaming-ответе — поток прерван", {
            provider: guard.provider,
            error: typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error).slice(0, 200),
          });
          abortReason = "stream-error";
          break;
        }
        if (parsed.choices?.[0]?.finish_reason) {
          finishReason = parsed.choices[0].finish_reason;
        }
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) {
          sawAnyDelta = true;
          text += delta;
          onDelta(delta);

          // --- Детектор вырожденной генерации (v5.2) ---
          // 1) Жёсткий лимит длины: max_tokens * 4 символа (≈4 симв/токен).
          if (text.length > guard.maxChars) {
            logger.error("lm-studio", "ИИ-сервер: превышен лимит длины ответа — генерация остановлена", {
              provider: guard.provider,
              maxChars: guard.maxChars,
              charsSoFar: text.length,
            });
            abortReason = "char-cap";
            break;
          }
          // 2) Повторы: последние LOOP_REPEATS сегментов по LOOP_SEGMENT_CHARS
          //    символов идентичны → модель зациклилась (источник «залипания»).
          tail = (tail + delta).slice(-LOOP_SEGMENT_CHARS * LOOP_REPEATS);
          if (tail.length === LOOP_SEGMENT_CHARS * LOOP_REPEATS) {
            const segs = [0, 1, 2].map((i) =>
              tail.slice(i * LOOP_SEGMENT_CHARS, (i + 1) * LOOP_SEGMENT_CHARS),
            );
            const repeats = segs[0] === segs[1] && segs[1] === segs[2];
            if (repeats) {
              logger.error("lm-studio", "ИИ-сервер: обнаружено зацикливание генерации — поток прерван", {
                provider: guard.provider,
                repeatedSegment: segs[0].slice(0, 40),
                charsSoFar: text.length,
              });
              abortReason = "loop-detected";
              break;
            }
          }
        }
      } catch {
        // Частичный JSON — игнорируем, соберём из следующих чанков
      }
    }

    if (abortReason) {
      abandon(abortReason);
      break;
    }
  }

  if (!sawAnyDelta && !stoppedReason) {
    stoppedReason = "no-deltas";
  }
  return { text, completed: false, finishReason, stoppedReason };
}

function authHeaders(cfg: LMStudioConfig): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  return headers;
}

/** Является ли ошибка сетевой (стоит ли переподключиться и повторить). */
function isConnectionLevelError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const msg = e.message.toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("other side closed") ||
    msg.includes("socket hang up") ||
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("econnaborted") ||
    msg.includes("epipe") ||
    msg.includes("und_err_socket")
  );
}

interface ProbeOutcome {
  ok: boolean;
  error?: string;
  models: string[];
  latencyMs: number;
  via: "models" | "health";
}

/** Зонд OpenAI-совместимый: GET {baseUrl}/models. */
async function probeModels(cfg: LMStudioConfig): Promise<ProbeOutcome> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.healthTimeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/models`, {
      method: "GET",
      signal: ctrl.signal,
      headers: authHeaders(cfg),
    });
    if (!res.ok) {
      return {
        ok: false,
        error: `HTTP ${res.status} ${res.statusText}`,
        models: [],
        latencyMs: Date.now() - started,
        via: "models",
      };
    }
    const data = (await res.json()) as LMModelsResponse;
    let models = (data.data ?? []).map((m) => m.id).filter(Boolean);
    if (models.length > 10) models = models.slice(0, 10);
    return { ok: true, models, latencyMs: Date.now() - started, via: "models" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      error: /abort|timeout/i.test(msg) ? "Тайм-аут (сервер не отвечает)" : msg,
      models: [],
      latencyMs: Date.now() - started,
      via: "models",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Нативный зонд llama-server: GET {origin}/health → {"status":"ok"}.
 * Используется как фолбэк, если /models недоступен (старые сборки llama.cpp,
 * нестандартные пути, --alias и т.п.).
 */
async function probeHealthRoot(cfg: LMStudioConfig): Promise<ProbeOutcome> {
  const started = Date.now();
  const origin = new URL(cfg.baseUrl).origin;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.healthTimeoutMs);
  try {
    const res = await fetch(`${origin}/health`, {
      method: "GET",
      signal: ctrl.signal,
      headers: authHeaders(cfg),
    });
    if (!res.ok) {
      return {
        ok: false,
        error: `HTTP ${res.status} ${res.statusText}`,
        models: [],
        latencyMs: Date.now() - started,
        via: "health",
      };
    }
    // llama-server отдаёт {"status":"ok"}; при загрузке модели — 503 с ошибкой.
    let statusOk = true;
    try {
      const body = (await res.json()) as { status?: string; error?: unknown };
      statusOk = !body.error && (body.status === undefined || body.status === "ok");
    } catch {
      // Тело не JSON — но HTTP 200 уже означает живой сервер.
    }
    return {
      ok: statusOk,
      error: statusOk ? undefined : "Сервер отвечает, но модель загружается",
      models: [],
      latencyMs: Date.now() - started,
      via: "health",
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      error: /abort|timeout/i.test(msg) ? "Тайм-аут (сервер не отвечает)" : msg,
      models: [],
      latencyMs: Date.now() - started,
      via: "health",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Проверка доступности ИИ-сервера.
 * llama-server: сначала GET {baseUrl}/models, при сбое — GET {origin}/health.
 * Результат кешируется на AI_HEALTH_CACHE_MS (по умолч. 15 с),
 * чтобы не долбить сервер проверками перед каждым LLM-вызовом.
 */
export async function checkLMStudioHealth(force = false): Promise<LMHealthResult> {
  const cfg = getLMStudioConfig();
  if (!cfg.enabled) {
    return { ok: false, error: `ИИ-сервер отключён (${cfg.provider === "llama-server" ? "AI_ENABLED" : "LM_STUDIO_ENABLED"}=false)` };
  }

  const now = Date.now();
  if (!force && healthCache && now < healthCache.expiresAt) {
    return healthCache.result;
  }

  let outcome = await probeModels(cfg);

  // llama-server: фолбэк на нативный /health (в корне origin)
  if (!outcome.ok && cfg.provider === "llama-server") {
    const fallback = await probeHealthRoot(cfg);
    if (fallback.ok) outcome = fallback;
  }

  const result: LMHealthResult = {
    ok: outcome.ok,
    error: outcome.error,
    models: outcome.ok && outcome.models.length > 0 ? outcome.models : undefined,
    latencyMs: outcome.latencyMs,
    via: outcome.via,
  };
  healthCache = { result, expiresAt: Date.now() + cfg.healthCacheMs };

  // Модель не задана явно — запоминаем первую с сервера (лог при первом разе)
  if (result.ok && result.models && result.models.length > 0 && !cfg.model) {
    logger.info(
      "lm-studio",
      `Модель ИИ не задана явно (${cfg.provider === "llama-server" ? "LLAMA_SERVER_MODEL" : "LM_STUDIO_MODEL"}) — используем первую модель сервера`,
      { model: result.models[0], via: result.via },
    );
  }

  return result;
}

/**
 * LLM-запрос к локальному серверу — POST {baseUrl}/chat/completions.
 * Совместимо с OpenAI Chat Completions API (LM Studio и llama-server).
 *
 * ИСПОЛЬЗУЕТ STREAMING (stream: true) — это КРИТИЧЕСКИ важно для небольших
 * моделей (gemma-3-4b на CPU), которые генерируют длинные ответы (до 8K
 * токенов) по 5-10 минут. Без streaming HTTP-соединение разрывается по
 * тайм-ауту промежуточных прокси (Caddy 30с, Next.js 60с, fetch 120с).
 * При streaming токены поступают постоянно → соединение живое → модель
 * доделывает ответ.
 *
 * v5.1 (llama-server): cache_prompt: true + авто-резолв модели при 404
 * («model not found» — если сервер запущен с --alias).
 *
 * v5.2: анти-«залипание» —
 *   • семафор одновременных запросов (AI_MAX_CONCURRENT);
 *   • сэмплинг-параметры против зацикливания (AI_TOP_P, AI_REPEAT_PENALTY);
 *   • запрос прерывается, если поток умер (idle/ошибка/цикл/лимит длины);
 *   • ответ считается валидным только при штатном завершении потока
 *     ([DONE] / finish_reason) — оборванный мусор не попадает в результат.
 *
 * Возвращает строку-ответ или null при ошибке.
 */
export async function lmStudioChat(
  systemPrompt: string,
  userMessage: string,
  options?: { json?: boolean; temperature?: number; maxTokens?: number },
): Promise<string | null> {
  const cfg = getLMStudioConfig();
  if (!cfg.enabled) return null;

  const promptChars = systemPrompt.length + userMessage.length;
  // ~4 символа на токен: предупреждение о риске переполнения контекста
  // (обрезанный промпт ломает чат-шаблон → модель сыплет случайными токенами).
  if (promptChars > 48_000) {
    logger.warn("lm-studio", "Большой промпт: риск переполнения контекста llama-server", {
      provider: cfg.provider,
      promptChars,
      approxPromptTokens: Math.round(promptChars / 4),
      maxTokens: options?.maxTokens ?? cfg.maxTokens,
      hint: "Увеличьте -c при запуске llama-server (рекомендуется ≥ 16384) или сократите RAG-контекст",
    });
  }

  await acquireLLMSlot(cfg.maxConcurrent);
  try {
    const attemptOnce = (): Promise<string | null> =>
      lmStudioChatOnce(cfg, systemPrompt, userMessage, options, false);

    // Попытка 1 — обычная; при сетевом сбое сокета — немедленная попытка 2
    try {
      const first = await attemptOnce();
      return first;
    } catch (e) {
      if (isConnectionLevelError(e)) {
        logger.warn("lm-studio", "Соединение сброшено — переподключение чистым сокетом", {
          provider: cfg.provider,
          error: e instanceof Error ? e.message : String(e),
        });
        invalidateLMHealthCache();
        return await attemptOnce();
      }
      throw e;
    }
  } finally {
    releaseLLMSlot();
  }
}

async function lmStudioChatOnce(
  cfg: LMStudioConfig,
  systemPrompt: string,
  userMessage: string,
  options?: { json?: boolean; temperature?: number; maxTokens?: number },
  isModelRetry = false,
): Promise<string | null> {
  const finalSystem = options?.json
    ? `${systemPrompt}\n\nВАЖНО: ответь ТОЛЬКО валидным JSON без markdown-обёртки.`
    : systemPrompt;

  const messages: LMChatMessage[] = [
    { role: "system", content: finalSystem },
    { role: "user", content: userMessage },
  ];

  // Тайм-аут из ENV (AI_TIMEOUT_MS, по умолч. 10 минут): gemma-3-4b
  // на CPU может генерировать 8K токенов до 5-8 минут. Streaming держит
  // соединение активным, abort-controller — предохранитель от зависаний.
  const timeoutMs = cfg.timeoutMs;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  const requestBody: Record<string, unknown> = {
    model: cfg.model || pickModelFromCache() || (cfg.provider === "llama-server" ? "" : "local-model"),
    messages,
    temperature: options?.temperature ?? cfg.temperature,
    max_tokens: options?.maxTokens ?? cfg.maxTokens,
    stream: true, // ← STREAMING: критично для длинных ответов на CPU
  };
  // Сэмплинг против зацикливания (v5.2): top_p уменьшает хвост маловероятных
  // токенов (случайный мусор), repeat_penalty ломает повторы.
  if (cfg.topP > 0) requestBody.top_p = cfg.topP;
  if (cfg.frequencyPenalty > 0) requestBody.frequency_penalty = cfg.frequencyPenalty;
  // llama-server: переиспользование KV-кеша промпта — заметно быстрее
  // повторные вызовы с большим системным промптом (анализ кейсов).
  if (cfg.provider === "llama-server") {
    requestBody.cache_prompt = true;
    if (cfg.repeatPenalty > 0) requestBody.repeat_penalty = cfg.repeatPenalty;
  }

  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        ...authHeaders(cfg),
        // Не кешировать — важно для streaming
        Accept: "text/event-stream",
      },
      body: JSON.stringify(requestBody),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.error("lm-studio", "ИИ-сервер: HTTP-ошибка chat/completions", {
        provider: cfg.provider,
        status: res.status,
        body: text.slice(0, 200),
      });

      // llama-server, запущенный с --alias, возвращает 404 «model not found»,
      // если имя модели в запросе не совпало. Автоматически резолвим реальный
      // id из /models и повторяем ОДИН раз.
      if (
        res.status === 404 &&
        cfg.provider === "llama-server" &&
        !isModelRetry &&
        /model/i.test(text)
      ) {
        invalidateLMHealthCache();
        const health = await checkLMStudioHealth(true);
        if (health.ok && health.models && health.models.length > 0) {
          rememberFirstModel(health.models);
          logger.warn("lm-studio", "404 model not found — повтор с моделью с сервера", {
            model: health.models[0],
          });
          return await lmStudioChatOnce(cfg, systemPrompt, userMessage, options, true);
        }
      }

      // HTTP-ошибка не сетевая — переподключение не поможет
      return null;
    }

    if (!res.body) {
      // Сервер не поддерживает streaming — fallback к JSON-ответу
      const data = (await res.json()) as LMChatCompletionResponse;
      return data.choices?.[0]?.message?.content ?? null;
    }

    // Читаем SSE-поток (Server-Sent Events) общим парсером.
    // v5.2: валиден только штатно завершённый поток; при любом раннем
    // выходе readChatStream сам прерывает запрос (abort) — слот сервера
    // освобождается мгновенно, «залипание» невозможно.
    const stream = await readChatStream(
      res.body,
      () => {}, // текст накапливается внутри result.text
      {
        abort: () => ctrl.abort(),
        maxChars: (options?.maxTokens ?? cfg.maxTokens) * 4,
        idleTimeoutMs: cfg.idleTimeoutMs,
        provider: cfg.provider,
      },
    );

    if (!stream.completed) {
      logger.warn("lm-studio", "ИИ-сервер: ответ оборван — не принимаю (retry/ручной режим)", {
        provider: cfg.provider,
        stoppedReason: stream.stoppedReason,
        finishReason: stream.finishReason,
        chars: stream.text.length,
      });
      return null;
    }

    if (stream.finishReason === "length") {
      // Модель упёрлась в max_tokens — ответ, вероятно, урезан посередине JSON.
      logger.warn("lm-studio", "ИИ-сервер: finish_reason=length — ответ урезан лимитом max_tokens", {
        provider: cfg.provider,
        maxTokens: options?.maxTokens ?? cfg.maxTokens,
      });
    }

    return stream.text || null;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/abort/i.test(msg)) {
      logger.error("lm-studio", "ИИ-сервер: тайм-аут чата", { provider: cfg.provider, timeoutMs });
    } else {
      logger.error("lm-studio", "ИИ-сервер: ошибка чата", { provider: cfg.provider, error: msg });
    }
    throw e; // наверх — там решается, стоит ли переподключиться
  } finally {
    clearTimeout(timer);
  }
}

// Кеш первой модели сервера — чтобы не отправлять произвольное имя модели
// (важно для llama-server с --alias: 404 обрабатывается ретраем выше).
let firstKnownModel: string | null = null;
export function rememberFirstModel(models: string[]): void {
  if (models.length > 0 && !firstKnownModel) firstKnownModel = models[0];
}
function pickModelFromCache(): string | null {
  return firstKnownModel;
}

/**
 * VLM-анализ изображения через локальный сервер (если загружена
 * multimodal-модель: LM Studio (vision) или llama-server с --mmproj).
 * Совместимо с OpenAI Vision API: content = [{type:"text"}, {type:"image_url"}].
 * Использует streaming для поддержки длинных ответов.
 */
export async function lmStudioVision(
  imageDataUrl: string,
  question: string,
): Promise<string | null> {
  const cfg = getLMStudioConfig();
  if (!cfg.enabled) return null;

  await acquireLLMSlot(cfg.maxConcurrent);
  const timeoutMs = cfg.timeoutMs;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  const body: Record<string, unknown> = {
    model: cfg.model || pickModelFromCache() || (cfg.provider === "llama-server" ? "" : "local-model"),
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: question },
          { type: "image_url", image_url: { url: imageDataUrl } },
        ],
      },
    ],
    temperature: cfg.temperature,
    max_tokens: 1024,
    stream: true,
  };
  if (cfg.topP > 0) body.top_p = cfg.topP;
  if (cfg.provider === "llama-server") {
    body.cache_prompt = true;
    if (cfg.repeatPenalty > 0) body.repeat_penalty = cfg.repeatPenalty;
  }

  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        ...authHeaders(cfg),
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      logger.error("lm-studio", "ИИ-сервер: HTTP-ошибка vision", {
        provider: cfg.provider,
        status: res.status,
      });
      return null;
    }
    if (!res.body) {
      const data = (await res.json()) as LMChatCompletionResponse;
      return data.choices?.[0]?.message?.content ?? null;
    }
    const stream = await readChatStream(
      res.body,
      () => {},
      {
        abort: () => ctrl.abort(),
        maxChars: 1024 * 4,
        idleTimeoutMs: cfg.idleTimeoutMs,
        provider: cfg.provider,
      },
    );
    if (!stream.completed) {
      logger.warn("lm-studio", "ИИ-сервер: vision-ответ оборван — не принимаю", {
        provider: cfg.provider,
        stoppedReason: stream.stoppedReason,
        chars: stream.text.length,
      });
      return null;
    }
    return stream.text || null;
  } catch (e) {
    logger.error("lm-studio", "ИИ-сервер: ошибка vision", {
      provider: cfg.provider,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  } finally {
    clearTimeout(timer);
    releaseLLMSlot();
  }
}

// СППВР v5.2 — тесты анти-«залипания» в lm-studio.ts
// ============================================================================
// Проверяет ключевые исправления v5.2 на мок-сервере OpenAI-совместимого SSE:
//   • штатный поток ([DONE]) → ответ принимается;
//   • зацикливание генерации (3×80 одинаковых символов) → ранний abort,
//     null вместо мусора, сервер видит разрыв соединения;
//   • «тишина» сервера → idle-тайм-аут срабатывает и прерывает запрос
//     (раньше read() висел до общего тайм-аута);
//   • обрыв потока без [DONE]/finish_reason → null (мусор не принимается);
//   • сэмплинг-параметры (top_p, repeat_penalty, cache_prompt) уходят в запрос.
// ============================================================================

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { lmStudioChat } from "./lm-studio";

interface RecordedRequest {
  body: Record<string, unknown>;
  closedEarly: boolean;
  /** Сервер успел отправить всё, что должен (после этого close — норма). */
  finished: boolean;
}

function sseChunk(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

/** Мок llama-server с сценариями поведения. */
function startMockServer(mode: "normal" | "loop" | "silence" | "truncated") {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw);
      } catch {
        // нет тела — ок
      }
      const rec: RecordedRequest = { body, closedEarly: false, finished: false };
      requests.push(rec);

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      // Клиент, прервавший запрос, разрушает соединение до конца ответа —
      // фиксируем это (ключевая метрика анти-«залипания»: сервер видит abort).
      // Слушаем close у ServerResponse (req close = конец ТЕЛА запроса, не сокета).
      res.on("close", () => {
        if (!rec.finished) rec.closedEarly = true;
      });

      if (mode === "normal") {
        res.write(sseChunk("Привет, "));
        setTimeout(() => res.write(sseChunk("мир!")), 20);
        setTimeout(
          () =>
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: "stop" }],
              })}\n\n`,
            ),
          40,
        );
        setTimeout(() => {
          res.write("data: [DONE]\n\n");
          rec.finished = true; // сервер отправил всё — дальнейший close нормален
        }, 60);
        setTimeout(() => res.end(), 80);
        return;
      }

      if (mode === "loop") {
        // 3 сегмента по 80 одинаковых символов — детектор должен прервать поток,
        // хотя сервер «готов» генерировать ещё 8K токенов.
        res.write(sseChunk("Начало ответа. "));
        setTimeout(() => res.write(sseChunk("A".repeat(240))), 20);
        setTimeout(() => res.write(sseChunk("A".repeat(240))), 40);
        setTimeout(() => res.write(sseChunk("A".repeat(240))), 60);
        setTimeout(() => res.write(sseChunk("A".repeat(240))), 80);
        // конца потока нет нарочно: без исправления сервер генерировал бы дальше
        return;
      }

      if (mode === "silence") {
        // Заголовки отдаём принудительно (fetch резолвится), затем молчим
        // бесконечно: без исправления клиент висел на reader.read() до
        // общего тайм-аута (10 минут).
        res.flushHeaders();
        return;
      }

      if (mode === "truncated") {
        res.write(sseChunk("Начало осмысленного ответа, "));
        setTimeout(() => {
          res.write(sseChunk("но соединение оборвалось"));
          rec.finished = true; // сервер сам закрыл ответ (обрыв без [DONE])
          res.end(); // без finish_reason и без [DONE]
        }, 30);
        return;
      }
    });
  });
  return { server, requests };
}

describe("lm-studio анти-«залипание» (v5.2)", () => {
  const envBackup: Record<string, string | undefined> = {};
  const servers: Array<ReturnType<typeof startMockServer>> = [];

  async function setUpProvider(mode: "normal" | "loop" | "silence" | "truncated") {
    const mock = startMockServer(mode);
    servers.push(mock);
    // ждём фактического старта слушателя, иначе address() вернёт null
    await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", () => resolve()));
    const port = mock.server.address() as AddressInfo;
    // lm-studio читает конфигурацию при каждом вызове — правим env на лету
    process.env.AI_PROVIDER = "llama-server";
    process.env.LLAMA_SERVER_URL = `http://127.0.0.1:${port.port}/v1`;
    process.env.AI_IDLE_TIMEOUT_MS = "400";
    process.env.AI_TIMEOUT_MS = "8000";
    process.env.AI_MAX_RETRIES = "1";
    process.env.AI_MAX_TOKENS = "8192";
    return mock;
  }

  beforeAll(() => {
    for (const key of [
      "AI_PROVIDER",
      "LLAMA_SERVER_URL",
      "AI_IDLE_TIMEOUT_MS",
      "AI_TIMEOUT_MS",
      "AI_MAX_RETRIES",
      "AI_MAX_TOKENS",
    ]) {
      envBackup[key] = process.env[key];
    }
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((resolve) => {
            if (s.server.listening) s.server.close(() => resolve());
            else resolve();
          }),
      ),
    );
  });

  it("нормальный поток: текст принимается, finish_reason и [DONE] обрабатываются", async () => {
    const mock = await setUpProvider("normal");
    const result = await lmStudioChat("sys", "user");
    expect(result).toBe("Привет, мир!");
    expect(mock.requests[0].closedEarly).toBe(false);
    // сэмплинг-параметры против зацикливания ушли в запрос
    expect(mock.requests[0].body.top_p).toBe(0.9);
    expect(mock.requests[0].body.repeat_penalty).toBe(1.1);
    expect(mock.requests[0].body.cache_prompt).toBe(true);
    expect(mock.requests[0].body.stream).toBe(true);
  });

  it("зацикливание генерации: поток прерывается (abort), возвращается null", async () => {
    const mock = await setUpProvider("loop");
    const started = Date.now();
    const result = await lmStudioChat("sys", "user");
    const elapsed = Date.now() - started;
    expect(result).toBeNull();
    // abort должен произойти быстро (не дожидаясь общего тайм-аута 8 c)
    expect(elapsed).toBeLessThan(5000);
    // разрыв сокета доходит до сервера асинхронно — даём время
    await new Promise((r) => setTimeout(r, 400));
    // и сервер увидел разрыв соединения (генерация останавливается, слот свободен)
    expect(mock.requests[0].closedEarly).toBe(true);
  }, 15000);

  it("тишина сервера: idle-тайм-аут прерывает зависший read()", async () => {
    const mock = await setUpProvider("silence");
    const started = Date.now();
    const result = await lmStudioChat("sys", "user");
    const elapsed = Date.now() - started;
    expect(result).toBeNull();
    // idle-тайм-аут 400 мс + запас, но НЕ общий тайм-аут 8 с
    expect(elapsed).toBeLessThan(5000);
    await new Promise((r) => setTimeout(r, 400));
    expect(mock.requests[0].closedEarly).toBe(true);
  }, 15000);

  it("обрыв потока без [DONE]: мусор не принимается как ответ", async () => {
    await setUpProvider("truncated");
    const result = await lmStudioChat("sys", "user");
    expect(result).toBeNull();
  }, 15000);
});

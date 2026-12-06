#!/usr/bin/env node
// ============================================================================
// СППВР — MOCK-СЕРВЕР llama.cpp (только для QA/демонстрации конвейера)
// ============================================================================
// Назначение: проверить ВЕСЬ ИИ-конвейер (промпты → streaming → JSON-проход →
// нормализация → 26 правил аудита → UI рабочего места врача) без реальной
// модели и без GPU. Отвечает в формате OpenAI-compatible API, который
// ожидает llama-server/LM Studio, и подбирает ответ по типу промпта.
//
// ⚠️ ЭТО НЕ ИИ. Ответы заготовлены и НЕ основаны на данных пациента.
//    Запускайте его только для тестирования/демо и никогда — для клиники.
//
// Запуск:
//   node scripts/mock-llama-server.mjs               # порт 8080
//   PORT=9090 node scripts/mock-llama-server.mjs
//
// Как включить в СППВР (в .env):
//   AI_PROVIDER=llama-server
//   LLAMA_SERVER_URL=http://127.0.0.1:8080/v1
// ============================================================================

import { createServer } from "node:http";

const PORT = Number(process.env.PORT || 8080);
const MODEL_ID = process.env.MOCK_MODEL_ID || "mock-clinical-8b";
const DELAY_MS = Number(process.env.MOCK_CHUNK_DELAY_MS || 8);

const DIFFERENTIAL_TEXT = `### ДИФФЕРЕНЦИАЛЬНЫЙ ДИАГНОЗ

Гипотеза 1: Рак молочной железы T2N1M0, IIB стадия (C50.9) — ~55%
Аргументы за: плотное образование с неровными контурами; подтверждённый морфологически инфильтративный протоковый рак; мутация BRCA1 c.5266dupC (pathogenic) — высокая генетическая предрасположенность.
Аргументы против: в выписке нет данных о свежей иммуногистохимии (ER/PR/HER2) — биологический подтип не установлен.
Для подтверждения: ИГХ ER/PR/HER2/Ki-67 на послеоперационном материале, плановое определение стадии.
Красные флаги: ограничение подвижности образования, поражение подмышечных узлов более 3 см.
Чем различить: результат ИГХ; при HER2-позитивности — FISH.

Гипотеза 2: BRCA1-ассоциированный синдром наследственного рака (Z80.3) — ~25%
Аргументы за: патогенная мутация BRCA1 c.5266dupC; возраст манифестации; семейный онкологический анамнез (по данным карты).
Аргументы против: данных о подтверждённом родстве пробанда нет.
Для подтверждения: генетическое консультирование, тестирование родственников первой линии.
Красные флаги: второй первичный опухолевый очаг.
Чем различить: клиническое генетическое обследование, риск-модели.

Гипотеза 3: Рецидив/локальное продолжение опухолевого роста в зоне операции — ~20%
Аргументы за: данные о 3018 днях без повторной визуализации.
Аргументы против: в предоставленных материалах нет сведений о новых образованиях.
Для подтверждения: УЗИ зоны операции + маммография.
Красные флаги: рожеподобная эритема, отек руки.
Чем различить: сонография зоны послеоперационного рубца.

### НЕОБХОДИМОЕ ДОПОЛНИТЕЛЬНОЕ ОБСЛЕДОВАНИЕ

1. Иммуногистохимия ER/PR/HER2/Ki-67 — приоритет: high. Натощак не требуется. Норма — оценка рецепторов в %. Подтверждает гипотезу 1 (биологический подтип), определяет целесообразность эндокринотерапии.
2. Маммография + УЗИ обеих молочных желез — приоритет: routine. Подтверждает/исключает локальный рецидив.
3. ЭхоКГ (ФВ ЛЖ) — приоритет: high до старта HER2-таргетной терапии. Реф: ФВ ≥ 50%.
4. МРТ молочных желез — приоритет: high (при BRCA1-ассоциированном раке). Реф: отсутствие очагов накопления.

### ТЕРАПЕВТИЧЕСКИЕ ОПЦИИ ПОСЛЕ ПОДТВЕРЖДЕНИЯ ДИАГНОЗА

- Только при подтверждённой гипотезе 1 (C50.9): Паклитаксел 175 мг/м² в/в капельно 1 раз в 21 день, 4 курса (adjuvant, КР Минздрава 601_2, уровень A). Контроль: ОАК с лейкоцитарной формулой перед каждым курсом (нейтрофилы ≥ 1,5×10⁹/л).
- Только при подтверждённой гипотезе 1: Тамоксифен 20 мг внутрь 1 раз в день, 5 лет — при ER-позитивном статусе (уровень A). До старта: осмотр гинеколога, УЗИ малого таза.
- Не назначать до подтверждения ИГХ-статуса и исключения аллергии к паклитакселу.

### МАРКЕРЫ И МОНИТОРИНГ

- ОАК: перед каждым курсом ХТ — цель нейтрофилы ≥ 1,5×10⁹/л, тромбоциты ≥ 100×10⁹/л.
- ФВ ЛЖ: каждые 3 месяца при HER2-таргетной терапии — цель ≥ 50%.
- УЗИ/маммография: каждые 6 месяцев — цель: отсутствие признаков прогрессии.
- CA 15-3: каждые 3 месяца — цель: отсутствие роста тренда.

### ЗАКЛЮЧЕНИЕ
Дифференциальный ряд из 3 гипотез, ведущая — рак молочной железы IIB стадии с морфологической верификацией; терапия возможна только после подтверждения ИГХ-статуса и стадирования. Требуется генетическое консультирование семьи (BRCA1).`;

const STRUCTURED_JSON = {
  differential: [
    {
      diagnosis: "Рак молочной железы T2N1M0, IIB стадия",
      icd10: "C50.9",
      probability: 0.55,
      argumentsFor: [
        "плотное образование с неровными контурами",
        "морфологически подтверждённый инфильтративный протоковый рак",
        "патогенная мутация BRCA1 c.5266dupC",
      ],
      argumentsAgainst: ["нет актуальной иммуногистохимии ER/PR/HER2"],
      workup: ["ИГХ ER/PR/HER2/Ki-67", "ЭхоКГ перед HER2-таргетной терапией"],
      redFlags: ["ограничение подвижности образования", "увеличение подмышечных лимфоузлов"],
      notes: "Биологический подтип определяется ИГХ; при HER2 2+ — FISH.",
    },
    {
      diagnosis: "BRCA1-ассоциированный синдром наследственного рака",
      icd10: "Z80.3",
      probability: 0.25,
      argumentsFor: ["патогенная мутация BRCA1", "семейный онкологический анамнез"],
      argumentsAgainst: ["тестирование родственников не выполнено"],
      workup: ["генетическое консультирование", "тестирование родственников 1-й линии"],
      redFlags: ["второй первичный очаг"],
      notes: "Определяет объём хирургической профилактики и наблюдения.",
    },
    {
      diagnosis: "Локальный рецидив в зоне операции",
      icd10: "C50.9",
      probability: 0.2,
      argumentsFor: ["длительная пауза в визуализации (3018 дней)"],
      argumentsAgainst: ["нет данных о новых образованиях"],
      workup: ["УЗИ зоны операции", "маммография"],
      redFlags: ["рожеподобная эритема", "отёк руки"],
      notes: "Различается сонографией зоны рубца и маммографией.",
    },
  ],
  workupPlan: [
    {
      name: "Иммуногистохимия ER/PR/HER2/Ki-67",
      priority: "high",
      purpose: "Определить биологический подтип и целесообразность эндокринотерапии",
      targetDxConfirm: ["Рак молочной железы T2N1M0, IIB стадия"],
      targetDxRefute: [],
      expectedResult: "ER/PR положительны, HER2 0/1+ (при люминальном подтипе)",
      normalRange: "рецепторы ER/PR ≥ 1% позитивных клеток",
      confirmsIf: "ER/PR ≥ 1% — эндокринотерапия показана",
      refutesIf: "трижды негативный фенотип — эндокринотерапия не показана",
      interpretation: "Оценка по шкале Allred/ASCO-CAP; HER2 2+ требует FISH.",
      timing: "в течение 10 рабочих дней",
      preparation: "не требуется",
    },
    {
      name: "ЭхоКГ (ФВ ЛЖ)",
      priority: "high",
      purpose: "Базовая функция сердца перед HER2-таргетной терапией",
      targetDxConfirm: [],
      targetDxRefute: [],
      expectedResult: "ФВ ЛЖ ≥ 50%",
      normalRange: "ФВ ЛЖ ≥ 50%",
      confirmsIf: "ФВ ≥ 50% — кардиотоксичная терапия допустима",
      refutesIf: "ФВ < 50% — требуется кардиологическая коррекция",
      interpretation: "Повторять каждые 3 месяца на терапии трастузумабом.",
      timing: "до старта терапии",
      preparation: "не требуется",
    },
    {
      name: "Маммография + УЗИ обеих молочных желёз",
      priority: "routine",
      purpose: "Исключить локальный рецидив и второй первичный очаг",
      targetDxConfirm: ["Локальный рецидив в зоне операции"],
      targetDxRefute: ["Локальный рецидив в зоне операции"],
      expectedResult: "Отсутствие новых очагов",
      normalRange: "BI-RADS 1–2",
      confirmsIf: "BI-RADS 4–5 — подозрение на рецидив",
      refutesIf: "BI-RADS 1–2 — рецидив не подтверждён",
      interpretation: "При BI-RADS 4+ — биопсия под УЗ-контролем.",
      timing: "в течение 1 месяца",
      preparation: "не требуется",
    },
  ],
  therapyOptions: [
    {
      name: "Паклитаксел",
      regimen: "175 мг/м² в/в капельно 1 раз в 21 день, 4 курса",
      evidenceLevel: "A",
      source: "КР Минздрава РФ 601_2",
      justification: "Таксан, блокирует деление опухолевых клеток; адъювантная ХТ при II стадии",
      targetDx: "Рак молочной железы T2N1M0, IIB стадия",
      caution: "Контроль ОАК перед курсом (нейтрофилы ≥ 1,5×10⁹/л); премедикация от реакций",
    },
    {
      name: "Тамоксифен",
      regimen: "20 мг внутрь 1 раз в день, 5 лет",
      evidenceLevel: "A",
      source: "КР Минздрава РФ 601_2",
      justification: "Селективный модулятор эстрогеновых рецепторов — при ER-позитивном статусе",
      targetDx: "Рак молочной железы T2N1M0, IIB стадия",
      caution: "Осмотр гинеколога и УЗИ малого таза до старта; риск тромбозов",
    },
  ],
  monitoringPlan: [
    {
      marker: "ОАК (нейтрофилы, тромбоциты)",
      frequency: "перед каждым курсом ХТ",
      target: "нейтрофилы ≥ 1,5×10⁹/л, тромбоциты ≥ 100×10⁹/л",
      purpose: "Профилактика гематологической токсичности",
    },
    {
      marker: "ФВ ЛЖ (ЭхоКГ)",
      frequency: "каждые 3 месяца на HER2-таргетной терапии",
      target: "≥ 50%",
      purpose: "Раннее выявление кардиотоксичности",
    },
    {
      marker: "CA 15-3",
      frequency: "каждые 3 месяца",
      target: "отсутствие роста тренда",
      purpose: "Онкомаркер прогрессии",
    },
  ],
};

function pickAnswer(systemPrompt) {
  const p = (systemPrompt || "").toLowerCase();
  if (p.includes("ner-экстрактор") || p.includes("ner")) {
    return JSON.stringify({
      entities: [
        { type: "diagnosis", value: "Рак молочной железы T2N1M0", context: "основной диагноз выписки" },
        { type: "medication", value: "Периндоприл 5 мг", context: "сопутствующая терапия" },
        { type: "medication", value: "Метформин 850 мг", context: "сопутствующая терапия" },
        { type: "lab_value", value: "Глюкоза 6.8 ммоль/л (реф 3.3–5.5)", context: "биохимия" },
        { type: "date", value: "15.03.2024", context: "дата анализа крови" },
      ],
      mutations: [
        {
          gene: "BRCA1",
          variant: "c.5266dupC",
          interpretation: "патогенная мутация, высокий риск наследственного рака",
          clinicalSignificance: "pathogenic",
        },
      ],
      summary:
        "Выписка содержит верифицированный диагноз рака молочной железы II стадии и патогенную мутацию BRCA1. Анализ от 15.03.2024: глюкоза 6.8 ммоль/л — повышена. Сопутствующая терапия: периндоприл 5 мг, метформин 850 мг.",
    });
  }
  if (p.includes("модуль структурирования")) return JSON.stringify(STRUCTURED_JSON);
  if (p.includes("клинический аудитор") || p.includes("самопровер")) {
    // Возвращаем черновик (он идёт после "ЧЕРНОВИК (B):") + отчёт самопроверки.
    return `${DIFFERENTIAL_TEXT}\n\n### ОТЧЁТ САМОПРОВЕРКИ\n- Исправлено: уточнена стадия (T2N1M0, IIB) и явно указана зависимость терапии от ИГХ-статуса\n- Подтверждено: дифференциальный ряд из 3 гипотез, дозы и источники (КР 601_2), план мониторинга`;
  }
  return DIFFERENTIAL_TEXT;
}

function sseChunks(text) {
  const size = 160;
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);

  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/health")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", mock: true }));
    return;
  }
  if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        object: "list",
        data: [{ id: MODEL_ID, object: "model", owned_by: "sppvr-mock", created: Math.floor(Date.now() / 1000) }],
      }),
    );
    return;
  }
  if (req.method === "POST" && /\/chat\/completions\/?$/.test(url.pathname)) {
    let body = "";
    for await (const chunk of req) body += chunk;
    let parsed = {};
    try {
      parsed = JSON.parse(body || "{}");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid JSON" } }));
      return;
    }
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const systemPrompt = messages.find((m) => m.role === "system")?.content ?? "";
    const content = pickAnswer(String(systemPrompt));
    console.log(
      `[mock-llama] ${new Date().toISOString()} chat/completions: system=${String(systemPrompt).slice(0, 60).replace(/\n/g, " ")}… → ${content.length} симв.`,
    );

    if (parsed.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl-mock-${Date.now()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: MODEL_ID,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        }),
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const id = `chatcmpl-mock-${Date.now()}`;
    for (const piece of sseChunks(content)) {
      const payload = {
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
        choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (DELAY_MS > 0) await new Promise((r) => setTimeout(r, DELAY_MS));
    }
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: `unknown endpoint ${req.method} ${url.pathname}` } }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[mock-llama] OpenAI-compatible mock на http://127.0.0.1:${PORT}/v1 (модель: ${MODEL_ID})`);
  console.log("[mock-llama] ВНИМАНИЕ: ответы заготовлены — только для QA/демо, не для клиники.");
});

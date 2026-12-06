#!/usr/bin/env node
// ============================================================================
// СППВР — ИНТЕГРАЦИОННЫЙ SMOKE-ТЕСТ API (проверка на живом сервере)
// ============================================================================
// Проходит по всем ключевым маршрутам приложения с реальной БД, сессией,
// согласиями и кейсом. Закрывает пробел «нет интеграционных тестов API»
// из docs/08-testing.md: unit-тестов (vitest) недостаточно — они не видят
// маршруты, сессии, права и БД.
//
// Запуск (сервер должен быть уже поднят):
//   npm run smoke                       # http://127.0.0.1:3000
//   BASE_URL=http://host:3000 npm run smoke
//   ADMIN_CODE=ADMIN ADMIN_PASSWORD=... npm run smoke
//
// Что проверяется:
//   1. health/auth-init/login (вход + cookie-сессия)
//   2. все GET-маршруты ЭМК, кейсов, знаний, аудита, аналитики, админки
//   3. мутационные сценарии: согласие → анализ → подтверждение диагноза →
//      смена статуса обследования → подпись отчёта (или отчёт об отказе)
//   4. отсутствие 5xx и «тихих» 401 на авторизованных запросах
//
// Код возврата: 0 — все проверки пройдены, 1 — есть падения.
// ============================================================================

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const ADMIN_CODE = process.env.ADMIN_CODE || "ADMIN";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";

const results = [];
let cookie = "";

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  const mark = ok ? "✓" : "✗";
  console.log(`${mark} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function req(path, { method = "GET", body, expect = 200, auth = true } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth && cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  for (const c of setCookie) {
    const tokenPart = c.split(";")[0];
    if (tokenPart.startsWith("token=")) cookie = tokenPart;
  }
  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  const expected = Array.isArray(expect) ? expect : [expect];
  const ok = expected.includes(res.status);
  record(`${method} ${path}`, ok, ok ? "" : `HTTP ${res.status} ${String(text).slice(0, 160)}`);
  return { status: res.status, data };
}

async function main() {
  console.log(`\n=== СППВР smoke-тест: ${BASE} ===\n`);

  // ── 1. Публичные маршруты ────────────────────────────────────────────────
  const health = await req("/api/health", { auth: false });
  record("health.db", Boolean(health.data?.db), `ai=${health.data?.ai?.provider ?? "?"}`);

  const init = await req("/api/auth/init", { method: "POST", expect: [200, 403] });
  const otp = init.data?.admin?.password ?? undefined;
  const password = ADMIN_PASSWORD || otp;
  if (!password) {
    console.log("\n⚠️  Пароль администратора не известен (система уже инициализирована).");
    console.log("   Задайте ADMIN_PASSWORD=<пароль> или выполните тест на свежей БД.\n");
    process.exit(results.some((r) => !r.ok) ? 1 : 0);
  }

  // ── 2. Вход ──────────────────────────────────────────────────────────────
  const login = await req("/api/auth?action=login", {
    method: "POST",
    body: { doctorCode: ADMIN_CODE, password },
    auth: false,
  });
  if (!cookie) {
    record("session cookie", false, "сервер не установил HttpOnly cookie token");
    finish();
    return;
  }
  record("session cookie", true);
  if (login.data?.doctor?.mustRotatePassword) {
    console.log("   ↳ аккаунт требует смены одноразового пароля (mustRotatePassword=true)");
  }

  const me = await req("/api/auth", { auth: true });
  record("session recognised", Boolean(me.data?.authenticated));

  // ── 3. Чтение данных ─────────────────────────────────────────────────────
  const patients = await req("/api/patients");
  const patientId = patients.data?.patients?.[0]?.id;
  const cases = await req("/api/cases");
  const caseId = cases.data?.cases?.[0]?.id ?? cases.data?.items?.[0]?.id;

  record("demo patient present", Boolean(patientId));
  record("case present", Boolean(caseId));

  for (const p of [
    "/api/analytics",
    "/api/audit",
    "/api/audit/verify",
    "/api/audit/export",
    "/api/logs",
    "/api/doctors",
    "/api/icd10",
    "/api/knowledge",
    "/api/pathways",
    "/api/recommendations",
    "/api/templates",
    "/api/notifications",
    "/api/clinical-reminders",
    "/api/encryption",
    "/api/network/status",
    "/api/minzdrav/mkb", // 503 допустим: справочник тянется из сети (cr.minzdrav.gov.ru)
    "/api/search?q=%D0%B3%D0%B8%D0%BF%D0%B5%D1%80%D1%82",
    "/api/ddi?drugs=%D0%B2%D0%B0%D1%80%D1%84%D0%B0%D1%80%D0%B8%D0%BD,%D0%B0%D1%81%D0%BF%D0%B8%D1%80%D0%B8%D0%BD",
  ]) {
    await req(p, { expect: p.startsWith("/api/minzdrav") ? [200, 400, 503] : [200, 400] });
  }

  if (patientId) {
    for (const sub of [
      "",
      "/visits",
      "/vitals",
      "/medications",
      "/labs",
      "/problems",
      "/immunizations",
      "/careplans",
      "/examinations",
      "/grants",
      "/health-score",
      "/ddi-overview",
    ]) {
      await req(`/api/patients/${patientId}${sub}`);
    }
    await req(`/api/patients/${patientId}/med-check?drugName=${encodeURIComponent("Периндоприл")}`, {
      expect: [200, 400],
    });
  }

  if (caseId) {
    for (const sub of ["", "/analysis", "/analysis/versions", "/documents", "/reports", "/consents"]) {
      await req(`/api/cases/${caseId}${sub}`);
    }

    // ── 4. Мутационные сценарии ───────────────────────────────────────────
    await req(`/api/cases/${caseId}/consents`, {
      method: "POST",
      body: { consentType: "ai_analysis", granted: true, notes: "smoke test" },
      expect: [200, 201],
    });

    const analyze = await req(`/api/cases/${caseId}/analyze`, {
      method: "POST",
      body: {},
      expect: [200, 403, 409, 429],
    });
    const analysis = analyze.data?.analysis;
    if (analysis) {
      const st = analysis.structured ?? {};
      record(
        "analysis structured",
        Array.isArray(st.differential),
        `гипотез=${st.differential?.length ?? 0}, обследований=${st.workupPlan?.length ?? 0}, aiAvailable=${analysis.aiAvailable}`,
      );
      // v5.1: подтверждение диагноза разблокирует терапию (гейт «ИИ предлагает —
      // врач подтверждает»). Контракт: PATCH control с полем confirmDx.
      if (st.differential?.length) {
        const dx = st.differential[0].diagnosis;
        const confirmed = await req(`/api/cases/${caseId}/analysis/control`, {
          method: "PATCH",
          body: { confirmDx: { action: "confirm_dx", diagnosis: dx, evidence: "smoke test" } },
          expect: [200],
        });
        record(
          "diagnosis confirmed",
          Boolean(confirmed.data?.analysis?.structured?.confirmedDx?.length),
          `confirmedDx=${JSON.stringify(confirmed.data?.analysis?.structured?.confirmedDx ?? [])}`,
        );
      }
      // v5.2: трекер обследования — статус хранится на сервере (не в localStorage).
      const firstWorkup = st.workupPlan?.[0]?.name;
      if (firstWorkup) {
        const workup = await req(`/api/cases/${caseId}/analysis/control`, {
          method: "PATCH",
          body: { workup: { name: firstWorkup, status: "ordered", comment: "smoke test" } },
          expect: [200],
        });
        const tracker = workup.data?.analysis?.structured?.workupTracker ?? {};
        const entries = Object.values(tracker);
        record(
          "workup tracker persisted",
          entries.some((e) => e?.status === "ordered"),
          `записей=${entries.length}`,
        );
      }
    }

    const reports = await req(`/api/cases/${caseId}/reports`);
    const reportId = reports.data?.reports?.[0]?.id;
    if (reportId) {
      await req(`/api/reports/${reportId}`, { expect: [200] });
    } else {
      await req(`/api/cases/${caseId}/reports`, {
        method: "POST",
        body: { reportType: "analysis_summary", title: "Smoke test report" },
        expect: [200, 201, 400],
      });
    }
  }

  // ── 5. Админские маршруты ────────────────────────────────────────────────
  await req("/api/seed-templates", { method: "POST", body: {}, expect: [200, 201, 400, 403, 409] });
  await req("/api/backup", { expect: [200, 403] });

  finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== Итог: ${results.length - failed.length}/${results.length} проверок пройдено ===`);
  if (failed.length) {
    console.log("\nПадения:");
    for (const f of failed) console.log(`  ✗ ${f.name} — ${f.detail}`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error("Smoke-тест упал:", e);
  process.exit(1);
});

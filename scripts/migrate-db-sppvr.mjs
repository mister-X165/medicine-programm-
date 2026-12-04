#!/usr/bin/env node
// СППВР v2.1 — миграция БД на изолированную схему (sppvr_* имена таблиц)
// ============================================================================
// Проблема: до v2.1 таблицы СППВР имели «общие» имена (doctors, cases,
// patients, visits…), а файл БД назывался db/custom.db. Такие имена
// конфликтуют с другими Prisma-приложениями на том же ПК: совпадение имён
// таблиц при случайном использовании общего файла, путаница при копировании
// .env между проектами, «drift» в prisma db push/introspect (prisma db push
// диффит файл целиком и удаляет таблицы, отсутствующие в схеме).
//
// Что делает скрипт (идемпотентно — можно запускать повторно):
//   1. Находит текущий файл БД (.env DATABASE_URL или db/custom.db).
//   2. Если файл называется custom.db, а db/sppvr-cdss.db ещё нет —
//      копирует данные в db/sppvr-cdss.db (старый файл остаётся как бэкап).
//   3. В целевом файле переименовывает все легаси-таблицы: X → sppvr_X
//      (ALTER TABLE ... RENAME TO; SQLite обновляет FK-ссылки автоматически).
//      Таблицы, уже имеющие префикс, не трогает.
//
// Запуск:        bun run db:migrate-sppvr  (или: bun scripts/migrate-db-sppvr.mjs)
// После него:    bun run db:generate       (клиент Prisma узнаёт новые имена таблиц)
//                bun run db:push           (синхронизация индексов/схемы)
//                и .env: DATABASE_URL=file:../db/sppvr-cdss.db?connection_limit=1
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRISMA_DIR = path.join(ROOT, "prisma");

/** Полный список легаси-имён таблиц (v2.0) → новые имена получают префикс sppvr_. */
const LEGACY_TABLES = [
  "doctors",
  "cases",
  "documents",
  "analysis_results",
  "analysis_versions",
  "reports",
  "report_signatures",
  "clinical_recommendations",
  "knowledge_documents",
  "icd10_codes",
  "drug_interactions",
  "ddi_online_cache",
  "clinical_pathways",
  "audit_logs",
  "consents",
  "system_logs",
  "case_shares",
  "notifications",
  "report_templates",
  "patients",
  "doctor_key_material",
  "patient_access_grants",
  "visits",
  "vital_signs",
  "medications",
  "immunizations",
  "lab_results",
  "problems",
  "care_plans",
  "examinations",
  "minzdrav_cache",
];

const PREFIX = "sppvr_";

// --- Драйвер SQLite: bun:sqlite (основной, проект на Bun) → node:sqlite ------
async function openDatabase(file) {
  try {
    // bun:sqlite — синхронный API, есть в рантайме Bun
    const { Database } = await import("bun:sqlite");
    const db = new Database(file);
    return {
      listTables: () =>
        db.query("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
      exec: (sql) => db.run(sql),
      close: () => db.close(),
      driver: "bun:sqlite",
    };
  } catch {
    // node:sqlite — Node.js >= 22.5 (в 22.x нужен флаг --experimental-sqlite)
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(file);
      return {
        listTables: () =>
          db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
        exec: (sql) => db.exec(sql),
        close: () => db.close(),
        driver: "node:sqlite",
      };
    } catch {
      console.error(
        "[sppvr-db] Не найден ни bun:sqlite, ни node:sqlite.\n" +
          "Запустите скрипт через Bun:  bun scripts/migrate-db-sppvr.mjs\n" +
          "(Bun — штатный рантайм СППВР, см. README «Требования».)",
      );
      process.exit(1);
    }
  }
}

/** Прочитать DATABASE_URL из .env (если есть). */
function readEnvDatabaseUrl() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return null;
  const raw = fs.readFileSync(envPath, "utf8");
  const m = raw.match(/^\s*DATABASE_URL\s*=\s*(.+)\s*$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : null;
}

/** file:../db/custom.db → абсолютный путь (относительно prisma/). */
function resolveDbUrl(url) {
  let u = url;
  const q = u.indexOf("?");
  if (q >= 0) u = u.slice(0, q);
  if (!u.startsWith("file:")) return null;
  let p = u.slice("file:".length);
  const abs = path.isAbsolute(p);
  p = p.replace(/\\/g, "/");
  return abs ? p : path.resolve(PRISMA_DIR, p);
}

async function main() {
  console.log("[sppvr-db] Миграция БД на изолированную схему (префикс " + PREFIX + ")");

  const envUrl = readEnvDatabaseUrl();
  const legacyDefault = path.join(ROOT, "db", "custom.db");
  const newDefault = path.join(ROOT, "db", "sppvr-cdss.db");

  let targetFile;
  if (envUrl) {
    targetFile = resolveDbUrl(envUrl) ?? newDefault;
  } else {
    targetFile = legacyDefault;
  }

  // Выбор целевого файла:
  //  • если текущий файл — custom.db (generic-имя), а нового ещё нет →
  //    копируем в sppvr-cdss.db и работаем с новым (старый остаётся бэкапом);
  //  • если новый файл уже существует → работаем с ним;
  //  • иначе (уже уникальное имя) → работаем с текущим.
  if (path.resolve(targetFile) === path.resolve(legacyDefault)) {
    if (fs.existsSync(newDefault)) {
      console.log("[sppvr-db] Найден уже существующий db/sppvr-cdss.db — работаю с ним.");
      targetFile = newDefault;
    } else if (fs.existsSync(legacyDefault)) {
      fs.copyFileSync(legacyDefault, newDefault);
      console.log("[sppvr-db] Данные скопированы: db/custom.db → db/sppvr-cdss.db");
      console.log("[sppvr-db] Старый файл оставлен как резервная копия — удалите вручную после проверки.");
      targetFile = newDefault;
    } else {
      console.log("[sppvr-db] Файлов БД не найдено (ни custom.db, ни sppvr-cdss.db).");
      console.log("[sppvr-db] Нечего мигрировать: новая БД будет создана через bun run db:push.");
      return;
    }
  }

  if (!fs.existsSync(targetFile)) {
    console.log("[sppvr-db] Файл БД не найден: " + targetFile);
    console.log("[sppvr-db] Нечего мигрировать: новая БД будет создана через bun run db:push.");
    return;
  }

  const adapter = await openDatabase(targetFile);
  console.log("[sppvr-db] Открыт файл: " + targetFile + " (драйвер: " + adapter.driver + ")");

  adapter.exec("PRAGMA foreign_keys=OFF;");
  const existing = new Set(adapter.listTables());

  let renamed = 0;
  let already = 0;
  let missing = 0;

  for (const t of LEGACY_TABLES) {
    const newName = PREFIX + t;
    if (!existing.has(t)) {
      if (existing.has(newName)) already++;
      else missing++;
      continue;
    }
    if (existing.has(newName)) {
      console.warn(
        "[sppvr-db] ВНИМАНИЕ: существуют обе таблицы «" + t + "» и «" + newName + "»." +
          " Переименование пропущено — разберите конфликт вручную (сравните содержимое и удалите лишнюю).",
      );
      continue;
    }
    adapter.exec('ALTER TABLE "' + t + '" RENAME TO "' + newName + '";');
    renamed++;
    console.log("[sppvr-db]   " + t + " → " + newName);
  }

  adapter.exec("PRAGMA foreign_keys=ON;");
  adapter.close();

  console.log(
    "[sppvr-db] Готово: переименовано " + renamed +
      ", уже с префиксом " + already +
      ", отсутствуют (создаст db:push) " + missing,
  );

  // Напоминание про .env, если он всё ещё указывает на старый файл
  if (path.resolve(targetFile) === path.resolve(newDefault) && envUrl && !envUrl.includes("sppvr-cdss.db")) {
    console.log("[sppvr-db] ВАЖНО: обновите .env → DATABASE_URL=file:../db/sppvr-cdss.db?connection_limit=1");
  }
  console.log("[sppvr-db] Далее: bun run db:generate  →  bun run db:push  →  перезапуск приложения.");
}

await main();

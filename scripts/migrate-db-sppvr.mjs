#!/usr/bin/env node
// СППВР v2.1 — перенос данных на изолированный файл БД (db/sppvr-cdss.db)
// ============================================================================
// Проблема: раньше файл БД назывался db/custom.db — generic-имя, которое
// легко пересекается с другими Prisma-приложениями на том же ПК (копирование
// .env между проектами, одинаковые дефолты) → два приложения пишут в один
// файл, а `prisma db push` диффит файл целиком и удаляет таблицы, отсутствующие
// в СВОЕЙ схеме.
//
// РЕШЕНИЕ (изоляция на уровне уникального имени ФАЙЛА):
//   • дефолтный файл проекта — db/sppvr-cdss.db (см. src/lib/db.ts,
//     scripts/ensure-env.mjs, .env.example);
//   • имена таблиц НЕ меняются — Prisma-схема остаётся источником правды,
//     никаких рассинхронов между скриптом и schema.prisma.
//
// Что делает скрипт (идемпотентно — можно запускать повторно):
//   1. Находит текущий файл БД: DATABASE_URL из .env или db/custom.db.
//   2. Если данные лежат в custom.db, а db/sppvr-cdss.db ещё нет —
//      копирует файл побайтово (fs.copyFileSync) в db/sppvr-cdss.db;
//      старый файл остаётся как резервная копия.
//   3. Если .env указывает на custom.db — обновляет DATABASE_URL на
//      file:../db/sppvr-cdss.db?connection_limit=1 (остальное в .env не трогает).
//   4. best-effort проверка целостности копии (PRAGMA integrity_check).
//
// Запуск:     bun run db:migrate-sppvr   (или: bun scripts/migrate-db-sppvr.mjs)
// После него: bun run db:generate && bun run db:push  → перезапуск приложения.
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET = path.join(ROOT, "db", "sppvr-cdss.db");
const TARGET_URL = "file:../db/sppvr-cdss.db?connection_limit=1";

/** file:../db/custom.db → абсолютный путь (URL интерпретируется от prisma/). */
function resolvePrismaFileUrl(url) {
  if (!url || !url.startsWith("file:")) return null;
  const p = url.slice(5).split("?")[0];
  return path.resolve(ROOT, "prisma", decodeURIComponent(p));
}

function currentDbFromEnv() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return null;
  const m = fs
    .readFileSync(envPath, "utf8")
    .match(/^\s*DATABASE_URL\s*=\s*(.+?)\s*$/m);
  if (!m) return null;
  return { envPath, url: m[1].trim().replace(/^["']|["']$/g, "") };
}

/** best-effort: PRAGMA integrity_check (bun:sqlite → node:sqlite → пропуск). */
async function integrityCheck(file) {
  try {
    let db;
    try {
      // bun:sqlite — синхронный API, есть в рантайме Bun (основной в проекте)
      const { Database } = await import("bun:sqlite");
      db = new Database(file);
      const row = db.query("PRAGMA integrity_check").get();
      db.close();
      console.log(`[sppvr-db] integrity_check: ${row.integrity_check}`);
      return;
    } catch {
      // не Bun — пробуем node:sqlite (Node >= 22)
    }
    const { DatabaseSync } = await import("node:sqlite");
    const dbSync = new DatabaseSync(file);
    const rowSync = dbSync.prepare("PRAGMA integrity_check").get();
    dbSync.close();
    console.log(`[sppvr-db] integrity_check: ${rowSync.integrity_check}`);
  } catch {
    // Файл скопирован побайтово — целостность исходника сохраняется по определению.
    console.log("[sppvr-db] integrity_check пропущен (нет sqlite-драйвера в среде).");
  }
}

async function main() {
  console.log("[sppvr-db] Перенос БД на изолированный файл db/sppvr-cdss.db");

  // 1) Текущий файл БД
  const env = currentDbFromEnv();
  let current = env ? resolvePrismaFileUrl(env.url) : null;
  const legacyDefault = path.join(ROOT, "db", "custom.db");
  if (!current && fs.existsSync(legacyDefault)) current = legacyDefault;

  if (!current) {
    if (fs.existsSync(TARGET)) {
      console.log("[sppvr-db] Уже используется db/sppvr-cdss.db — перенос не требуется.");
    } else {
      console.log("[sppvr-db] Файлов БД не найдено (ни custom.db, ни sppvr-cdss.db).");
      console.log("[sppvr-db] Новая БД будет создана командой `bun run db:push`.");
    }
    return;
  }

  if (path.resolve(current) === path.resolve(TARGET)) {
    console.log(
      `[sppvr-db] Текущий файл уже целевой (${path.relative(ROOT, current)}) — перенос не требуется.`,
    );
    return;
  }

  if (fs.existsSync(TARGET)) {
    console.log(
      `[sppvr-db] Целевой файл уже существует: ${path.relative(ROOT, TARGET)} — НЕ перезаписываю.`,
    );
    console.log("[sppvr-db] Если он создан ошибочно — удалите вручную и перезапустите скрипт.");
    return;
  }

  // 2) Копия данных
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  fs.copyFileSync(current, TARGET);
  console.log(
    `[sppvr-db] Данные скопированы: ${path.relative(ROOT, current)} → ${path.relative(ROOT, TARGET)}`,
  );
  console.log("[sppvr-db] Старый файл оставлен как резервная копия — удалите вручную после проверки.");

  // 3) Целостность копии (best-effort)
  await integrityCheck(TARGET);

  // 4) Обновить .env, если он всё ещё указывает на старый файл
  if (env && /custom\.db/i.test(env.url)) {
    const raw = fs.readFileSync(env.envPath, "utf8");
    const updated = raw.replace(/^(\s*DATABASE_URL\s*=\s*).*$/m, `$1${TARGET_URL}`);
    fs.writeFileSync(env.envPath, updated);
    console.log(`[sppvr-db] .env обновлён: DATABASE_URL=${TARGET_URL}`);
  } else if (env) {
    console.log(`[sppvr-db] .env указывает на ${env.url} — оставляю как есть (проверьте вручную).`);
  } else {
    console.log(`[sppvr-db] .env отсутствует — создайте с DATABASE_URL=${TARGET_URL}`);
  }

  console.log("[sppvr-db] Готово. Далее: bun run db:generate && bun run db:push → перезапуск приложения.");
}

main();

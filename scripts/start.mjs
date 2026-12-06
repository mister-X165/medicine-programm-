#!/usr/bin/env node
// ============================================================================
// СППВР — production-лаунчер (npm start)
// ============================================================================
// Зачем нужен отдельный лаунчер (v0.3.0):
//   1. Next.js в режиме `output: "standalone"` НЕ читает `.env` из корня проекта —
//      серверу нужны переменные в process.env. Раньше это делал шелл
//      (`set -a && . ./.env`), что не работает в Windows и в Docker ENTRYPOINT.
//   2. Prisma резолвит относительный SQLite-путь (`file:../db/sppvr-cdss.db`)
//      от каталога schema.prisma, поэтому при запуске собранного сервера база
//      оказывалась в `.next/standalone/db`, а не в `<root>/db`. Из-за этого
//      пересборка могла «потерять» данные, а бэкапы смотрели не туда.
//      Здесь DATABASE_URL приводится к АБСОЛЮТНОМУ пути `<root>/db/<файл>`.
//   3. Ищет server.js в обоих раскладках: репозиторий (`.next/standalone/server.js`)
//      и Docker-образ (`/app/server.js`).
//
// Запуск:  npm start            (PORT/HOSTNAME можно переопределить)
// ============================================================================

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ─── 1. .env (не перетираем уже заданные переменные окружения) ──────────────
function loadEnvFile(path) {
  if (!existsSync(path)) return 0;
  let count = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
      count++;
    }
  }
  return count;
}

const loaded = loadEnvFile(resolve(ROOT, ".env"));

// ─── 2. DATABASE_URL → абсолютный путь к файлу БД в <root>/db ───────────────
function absolutizeDatabaseUrl(url) {
  if (!url || !url.startsWith("file:")) return url;
  const raw = url.slice("file:".length);
  const [pathPart, query] = raw.split("?");
  if (isAbsolute(pathPart)) return url;
  // `file:../db/x.db` (относительно prisma/) → `<root>/db/x.db`
  const resolved = resolve(ROOT, "prisma", pathPart);
  return `file:${resolved}${query ? `?${query}` : ""}`;
}

const before = process.env.DATABASE_URL;
process.env.DATABASE_URL = absolutizeDatabaseUrl(process.env.DATABASE_URL);

// ─── 3. Параметры сервера ──────────────────────────────────────────────────
process.env.NODE_ENV = process.env.NODE_ENV || "production";
process.env.PORT = process.env.PORT || "3000";
process.env.HOSTNAME = process.env.HOSTNAME || "0.0.0.0";

// ─── 4. Поиск server.js ────────────────────────────────────────────────────
const candidates = [
  resolve(ROOT, ".next/standalone/server.js"),
  resolve(ROOT, "server.js"),
];
const serverPath = candidates.find((p) => existsSync(p));
if (!serverPath) {
  console.error(
    "[start] server.js не найден. Сначала соберите приложение: npm run build",
  );
  process.exit(1);
}

console.log(`[start] корень: ${ROOT}`);
console.log(`[start] .env: загружено новых переменных — ${loaded}`);
if (before !== process.env.DATABASE_URL) {
  console.log(`[start] DATABASE_URL → ${process.env.DATABASE_URL}`);
}
console.log(`[start] server.js: ${serverPath}`);
console.log(`[start] http://${process.env.HOSTNAME}:${process.env.PORT}`);

// server.js запускается как точка входа (он сам поднимает HTTP-сервер).
await import(pathToFileURL(serverPath).href);

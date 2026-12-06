// Кросс-платформенный postbuild для `output: "standalone"`.
// Заменяет `cp -r` из старого npm-скрипта (не работает в Windows cmd/PowerShell,
// а целевая платформа проекта — рабочая станция врача под Windows).
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STANDALONE = resolve(ROOT, ".next/standalone");

if (!existsSync(STANDALONE)) {
  console.error('[postbuild] .next/standalone отсутствует — включён ли output: "standalone" в next.config.ts?');
  process.exit(1);
}

mkdirSync(resolve(STANDALONE, ".next"), { recursive: true });
cpSync(resolve(ROOT, ".next/static"), resolve(STANDALONE, ".next/static"), { recursive: true });
cpSync(resolve(ROOT, "public"), resolve(STANDALONE, "public"), { recursive: true });

// Prisma: схема, движок и каталог для SQLite должны лежать рядом с сервером.
if (existsSync(resolve(ROOT, "prisma"))) {
  cpSync(resolve(ROOT, "prisma"), resolve(STANDALONE, "prisma"), { recursive: true });
}
// БД копируется ТОЛЬКО если в standalone ещё нет файла базы: иначе пересборка
// затёрла бы рабочие данные инсталляции (регрессия, пойманная при проверке
// запуска standalone-сервера).
const dbSrc = resolve(ROOT, "db");
const dbDest = resolve(STANDALONE, "db");
mkdirSync(dbDest, { recursive: true });
const destHasDb = existsSync(dbDest) && readdirSync(dbDest).some((f) => f.endsWith(".db"));
if (existsSync(dbSrc) && !destHasDb) {
  cpSync(dbSrc, dbDest, { recursive: true });
  console.log("[postbuild] db: скопирована стартовая база");
} else if (destHasDb) {
  console.log("[postbuild] db: рабочий файл БД уже есть — не перезаписываю");
}
if (existsSync(resolve(ROOT, "node_modules/.prisma"))) {
  cpSync(resolve(ROOT, "node_modules/.prisma"), resolve(STANDALONE, "node_modules/.prisma"), { recursive: true });
}
if (existsSync(resolve(ROOT, "node_modules/@prisma"))) {
  cpSync(resolve(ROOT, "node_modules/@prisma"), resolve(STANDALONE, "node_modules/@prisma"), { recursive: true });
}

console.log("[postbuild] standalone-сборка укомплектована: static, public, prisma, db");

// Диагностика БД: счётчики сущностей и состояние демо-кейса.
// Запуск: node scripts/check-db.mjs
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const counts = {
  doctors: await prisma.doctor.count(),
  cases: await prisma.case.count(),
  analyses: await prisma.analysisResult.count(),
  patients: await prisma.patient.count(),
};
console.log(JSON.stringify(counts));

const c = await prisma.case.findFirst({ include: { analysis: true, doctor: true } });
if (c) {
  console.log(
    JSON.stringify({
      id: c.id,
      code: c.caseCode,
      status: c.status,
      hasAnalysis: !!c.analysis,
      doctor: c.doctor?.fullName,
      structured: c.analysis?.structured?.slice(0, 200),
    }),
  );
}
await prisma.$disconnect();

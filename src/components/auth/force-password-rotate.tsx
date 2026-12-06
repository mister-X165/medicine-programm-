"use client";

// ============================================================================
// v5.3 — БЛОКИРУЮЩАЯ СМЕНА ПАРОЛЯ ПРИ ПЕРВОМ ВХОДЕ
// ============================================================================
// Администратор получает ОДНОРАЗОВЫЙ пароль при инициализации системы
// (POST /api/auth/init). Раньше он оставался действующим бессрочно — флаг
// mustRotate существовал только как текст в ответе API, и документация
// («смена пароля при первом входе») не выполнялась. Теперь:
//   • сервер помечает аккаунт mustRotatePassword=true при выдаче
//     одноразового пароля;
//   • диалог смены пароля открывается сразу после входа и НЕ закрывается
//     (ни Esc, ни клик вне окна, ни крестик) до успешной смены;
//   • после смены флаг снимается на сервере и в клиентском профиле.
// ============================================================================

import * as React from "react";
import { useAppStore } from "@/lib/store";
import { ChangePasswordDialog } from "./change-password-dialog";

export function ForcePasswordRotate() {
  const currentDoctor = useAppStore((s) => s.currentDoctor);
  const forced = currentDoctor?.mustRotatePassword === true;

  if (!forced) return null;

  return <ChangePasswordDialog open onOpenChange={() => {}} forced />;
}

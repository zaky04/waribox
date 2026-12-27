import { todayISO, type FlockView } from "@gestion-boutique/core";

export type CareStatus = "done" | "late" | "today" | "tomorrow" | "planned";

export function careStatus(care: FlockView["care"][number]): CareStatus {
  if (care.doneDay) return "done";
  const today = todayISO();
  if (care.dueDay < today) return "late";
  if (care.dueDay === today) return "today";
  return Date.parse(care.dueDay) - Date.parse(today) === 86_400_000 ? "tomorrow" : "planned";
}

export const frDay = (day: string) => day.split("-").reverse().join("/");

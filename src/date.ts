export interface DayContext {
  todayStr?: string | null;
  startOfNextDayDiffMs?: number | null;
}

export interface TaskScheduleInput {
  dueWithTime?: number | null;
  plannedAt?: number | null;
  dueDay?: string | null;
}

export interface TaskSchedule {
  date: string | null;
  time: string | null;
}

const dayContext: { todayStr: string | null; startOfNextDayDiffMs: number } = {
  todayStr: null,
  startOfNextDayDiffMs: 0,
};

export function setDayContext(ctx: DayContext | null | undefined): void {
  if (ctx && typeof ctx === "object") {
    dayContext.todayStr = ctx.todayStr || null;
    dayContext.startOfNextDayDiffMs = Number(ctx.startOfNextDayDiffMs) || 0;
  }
}

export async function refreshDayContext(
  pluginAPI: Partial<PluginAPI> | null | undefined,
): Promise<DayContext | null> {
  if (pluginAPI && typeof pluginAPI.getDayContext === "function") {
    try {
      const ctx = await pluginAPI.getDayContext();
      setDayContext(ctx);
      return ctx;
    } catch {}
  }
  return null;
}

export function formatLocalDateStr(
  msOrDate: number | Date = new Date(),
  applyDayOffset = false,
): string {
  const rawMs = typeof msOrDate === "number" ? msOrDate : msOrDate.getTime();
  const adjustedMs = applyDayOffset
    ? rawMs - (dayContext.startOfNextDayDiffMs || 0)
    : rawMs;
  const d = new Date(adjustedMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function getLocalTodayStr(): string {
  if (dayContext.todayStr) return dayContext.todayStr;
  return formatLocalDateStr(Date.now(), true);
}

export function getLocalDateLabel(): string {
  const today = getLocalTodayStr();
  const [y, m, d] = today.split("-").map(Number);
  const dow =
    y && m && d ? (WEEKDAYS[new Date(y, m - 1, d).getDay()] ?? "") : "";
  return dow ? `${dow} ${today}` : today;
}

export function isValidCalendarDate(dateStr: string): boolean {
  if (typeof dateStr !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return false;
  const year = Number.parseInt(match[1] ?? "", 10);
  const month = Number.parseInt(match[2] ?? "", 10);
  const day = Number.parseInt(match[3] ?? "", 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCFullYear(year, month - 1, day);
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export function isValidTimeHHMM(timeStr: string): boolean {
  if (typeof timeStr !== "string") return false;
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeStr.trim());
  if (!match) return false;
  const hour = Number.parseInt(match[1] ?? "", 10);
  const min = Number.parseInt(match[2] ?? "", 10);
  return hour >= 0 && hour <= 23 && min >= 0 && min <= 59;
}

export function parsePlannedTime(
  plannedAt: number | string | null | undefined,
  dueDay?: string | null,
  plannedTime?: string | null,
): number | null {
  if (typeof plannedAt === "number") return plannedAt;
  if (typeof plannedAt === "string") {
    const p = Date.parse(plannedAt);
    if (!Number.isNaN(p)) return p;
  }
  const targetDay = dueDay || (plannedTime ? getLocalTodayStr() : null);
  if (targetDay && plannedTime) {
    const trimmedDay = targetDay.trim();
    const trimmedTime = plannedTime.trim();
    const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmedDay);
    const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(trimmedTime);
    if (
      dayMatch &&
      timeMatch &&
      isValidCalendarDate(trimmedDay) &&
      isValidTimeHHMM(trimmedTime)
    ) {
      const year = Number.parseInt(dayMatch[1] ?? "", 10);
      const month = Number.parseInt(dayMatch[2] ?? "", 10);
      const day = Number.parseInt(dayMatch[3] ?? "", 10);
      const hour = Number.parseInt(timeMatch[1] ?? "", 10);
      const min = Number.parseInt(timeMatch[2] ?? "", 10);
      const d = new Date(year, month - 1, day, hour, min, 0);
      d.setFullYear(year, month - 1, day);
      if (
        d.getFullYear() === year &&
        d.getMonth() === month - 1 &&
        d.getDate() === day
      ) {
        return d.getTime();
      }
    }
  }
  return null;
}

export function formatTaskSchedule(t: TaskScheduleInput): TaskSchedule {
  const ms = t.dueWithTime ?? t.plannedAt;
  if (typeof ms === "number" && Number.isFinite(ms)) {
    const d = new Date(ms);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const hours = String(d.getHours()).padStart(2, "0");
    const mins = String(d.getMinutes()).padStart(2, "0");
    return {
      date: `${year}-${month}-${day}`,
      time: `${hours}:${mins}`,
    };
  }
  if (t.dueDay) {
    return { date: t.dueDay, time: null };
  }
  return { date: null, time: null };
}

export function formatDateTimeStr(
  ms: number | null | undefined,
): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const s = formatTaskSchedule({ dueWithTime: ms });
  return s.date && s.time ? `${s.date} ${s.time}` : s.date;
}

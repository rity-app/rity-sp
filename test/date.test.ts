import assert from "node:assert";
import { test } from "vite-plus/test";
import {
  formatLocalDateStr,
  formatTaskSchedule,
  getLocalTodayStr,
  isValidCalendarDate,
  isValidTimeHHMM,
  parsePlannedTime,
  setDayContext,
} from "../src/date.ts";
import { validateToolArgs } from "../src/tools/validation.ts";

test("parsePlannedTime parses due_day and planned_time to timestamp", () => {
  const ms = parsePlannedTime(null, "2026-10-15", "14:30");
  assert.ok(ms !== null);
  const d = new Date(ms);
  assert.strictEqual(d.getFullYear(), 2026);
  assert.strictEqual(d.getMonth(), 9);
  assert.strictEqual(d.getDate(), 15);
  assert.strictEqual(d.getHours(), 14);
  assert.strictEqual(d.getMinutes(), 30);
});

test("parsePlannedTime falls back to local today if due_day is omitted but planned_time is present", () => {
  const ms = parsePlannedTime(null, null, "20:00");
  assert.ok(ms !== null);
  const d = new Date(ms);
  assert.strictEqual(d.getHours(), 20);
  assert.strictEqual(d.getMinutes(), 0);
});

test("parsePlannedTime passes through numeric timestamps directly", () => {
  const ts = 1776260000000;
  assert.strictEqual(parsePlannedTime(ts, null, null), ts);
});

test("formatTaskSchedule extracts formatted date and time", () => {
  const task = { dueWithTime: new Date(2026, 9, 15, 9, 5).getTime() };
  const s = formatTaskSchedule(task);
  assert.strictEqual(s.date, "2026-10-15");
  assert.strictEqual(s.time, "09:05");
});

test("formatTaskSchedule handles unscheduled tasks cleanly", () => {
  const s = formatTaskSchedule({});
  assert.strictEqual(s.date, null);
  assert.strictEqual(s.time, null);
});

test("setDayContext and getLocalTodayStr honor logical day rollover", () => {
  setDayContext({ todayStr: "2026-11-20", startOfNextDayDiffMs: 14400000 });
  assert.strictEqual(getLocalTodayStr(), "2026-11-20");

  // Reset back to system default
  setDayContext({ todayStr: null, startOfNextDayDiffMs: 0 });
  const actualToday = formatLocalDateStr(Date.now(), false);
  assert.strictEqual(getLocalTodayStr(), actualToday);
});

test("formatLocalDateStr respects startOfNextDayDiffMs", () => {
  setDayContext({ todayStr: null, startOfNextDayDiffMs: 4 * 3600 * 1000 });
  // 2026-10-15 at 02:00:00 local time
  const earlyMorning = new Date(2026, 9, 15, 2, 0, 0).getTime();
  const adjusted = formatLocalDateStr(earlyMorning, true);
  // Subtracting 4 hours places logical day on 2026-10-14
  assert.strictEqual(adjusted, "2026-10-14");
  setDayContext({ todayStr: null, startOfNextDayDiffMs: 0 });
});

test("parsePlannedTime accepts single-digit hour matching PlanDiffCard", () => {
  const ms = parsePlannedTime(null, "2026-10-15", "9:30");
  assert.ok(ms !== null);
  const d = new Date(ms);
  assert.strictEqual(d.getFullYear(), 2026);
  assert.strictEqual(d.getMonth(), 9);
  assert.strictEqual(d.getDate(), 15);
  assert.strictEqual(d.getHours(), 9);
  assert.strictEqual(d.getMinutes(), 30);
});

test("isValidCalendarDate and isValidTimeHHMM enforce strict real dates and 24h times", () => {
  assert.strictEqual(isValidCalendarDate("2026-02-30"), false);
  assert.strictEqual(isValidCalendarDate("2026-13-01"), false);
  assert.strictEqual(isValidCalendarDate("2026-02-28"), true);
  assert.strictEqual(isValidCalendarDate("2024-02-29"), true);

  assert.strictEqual(isValidTimeHHMM("9:30"), true);
  assert.strictEqual(isValidTimeHHMM("00:00"), true);
  assert.strictEqual(isValidTimeHHMM("23:59"), true);
  assert.strictEqual(isValidTimeHHMM("25:99"), false);
  assert.strictEqual(isValidTimeHHMM("12:60"), false);
});

test("validateToolArgs validates due_day and planned_time on create_task and update_task", () => {
  assert.strictEqual(
    validateToolArgs("create_task", {
      title: "Bad date",
      due_day: "2026-02-30",
    }).ok,
    false,
  );
  assert.strictEqual(
    validateToolArgs("create_task", {
      title: "Bad time",
      planned_time: "25:99",
    }).ok,
    false,
  );
  assert.strictEqual(
    validateToolArgs("update_task", {
      task_id: "t1",
      due_day: "2026-02-30",
    }).ok,
    false,
  );
  assert.strictEqual(
    validateToolArgs("update_task", {
      task_id: "t1",
      planned_time: "25:99",
    }).ok,
    false,
  );
  assert.strictEqual(
    validateToolArgs("update_task", {
      task_id: "t1",
      due_day: "",
      planned_time: "",
    }).ok,
    true,
  );
  assert.strictEqual(
    validateToolArgs("create_task", {
      title: "Morning review",
      due_day: "2026-02-28",
      planned_time: "9:30",
    }).ok,
    true,
  );
});

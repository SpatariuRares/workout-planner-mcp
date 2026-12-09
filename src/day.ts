import * as z from "zod/v4";
import { localDay } from "@app/services/history/TrainingHistory";

/** The local midnight of a YYYY-MM-DD day (an impossible day rolls over: check it with `DaySchema`) */
export function dateOf(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/**
 * A tool's day input, YYYY-MM-DD: a day that exists, so 2026-02-30 or
 * 2026-13-01 is refused instead of rolling over to another day.
 */
export const DaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((day) => localDay(dateOf(day)) === day, {
    error: (issue) => `${String(issue.input)} is not a day of the calendar`,
  })
  .describe("A day, YYYY-MM-DD");

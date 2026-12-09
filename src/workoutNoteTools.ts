import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  readSessionPlan,
  type SessionStep,
} from "@app/features/session/business/sessionPlan";
import { timerRunSeconds } from "@app/features/timer/business/timerRunSeconds";
import { localDay, TrainingHistory } from "@app/services/history/TrainingHistory";
import type { WorkoutChartsSettings } from "@app/types/WorkoutLogData";
import { readLog, withVault, type OpenVault } from "./WorkoutDataServer";
import { findWorkoutNote } from "./workoutNotes";
import { DaySchema, dateOf } from "./day";

const WorkoutInput = z
  .string()
  .min(1)
  .describe("Workout note: its name, or its vault path (with or without .md)");

const StepSchema = z.object({
  exercise: z.string().describe("The exercise, or a superset's exercises joined with ' + '"),
  exercises: z.array(z.string()).optional().describe("A superset's exercises, in order"),
  block: z.string().optional().describe("Id of the step's workout-sets block"),
  sets: z.number().optional().describe("Planned working sets (rounds for a superset)"),
  warmups: z.number().optional().describe("Planned warm-up sets, besides the working sets"),
  restBetween: z.number().optional().describe("Seconds between a superset's exercises"),
  protocol: z.string().optional().describe("The step's protocol (superset, drop_set, ...)"),
  targetReps: z.number().optional(),
  targetWeight: z.number().optional().describe("In the settings unit"),
  rest: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe(
      "The rest timer after each set (or round), as a workout-timer block's parameters; {} = the default preset; absent = no rest",
    ),
  restSeconds: z.number().optional().describe("How long that rest runs"),
});

const SessionPlanOutput = z.object({
  workout: z.string().describe("The note's name"),
  path: z.string().describe("The note's vault path"),
  steps: z.array(StepSchema).describe("In note order"),
});

const CurrentWeekOutput = z.object({
  workout: z.string().describe("The note's name, the workout its sets are logged under"),
  path: z.string().describe("The note's vault path"),
  day: z.string().describe("The day the week is counted for (YYYY-MM-DD)"),
  week: z
    .number()
    .describe("Program week: calendar weeks the workout was trained before this one, plus this one"),
});

/** `session_plan` and `current_week`: what a workout note plans, and the program week */
export function registerWorkoutNoteTools(server: McpServer, open: OpenVault): void {
  server.registerTool(
    "session_plan",
    {
      title: "Plan of a workout note",
      description:
        "The plan a Workout Planner workout note describes, as the plugin's session reads it: one step per exercise " +
        "(or superset) in note order, with planned sets and warm-ups, targets, rest and protocol.",
      inputSchema: z.object({ workout: WorkoutInput }),
      outputSchema: SessionPlanOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ workout }) =>
      withVault(open, async (vault) => {
        const note = await findWorkoutNote(vault.notes, workout);
        const steps = readSessionPlan(note.content).map((step) =>
          toStep(step, vault.settings),
        );
        return {
          content: [{ type: "text", text: summarizePlan(note.name, steps) }],
          structuredContent: { workout: note.name, path: note.path, steps },
        };
      }),
  );

  server.registerTool(
    "current_week",
    {
      title: "Program week of a workout",
      description:
        "The program week a workout note is in, as its sets block and session card show it: the calendar weeks " +
        "(Monday to Sunday) the workout was trained before this one, plus this one.",
      inputSchema: z.object({
        workout: WorkoutInput,
        day: DaySchema
          .optional()
          .describe("The day to count the week for (YYYY-MM-DD); today when absent"),
      }),
      outputSchema: CurrentWeekOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ workout, day }) =>
      withVault(open, async (vault) => {
        const note = await findWorkoutNote(vault.notes, workout);
        const today = day ? dateOf(day) : new Date();
        const week = new TrainingHistory(await readLog(vault)).programWeek(note.name, today);
        return {
          content: [{ type: "text", text: `${note.name}: week ${week}` }],
          structuredContent: { workout: note.name, path: note.path, day: localDay(today), week },
        };
      }),
  );
}

function toStep(
  step: SessionStep,
  settings: WorkoutChartsSettings,
): z.infer<typeof StepSchema> {
  return {
    exercise: step.exercise,
    exercises: step.exercises,
    block: step.block,
    sets: step.sets,
    warmups: step.warmups,
    restBetween: step.restBetween,
    protocol: step.protocol,
    targetReps: step.targetReps,
    targetWeight: step.targetWeight,
    rest: step.rest,
    restSeconds: step.rest ? timerRunSeconds(step.rest, settings) : undefined,
  };
}

function summarizePlan(workout: string, steps: z.infer<typeof StepSchema>[]): string {
  if (steps.length === 0) return `${workout} plans no exercises.`;
  const lines = steps.map((step, i) => {
    const sets = step.sets === undefined ? "" : ` × ${step.sets} sets`;
    const rest = step.restSeconds ? `, rest ${step.restSeconds}s` : "";
    return `${i + 1}. ${step.exercise}${sets}${rest}`;
  });
  return [`Plan of ${workout}:`, ...lines].join("\n");
}

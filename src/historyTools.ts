import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ExerciseLibrary } from "@app/services/exercise/ExerciseLibrary";
import {
  TrainingHistory,
  localDay,
  trainingDay,
  trendOf,
  weekStart,
} from "@app/services/history/TrainingHistory";
import type { WorkoutLogData } from "@app/types/WorkoutLogData";
import {
  SetSchema,
  WeightUnitSchema,
  readLog,
  setsOfPage,
  toSet,
  weightText,
  withVault,
  type OpenVault,
  type WorkoutVault,
} from "./WorkoutDataServer";
import {
  NameResolutionSchema,
  describeResolution,
  nameRequest,
  resolveExerciseName,
  type NameRequest,
  type NameStep,
} from "./resolveExerciseName";
import { runAsTaskWhen, type TaskStore } from "./tasks";
import { DaySchema, dateOf } from "./day";
import { normalizeExercise } from "@app/services/events/WorkoutEventTypes";
import { round2 } from "@app/utils/round2";
import { FormatUtils } from "@app/utils/FormatUtils";

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

const Day = DaySchema;

const ExerciseInput = z.string().min(1).describe("Exercise name, page name or alias");

const PROGRESS_TYPES = ["heaviest", "volume", "e1rm"] as const;
type ProgressType = (typeof PROGRESS_TYPES)[number];

/**
 * The history tools (#139): "Last time", an exercise's per-day series and
 * trend, a calendar week's volume and personal records. Thin wrappers over
 * `TrainingHistory`; names resolve to exercise pages as in `last_sets`.
 * Schemas are built here, not at module load, because this module and
 * `WorkoutDataServer` import each other. The long analyses (every
 * exercise's records, progress over more than four weeks) run as tasks
 * when the request's client takes them (`runAsTaskWhen`).
 */
export function registerHistoryTools(
  server: McpServer,
  open: OpenVault,
  tasks: TaskStore,
): void {
  const SetsOutput = z.array(SetSchema).describe("In set order");
  const Resolution = NameResolutionSchema.describe("How the exercise name was read");

  const TrendSchema = z
    .object({
      direction: z.enum(["up", "down", "stable"]),
      start: z.number().describe("Regression line at the first point"),
      end: z.number().describe("Regression line at the last point"),
      percentChange: z.number().optional(),
      slope: z.number(),
      intercept: z.number(),
    })
    .describe("The trend the chart header shows; absent with fewer than two points");

  const RecordSchema = z.object({
    exercise: z.string(),
    weight: z.number().describe("In the settings unit"),
    reps: z.number(),
    day: z.string(),
    set: SetSchema,
  });

  server.registerTool(
    "last_time",
    {
      title: "Last time an exercise was done",
      description:
        "The previous training day (before today) an exercise was done, with all its sets in set order: the plugin's \"Last time\". " +
        "With block, the last day that workout-sets block was logged, with only its sets. An alias resolves to its exercise page.",
      inputSchema: z.object({
        exercise: ExerciseInput,
        block: z.string().min(1).optional().describe("Id of a workout-sets block"),
      }),
      outputSchema: z.object({
        exercise: z.string(),
        unit: WeightUnitSchema,
        day: z.string().optional().describe("Absent when the exercise was never done before today"),
        resolution: Resolution,
        sets: SetsOutput,
      }),
      annotations: READ_ONLY,
    },
    ({ exercise, block }, ctx) =>
      withVault(open, async (vault) => {
        const page = await pageSets(vault, exercise, nameRequest(server, ctx));
        if (page.kind === "ask") return page.result;
        const previous = page.history.previousDay(page.name, localDay(new Date()), { block });
        const sets = (previous?.sets ?? []).map(page.logged);
        const unit = vault.settings.weightUnit;
        const text = previous
          ? [`Last time on ${page.name}: ${previous.day}`, ...sets.map((s) => setLine(s, unit))].join("\n")
          : `${page.name} was never done before today.`;
        return {
          content: [{ type: "text", text: withResolution(page.resolution, text) }],
          structuredContent: {
            exercise: page.name,
            unit,
            day: previous?.day,
            resolution: page.resolution,
            sets: sets.map(toSet),
          },
        };
      }),
  );

  server.registerTool(
    "exercise_progress",
    {
      title: "Progress of an exercise",
      description:
        "One value per training day of an exercise, oldest first, plus the trend the chart shows. " +
        "type: heaviest (heaviest set), volume (total reps × weight), e1rm (best estimated 1RM, Epley, 1–12 reps; warm-up and drop sets left out). " +
        "from/to (YYYY-MM-DD, inclusive) limit the days. Weights are in the settings unit.",
      inputSchema: z.object({
        exercise: ExerciseInput,
        type: z.enum(PROGRESS_TYPES).default("heaviest"),
        from: Day.optional(),
        to: Day.optional(),
      }),
      outputSchema: z.object({
        exercise: z.string(),
        type: z.enum(PROGRESS_TYPES),
        unit: WeightUnitSchema,
        points: z.array(z.object({ day: z.string(), value: z.number() })),
        trend: TrendSchema.optional(),
        resolution: Resolution,
      }),
      annotations: READ_ONLY,
    },
    ({ exercise, type, from, to }, ctx) =>
      withVault(open, async (vault) => {
        // A question about the name is asked before any task starts
        const library = new ExerciseLibrary(vault.library, vault.settings);
        const step = resolveExerciseName(library, exercise, nameRequest(server, ctx));
        if (step.kind === "ask") return step.result;
        return runAsTaskWhen(isLongRange(from, to), ctx, tasks, (signal) =>
          withVault(open, async (vault) => {
            const page = await resolvedSets(vault, step);
            const inRange = page.sets.filter((set) => {
              const day = trainingDay(set.date);
              return (from === undefined || day >= from) && (to === undefined || day <= to);
            });
            const points = series(new TrainingHistory(inRange), page.name, type).map(
              (p) => ({ day: p.day, value: round2(p.value) }),
            );
            const trend = trendOf(points.map((p) => p.value));
            const unit = vault.settings.weightUnit;
            const text =
              points.length === 0
                ? `No ${type} figures for ${page.name}.`
                : [
                    `${type} of ${page.name} per day (${unit})${trend ? `, trend ${trend.direction}` : ""}:`,
                    ...points.map((p) => `${p.day}: ${FormatUtils.formatNumber(p.value, 2)}`),
                  ].join("\n");
            return {
              content: [{ type: "text", text: withResolution(page.resolution, text) }],
              structuredContent: { exercise: page.name, type, unit, points, trend, resolution: page.resolution },
            };
          }, signal),
        );
      }),
  );

  server.registerTool(
    "weekly_volume",
    {
      title: "Volume of a calendar week",
      description:
        "The volume (reps × weight, settings unit) of the calendar week (Monday to Sunday) containing a day: " +
        "per training day and per exercise page (aliases counted under their page), most volume first.",
      inputSchema: z.object({
        week: Day.optional().describe("Any day of the week, YYYY-MM-DD; unset = this week"),
      }),
      outputSchema: z.object({
        weekStart: z.string().describe("Monday"),
        weekEnd: z.string().describe("Sunday"),
        unit: WeightUnitSchema,
        total: z.number(),
        days: z.array(z.object({ day: z.string(), volume: z.number() })),
        exercises: z.array(z.object({ exercise: z.string(), volume: z.number() })),
      }),
      annotations: READ_ONLY,
    },
    ({ week }) =>
      withVault(open, async (vault) => {
        const monday = weekStart(week ? dateOf(week) : new Date());
        const sunday = dateOf(monday);
        sunday.setDate(sunday.getDate() + 6);
        const sets = (await namedByPage(vault)).sets.filter(
          (set) => weekStart(dateOf(trainingDay(set.date))) === monday,
        );
        const history = new TrainingHistory(sets);
        const days = [...history.volumeByDay()]
          .map(([day, volume]) => ({ day, volume: round2(volume) }))
          .sort((a, b) => a.day.localeCompare(b.day));
        const exercises = history
          .topExercisesByVolume(Number.POSITIVE_INFINITY)
          .map(([exercise, volume]) => ({ exercise, volume: round2(volume) }));
        const unit = vault.settings.weightUnit;
        const total = round2(history.totalVolume());
        const text = [
          `Week of ${monday}: ${weightText(total, unit)}`,
          ...exercises.map((e) => `${e.exercise}: ${weightText(e.volume, unit)}`),
        ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            weekStart: monday,
            weekEnd: localDay(sunday),
            unit,
            total,
            days,
            exercises,
          },
        };
      }),
  );

  server.registerTool(
    "personal_records",
    {
      title: "Personal records",
      description:
        "The heaviest set (ties: most reps, then earliest) of one exercise page, or of every exercise when none is named. " +
        "Warm-up and drop sets never count. Weights are in the settings unit.",
      inputSchema: z.object({ exercise: ExerciseInput.optional() }),
      outputSchema: z.object({
        unit: WeightUnitSchema,
        records: z.array(RecordSchema).describe("By exercise name"),
        resolution: Resolution.optional().describe("How the exercise name was read, when one was given"),
      }),
      annotations: READ_ONLY,
    },
    ({ exercise }, ctx) =>
      runAsTaskWhen(exercise === undefined, ctx, tasks, (signal) => withVault(open, async (vault) => {
        let history: TrainingHistory;
        let resolution: z.infer<typeof NameResolutionSchema> | undefined;
        let names: string[];
        let logged: (set: WorkoutLogData) => WorkoutLogData;
        if (exercise !== undefined) {
          const page = await pageSets(vault, exercise, nameRequest(server, ctx));
          if (page.kind === "ask") return page.result;
          ({ history, logged, resolution } = page);
          names = [page.name];
        } else {
          const named = await namedByPage(vault);
          const sets = named.sets;
          history = new TrainingHistory(sets);
          logged = named.logged;
          // One name per exercise as personalRecord matches it (case and spacing ignored), the first logged
          const byKey = new Map<string, string>();
          for (const set of sets) {
            const key = normalizeExercise(set.exercise);
            if (!byKey.has(key)) byKey.set(key, set.exercise);
          }
          names = [...byKey.values()].sort((a, b) => a.localeCompare(b));
        }
        const records = names.flatMap((name) => {
          const pr = history.personalRecord(name);
          return pr
            ? [{ exercise: name, weight: pr.weight, reps: pr.reps, day: pr.day, set: toSet(logged(pr.set)) }]
            : [];
        });
        const unit = vault.settings.weightUnit;
        const text =
          records.length === 0
            ? "No personal records."
            : records.map((r) => `${r.exercise}: ${weightText(r.weight, unit)} × ${r.reps} (${r.day})`).join("\n");
        return {
          content: [{ type: "text", text: withResolution(resolution, text) }],
          structuredContent: { unit, records, resolution },
        };
      }, signal)),
  );
}

/**
 * An exercise page's sets (its name and aliases), named after the page so
 * `TrainingHistory` sees one exercise; `logged` gives a set back as logged.
 * The name goes through `resolveExerciseName` first: `kind: "ask"` is the
 * form to send back before reading.
 */
async function pageSets(vault: WorkoutVault, exercise: string, request: NameRequest) {
  const library = new ExerciseLibrary(vault.library, vault.settings);
  const step = resolveExerciseName(library, exercise, request);
  return step.kind === "ask" ? step : resolvedSets(vault, step);
}

/** `pageSets` for a name already resolved */
async function resolvedSets(
  vault: WorkoutVault,
  { name, resolution }: Extract<NameStep, { kind: "resolved" }>,
) {
  const library = new ExerciseLibrary(vault.library, vault.settings);
  const asLogged = setsOfPage(await readLog(vault), name, library);
  const sets = asLogged.map((set) => ({ ...set, exercise: name }));
  const back = new Map(sets.map((set, i) => [set, asLogged[i]] as const));
  return {
    kind: "resolved" as const,
    name,
    resolution,
    sets,
    history: new TrainingHistory(sets),
    logged: (set: WorkoutLogData) => back.get(set) ?? set,
  };
}

/**
 * Every logged set, named after the exercise page its name or alias finds;
 * `logged` gives a set back as logged.
 */
async function namedByPage(vault: WorkoutVault) {
  const library = new ExerciseLibrary(vault.library, vault.settings);
  const asLogged = await readLog(vault);
  const sets = asLogged.map((set) => ({
    ...set,
    exercise: library.canonicalName(set.exercise),
  }));
  const back = new Map(sets.map((set, i) => [set, asLogged[i]] as const));
  return { sets, logged: (set: WorkoutLogData) => back.get(set) ?? set };
}

function series(
  history: TrainingHistory,
  exercise: string,
  type: ProgressType,
): Array<{ day: string; value: number }> {
  if (type === "e1rm") {
    return [...history.estimatedOneRepMaxPerDay(exercise)].map(([day, value]) => ({ day, value }));
  }
  if (type === "volume") {
    return [...history.volumeByDay()]
      .map(([day, value]) => ({ day, value }))
      .sort((a, b) => a.day.localeCompare(b.day));
  }
  // heaviestPerDay gives the values oldest first; its days are the sets' days
  const days = [...history.perDay(() => undefined).keys()].sort();
  return history.heaviestPerDay(exercise).map((value, i) => ({ day: days[i], value }));
}

/** Longer than this many days, `exercise_progress` is a long analysis */
const LONG_RANGE_DAYS = 28;

/** Whether from..to (to unset = today) covers more than four weeks; no from = the whole history */
function isLongRange(from: string | undefined, to: string | undefined): boolean {
  if (from === undefined) return true;
  const end = dateOf(to ?? localDay(new Date()));
  const days = Math.round((end.getTime() - dateOf(from).getTime()) / 86_400_000);
  return days > LONG_RANGE_DAYS;
}

/** A tool's text, after the line saying how its exercise name was read */
function withResolution(
  resolution: z.infer<typeof NameResolutionSchema> | undefined,
  text: string,
): string {
  const line = resolution && describeResolution(resolution);
  return line ? `${line}\n${text}` : text;
}

function setLine(set: WorkoutLogData, unit: string): string {
  return `${set.reps} × ${weightText(set.weight, unit)}`;
}

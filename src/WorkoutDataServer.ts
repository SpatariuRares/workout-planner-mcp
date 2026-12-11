import {
  McpServer,
  type CallToolResult,
  type InputRequiredResult,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { DataFilter } from "@app/services/data/DataFilter";
import type { LogStorage } from "@app/services/data/LogStorage";
import { WorkoutLogFile } from "@app/services/data/WorkoutLogFile";
import { WorkoutEventBus } from "@app/services/events/WorkoutEventBus";
import { ExerciseLibrary } from "@app/services/exercise/ExerciseLibrary";
import {
  TrainingHistory,
  trainingDay,
} from "@app/services/history/TrainingHistory";
import { FormatUtils } from "@app/utils/FormatUtils";
import type { ProgramArchiveDeps } from "@app/services/programs/ProgramArchive";
import { registerHistoryTools } from "./historyTools";
import { registerProgramTools } from "./programTools";
import { TaskStore, attachTasks } from "./tasks";
import type {
  WorkoutChartsSettings,
  WorkoutLogData,
} from "@app/types/WorkoutLogData";
import {
  NameResolutionSchema,
  describeResolution,
  nameRequest,
  resolveExerciseName,
} from "./resolveExerciseName";
import { registerWorkoutNoteTools } from "./workoutNoteTools";
import { attachSkills } from "./skills/skills";
import type { WorkoutNotes } from "./workoutNotes";

/** The narrow app `ExerciseLibrary` reads exercise pages from */
export type LibraryApp = ConstructorParameters<typeof ExerciseLibrary>[0];

/** The part of Obsidian's app `ProgramArchive` writes through (vault, file manager, metadata cache) */
export type ArchiveApp = ProgramArchiveDeps["app"];

/**
 * What the one tool that writes (`start_new_program`) writes through: the
 * notes, and the log with the plugin's backup. Every other tool reads only,
 * through `WorkoutVault.storage`, which refuses every write.
 */
export interface VaultWriter {
  app: ArchiveApp;
  storage: LogStorage;
}

/** What the server reads: the log, the exercise pages and the settings */
export interface WorkoutVault {
  storage: LogStorage;
  library: LibraryApp;
  /** The markdown notes, to read workout notes from */
  notes: WorkoutNotes;
  settings: WorkoutChartsSettings;
  /** How `start_new_program` writes; absent = this vault can't be written */
  writer?: VaultWriter;
}

/**
 * Opens the vault for one tool call, so every call reads what is on disk
 * now. Throws an error naming the problem when the vault can't be read.
 */
export type OpenVault = () => Promise<WorkoutVault>;

const SERVER_VERSION = "1.0.0";
const DEFAULT_LAST_SETS = 10;

export const WeightUnitSchema = z.enum(["kg", "lb"]);

export const SetSchema = z.object({
  date: z.string().describe("When the set was logged, as written in the log"),
  trainingDay: z.string().describe("The local day (YYYY-MM-DD) the set counts for"),
  exercise: z.string().describe("The exercise name the set was logged under"),
  reps: z.number(),
  weight: z.number().describe("Weight in the settings unit"),
  volume: z.number().describe("reps × weight, in the settings unit"),
  enteredWeight: z.number().optional().describe("Weight as typed, in enteredUnit"),
  enteredUnit: WeightUnitSchema.optional(),
  workout: z.string().optional(),
  protocol: z.string().optional(),
  notes: z.string().optional(),
  timestamp: z.number().optional(),
  block: z.string().optional().describe("Id of the workout-sets block it was logged from"),
  customFields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe("Other logged fields (duration, distance, ...)"),
});

const LastSetsOutput = z.object({
  exercise: z
    .string()
    .describe("The exercise page's name the request resolved to, or the name as typed"),
  unit: WeightUnitSchema.describe("The settings weight unit"),
  resolution: NameResolutionSchema.describe("How the exercise name was read"),
  sets: z.array(SetSchema).describe("Oldest first, in set order"),
});

/**
 * The MCP server over a vault. Called once per connection (per request over
 * HTTP), so a caller serving several instances passes one `tasks` store.
 */
export function createWorkoutDataServer(
  open: OpenVault,
  { tasks = new TaskStore() }: { tasks?: TaskStore } = {},
): McpServer {
  const server = new McpServer({
    name: "workout-planner",
    version: SERVER_VERSION,
  });

  server.registerTool(
    "last_sets",
    {
      title: "Last sets of an exercise",
      description:
        "The most recent sets of an exercise from the Workout Planner log, oldest first, in the plugin's set order. " +
        "An alias resolves to its exercise page. Weights are in the settings unit; the weight and unit as typed are kept.",
      inputSchema: z.object({
        exercise: z.string().min(1).describe("Exercise name, page name or alias"),
        n: z
          .number()
          .int()
          .min(1)
          .default(DEFAULT_LAST_SETS)
          .describe("How many sets"),
      }),
      outputSchema: LastSetsOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ exercise, n }, ctx) =>
      withVault(open, async (vault) => {
        const library = new ExerciseLibrary(vault.library, vault.settings);
        const step = resolveExerciseName(library, exercise, nameRequest(server, ctx));
        if (step.kind === "ask") return step.result;
        const { name, resolution } = step;
        const sets = setsOfPage(await readLog(vault), name, library).slice(-n);
        const unit = vault.settings.weightUnit;
        const text = [describeResolution(resolution), summarize(name, sets, unit)];
        return {
          content: [{ type: "text", text: text.filter(Boolean).join("\n") }],
          structuredContent: { exercise: name, unit, resolution, sets: sets.map(toSet) },
        };
      }),
  );

  server.registerTool(
    "resolve_exercise",
    {
      title: "Resolve an exercise name",
      description:
        "Which Workout Planner exercise page a name means: the page an exact name or alias finds (its name, aliases and type), " +
        "the pages that all claim the name (a conflict: none is picked), or, when no page answers to it, the closest pages to ask the user about. " +
        "Never asks the user and never writes.",
      inputSchema: z.object({
        name: z.string().min(1).describe("Exercise name, page name or alias, as the user wrote it"),
      }),
      outputSchema: NameResolutionSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) =>
      withVault(open, async (vault) => {
        const library = new ExerciseLibrary(vault.library, vault.settings);
        // Reports the candidates instead of asking: the agent asked to resolve
        const step = resolveExerciseName(library, name, { canAskForm: false });
        if (step.kind === "ask") return step.result;
        const { resolution } = step;
        const text =
          describeResolution(resolution) ??
          `"${name}" is the page ${resolution.page?.name} (${resolution.page?.path}).`;
        return {
          content: [{ type: "text", text }],
          structuredContent: resolution,
        };
      }),
  );

  registerHistoryTools(server, open, tasks);
  registerWorkoutNoteTools(server, open);
  registerProgramTools(server, open);
  attachSkills(server);
  attachTasks(server, tasks);

  return server;
}

/**
 * Runs a tool on a freshly opened vault; a failure becomes a tool error
 * naming it. An aborted `signal` (a cancelled task) stops it once the vault is open.
 */
export async function withVault(
  open: OpenVault,
  run: (vault: WorkoutVault) => Promise<CallToolResult | InputRequiredResult>,
  signal?: AbortSignal,
): Promise<CallToolResult | InputRequiredResult> {
  try {
    const vault = await open();
    signal?.throwIfAborted(); // a cancelled task stops before reading anything
    return await run(vault);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

/**
 * Every logged set, read now; no log file means no sets. A log that can't
 * be read throws an error naming it (`WorkoutLogFile` alone would show a
 * notice no one sees and answer with no sets).
 */
export async function readLog(vault: WorkoutVault): Promise<WorkoutLogData[]> {
  const file = vault.storage.file();
  if (!file) return [];
  let content: string;
  try {
    content = await vault.storage.read(file);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Can't read the workout log ${file.path}: ${reason}`);
  }
  // The text just read, on a storage that keeps the file (no retry timer) and never writes
  const neverWrites = () => Promise.reject(new Error("The MCP server never writes the log"));
  const readOnly: LogStorage = {
    file: () => file,
    read: async () => content,
    process: neverWrites,
    create: neverWrites,
    backup: neverWrites,
  };
  const log = new WorkoutLogFile(readOnly, vault.settings, new WorkoutEventBus());
  try {
    return await log.read();
  } finally {
    log.destroy();
  }
}

/** A weight or volume for a tool's text: at most 2 decimals, grouped ("1,000.33 kg") */
export function weightText(value: number, unit: string): string {
  return `${FormatUtils.formatNumber(value, 2)} ${unit}`;
}

/**
 * Every set of an exercise page in set order: the sets logged under its
 * name and under its aliases (`DataFilter`'s exact match by page name),
 * ordered by `TrainingHistory`. The sets keep the name they were logged under.
 */
export function setsOfPage(
  rows: WorkoutLogData[],
  name: string,
  library: ExerciseLibrary,
): WorkoutLogData[] {
  const { filteredData } = DataFilter.filterData(
    rows,
    { exercise: name, exactMatch: true },
    library,
  );
  const logged = new Map(
    filteredData.map((row) => [{ ...row, exercise: name }, row] as const),
  );
  return new TrainingHistory(Array.from(logged.keys()))
    .setsOf(name)
    .map((set) => logged.get(set) ?? set);
}

export function toSet(log: WorkoutLogData): z.infer<typeof SetSchema> {
  return {
    date: log.date,
    trainingDay: trainingDay(log.date),
    exercise: log.exercise,
    reps: log.reps,
    weight: log.weight,
    volume: log.volume,
    enteredWeight: log.enteredWeight,
    enteredUnit: log.enteredUnit,
    workout: log.workout || undefined,
    protocol: log.protocol || undefined,
    notes: log.notes || undefined,
    timestamp: log.timestamp,
    block: log.block,
    customFields:
      log.customFields && Object.keys(log.customFields).length > 0
        ? log.customFields
        : undefined,
  };
}

function summarize(exercise: string, sets: WorkoutLogData[], unit: string): string {
  if (sets.length === 0) return `No sets logged for ${exercise}.`;
  const lines = sets.map(
    (s) => `${trainingDay(s.date)}: ${s.reps} × ${weightText(s.weight, unit)}`,
  );
  return [`Last ${sets.length} sets of ${exercise}:`, ...lines].join("\n");
}

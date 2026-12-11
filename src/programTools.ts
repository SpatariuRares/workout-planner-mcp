import {
  acceptedContent,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { WorkoutLogFile } from "@app/services/data/WorkoutLogFile";
import { WorkoutEventBus } from "@app/services/events/WorkoutEventBus";
import { ExerciseLibrary } from "@app/services/exercise/ExerciseLibrary";
import {
  ProgramArchive,
  type ArchivePlan,
  type ArchiveResult,
} from "@app/services/programs/ProgramArchive";
import {
  dayBlockExercises,
  daysHaveErrors,
  type BlockWarning,
  type DayBlock,
  type DayError,
  type PlanDay,
  type PlannedDay,
} from "@app/services/programs/ProgramDays";
import { LocalizationService } from "@app/i18n";
import { readLog, withVault, type OpenVault, type WorkoutVault } from "./WorkoutDataServer";
import { nameRequest } from "./resolveExerciseName";

const TOOL = "start_new_program";
/** The confirmation form's key in the request's answers */
const CONFIRM = "confirm";

const BLOCK_TYPES = [
  "workout-sets",
  "workout-chart",
  "workout-timer",
  "workout-session",
  "workout-duration",
] as const;

/** A block's parameters are checked by the plan (the block's own schema), not here */
const BlockInput = z.object({
  type: z.enum(BLOCK_TYPES),
  params: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "The block's parameters as its code block takes them (workout-sets: exercise or exercises, sets, ...; " +
        "workout-chart: exercise, type, ...; workout-timer: type, duration, preset, ...). " +
        "None for workout-session and workout-duration. The plan checks them and reports errors.",
    ),
});

const DayInput = z.object({
  name: z.string().describe("The day note's name, exactly as it should be (no .md)"),
  blocks: z.array(BlockInput).default([]).describe("The note's blocks, in order"),
});

const BlockOutput = z.object({
  type: z.enum(BLOCK_TYPES),
  params: z.record(z.string(), z.unknown()).optional(),
});

const PlanSchema = z.object({
  problem: z
    .enum(["noCurrentFolder", "currentFolderMissing"])
    .optional()
    .describe("Why there is nothing to archive at all"),
  sourceFolder: z.string().describe("The current-program folder"),
  archiveName: z.string(),
  archiveFolder: z.string().describe("Where the notes move"),
  notes: z
    .array(
      z.object({
        path: z.string(),
        name: z.string(),
        id: z.string().optional().describe("Its workout note id; none yet = one is written first"),
        destination: z.string(),
        sessions: z.number(),
        exercises: z.number(),
      }),
    )
    .describe("Workout notes that move to the archive folder"),
  skipped: z
    .array(z.object({ path: z.string(), reason: z.enum(["noBlocks", "subfolder", "notMarkdown"]) }))
    .describe("What stays in the current-program folder"),
  writeIndex: z.boolean(),
  indexNotes: z.array(
    z.object({ kind: z.enum(["archive", "current"]), path: z.string(), text: z.string() }),
  ),
  legacySets: z.number().describe("Sets with no workout note id that receive their note's id"),
  days: z
    .array(
      z.object({
        name: z.string(),
        path: z.string().describe("The note created in the current-program folder"),
        blocks: z.array(BlockOutput),
        errors: z.array(z.enum(["emptyName", "invalidName", "duplicateName", "nameTaken"])),
        problems: z
          .array(
            z.object({
              errors: z.array(z.string()),
              warnings: z.array(
                z.object({
                  kind: z.enum(["noPage", "nameConflict", "missingPreset"]),
                  exercise: z.string().optional(),
                  preset: z.string().optional(),
                }),
              ),
            }),
          )
          .describe("One per block, in block order"),
      }),
    )
    .describe("The new plan's day notes"),
  token: z.string().describe("Pass it back as `token` to apply exactly this plan"),
});

const Output = z.object({
  status: z
    .enum(["preview", "declined", "cancelled", "done", "stale", "invalid", "nothing", "failed"])
    .describe(
      "preview: nothing changed; declined/cancelled: the user said no, nothing changed; done: applied; " +
        "stale: the token no longer matches the vault, nothing changed; invalid/nothing: the plan can't be applied; " +
        "failed: a step failed, see moved/created/failedAt",
    ),
  applicable: z.boolean().optional().describe("Whether the plan can be applied"),
  plan: PlanSchema.optional(),
  archiveFolder: z.string().optional(),
  moved: z.array(z.string()).optional().describe("Notes moved, by their old path"),
  created: z.array(z.string()).optional().describe("Day notes created"),
  failedAt: z.string().optional().describe("The note, folder or log the failing step was about"),
  error: z.string().optional(),
});
type Output = z.infer<typeof Output>;

/** `start_new_program`: the plugin's "Start new program", previewed, then applied once confirmed */
export function registerProgramTools(server: McpServer, open: OpenVault): void {
  // The plan's messages (block errors) in English, from the plugin's locales
  LocalizationService.initialize({} as never);

  server.registerTool(
    TOOL,
    {
      title: "Start a new program",
      description:
        "The Workout Planner plugin's \"Start new program\": the workout notes of the current-program folder move to a new " +
        "archive folder, notes get their workout note id (sets logged without one receive it, after a backup of the log), " +
        "the new plan's day notes are created with their blocks and the index notes are written. " +
        "The only tool that writes to the vault; Obsidian should be closed while it runs. " +
        "Without `token` it returns a preview and changes nothing; when the client can show forms it asks the user to " +
        "confirm and applies on accept. Call it again with the same arguments and the preview's `token` to apply " +
        "exactly that plan: if the vault (or the arguments) changed since, nothing changes and a new preview comes back. " +
        "A plan with day errors or a problem is never applied. Links to moved notes are rewritten.",
      inputSchema: z.object({
        archiveName: z
          .string()
          .optional()
          .describe("The archive folder's name; the plugin's name pattern when unset"),
        writeIndex: z
          .boolean()
          .optional()
          .describe("Write the index notes or not; the plugin's setting when unset"),
        days: z
          .array(DayInput)
          .optional()
          .describe("The new plan's days, in order, created in the current-program folder; none = only archive"),
        token: z.string().optional().describe("The preview's token: applies that plan"),
      }),
      outputSchema: Output,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ archiveName, writeIndex, days, token }, ctx) =>
      withVault(open, async (vault) => {
        const archive = programArchive(vault);
        const options = { archiveName, writeIndex, days: days?.map(planDay) };
        const plan = await archive.plan(new Date(), options);

        if (token !== undefined) return applied(await archive.apply({ ...plan, token }), plan);

        const request = nameRequest(server, ctx);
        if (!applicable(plan) || !request.canAskForm) return preview(plan);

        const answer = inputResponse(request.responses, CONFIRM);
        if (answer.kind === "elicit" && answer.action === "decline") return said(plan, "declined");
        if (answer.kind === "elicit" && answer.action === "cancel") return said(plan, "cancelled");
        const confirmed = acceptedContent(
          request.responses,
          CONFIRM,
          z.object({ confirm: z.string() }),
        );
        // The form's one choice is the token it showed: a plan that changed since is stale
        if (confirmed) return applied(await archive.apply({ ...plan, token: confirmed.confirm }), plan);
        return askToConfirm(plan);
      }),
  );
}

/** The archive over the vault's writer, with the plugin's settings, log and exercise pages */
function programArchive(vault: WorkoutVault): ProgramArchive {
  const { writer, settings } = vault;
  if (!writer) throw new Error("This vault can't be written: start_new_program needs a vault on disk");
  return new ProgramArchive({
    app: writer.app,
    settings,
    readLog: () => readLog(vault),
    assignWorkoutIds: async (assignments) => {
      const log = new WorkoutLogFile(writer.storage, settings, new WorkoutEventBus());
      try {
        return await log.assignWorkoutIds(assignments);
      } finally {
        log.destroy();
      }
    },
    exercises: new ExerciseLibrary(vault.library, settings),
  });
}

function planDay(day: z.infer<typeof DayInput>): PlanDay {
  return {
    name: day.name,
    blocks: day.blocks.map(
      (block): DayBlock =>
        block.type === "workout-session" || block.type === "workout-duration"
          ? { type: block.type }
          : ({ type: block.type, params: block.params ?? {} } as DayBlock),
    ),
  };
}

/** Whether `apply` would do something with this plan */
function applicable(plan: ArchivePlan): boolean {
  return (
    !plan.problem &&
    !daysHaveErrors(plan.days) &&
    (plan.notes.length > 0 || plan.days.length > 0)
  );
}

function result(text: string, output: Output): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: output };
}

function preview(plan: ArchivePlan): CallToolResult {
  const how = applicable(plan)
    ? `To apply it, call ${TOOL} again with the same arguments and token "${plan.token}".`
    : "This plan can't be applied: fix what is listed above and ask for a new preview.";
  return result(
    [`Start new program: preview, nothing has changed yet.`, describePlan(plan), how].join("\n\n"),
    { status: "preview", applicable: applicable(plan), plan },
  );
}

function said(plan: ArchivePlan, status: "declined" | "cancelled"): CallToolResult {
  const who = status === "declined" ? "The user declined" : "The user cancelled the question";
  return result(`${who}. Nothing was changed.\n\n${describePlan(plan)}`, {
    status,
    applicable: true,
    plan,
  });
}

function askToConfirm(plan: ArchivePlan): InputRequiredResult {
  return inputRequired({
    inputRequests: {
      [CONFIRM]: inputRequired.elicit({
        message: `Start the new program?\n\n${describePlan(plan)}`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "string",
              title: "Start the new program",
              description: "Moves and creates the notes listed above",
              oneOf: [{ const: plan.token, title: "Start the new program" }],
            },
          },
          required: [CONFIRM],
        },
      }),
    },
  });
}

/** What `apply` did, for the agent */
function applied(outcome: ArchiveResult, previewed: ArchivePlan): CallToolResult {
  switch (outcome.status) {
    case "stale":
      return result(
        [
          "The vault changed since the preview, or the token doesn't match it (other arguments, or a wrong token): " +
            "nothing was changed. This is the plan now:",
          describePlan(outcome.plan),
          applicable(outcome.plan)
            ? `To apply it, call ${TOOL} again with the same arguments and token "${outcome.plan.token}".`
            : "This plan can't be applied.",
        ].join("\n\n"),
        { status: "stale", applicable: applicable(outcome.plan), plan: outcome.plan },
      );
    case "invalid":
      return result(
        `A day of the plan has an error: nothing was changed.\n\n${describePlan(outcome.plan)}`,
        { status: "invalid", applicable: false, plan: outcome.plan },
      );
    case "nothing":
      return result(
        `There is nothing to do: nothing was changed.\n\n${describePlan(outcome.plan)}`,
        { status: "nothing", applicable: false, plan: outcome.plan },
      );
    case "done":
      return result(
        [
          `Started the new program. Moved ${outcome.moved.length} note(s) to ${outcome.archiveFolder}` +
            `${outcome.created.length ? `, created ${outcome.created.join(", ")}` : ""}.`,
          describePlan(previewed),
        ].join("\n\n"),
        {
          status: "done",
          plan: previewed,
          archiveFolder: outcome.archiveFolder,
          moved: outcome.moved,
          created: outcome.created,
        },
      );
    case "failed":
      return result(
        [
          `Starting the new program failed at ${outcome.failedAt}: ${outcome.error}. Nothing was retried.`,
          `Already moved to ${outcome.archiveFolder}: ${outcome.moved.join(", ") || "none"}.`,
          `Already created: ${outcome.created.join(", ") || "none"}.`,
          "Check the vault before trying again.",
        ].join("\n"),
        {
          status: "failed",
          plan: previewed,
          archiveFolder: outcome.archiveFolder,
          moved: outcome.moved,
          created: outcome.created,
          failedAt: outcome.failedAt,
          error: outcome.error,
        },
      );
  }
}

const PROBLEMS: Record<NonNullable<ArchivePlan["problem"]>, (plan: ArchivePlan) => string> = {
  noCurrentFolder: () =>
    "No current-program folder is set in the plugin's settings (Settings → Programs).",
  currentFolderMissing: (plan) =>
    `The current-program folder ${plan.sourceFolder} does not exist, and no days were given to create it with.`,
};

const DAY_ERRORS: Record<DayError, string> = {
  emptyName: "the day has no name",
  invalidName: "the name can't be a note's name (a character no file name can hold, or it ends in .md)",
  duplicateName: "another day has the same name",
  nameTaken: "a note that stays in the folder has this name",
};

const SKIP_REASONS = {
  noBlocks: "no Workout Planner blocks",
  subfolder: "a subfolder",
  notMarkdown: "not a note",
} as const;

/** The plan as a list an agent can read back to the user */
export function describePlan(plan: ArchivePlan): string {
  if (plan.problem) return PROBLEMS[plan.problem](plan);
  const lines: string[] = [];
  if (plan.notes.length > 0) {
    lines.push(`Moves to ${plan.archiveFolder}:`);
    for (const note of plan.notes) {
      const id = note.id ? "" : "; receives a workout note id";
      lines.push(
        `- ${note.path} → ${note.destination} (${note.sessions} session(s), ${note.exercises} exercise(s)${id})`,
      );
    }
  } else {
    lines.push(`No workout notes to archive in ${plan.sourceFolder}.`);
  }
  if (plan.skipped.length > 0) {
    lines.push(`Stays in ${plan.sourceFolder}:`);
    for (const entry of plan.skipped) lines.push(`- ${entry.path} (${SKIP_REASONS[entry.reason]})`);
  }
  if (plan.legacySets > 0) {
    lines.push(
      `${plan.legacySets} sets logged without a workout note id receive their note's id (the log is backed up first).`,
    );
  }
  if (plan.days.length > 0) {
    lines.push(`New day notes in ${plan.sourceFolder}:`);
    for (const day of plan.days) lines.push(...describeDay(day));
  }
  for (const index of plan.indexNotes) {
    lines.push(
      index.kind === "archive"
        ? `Creates the archive index ${index.path}.`
        : `Writes the current index note ${index.path}.`,
    );
  }
  if (daysHaveErrors(plan.days)) lines.push("The plan can't be applied: a day has an error.");
  return lines.join("\n");
}

function describeDay(day: PlannedDay): string[] {
  const blocks = day.blocks.map((block) => {
    const exercises = dayBlockExercises(block);
    return exercises.length ? `${block.type} (${exercises.join(", ")})` : block.type;
  });
  const lines = [`- ${day.path}: ${blocks.join(", ") || "no blocks"}`];
  for (const error of day.errors) lines.push(`  error: ${DAY_ERRORS[error]}`);
  day.problems.forEach((problem, index) => {
    for (const error of problem.errors) lines.push(`  error in block ${index + 1}: ${error}`);
    for (const warning of problem.warnings) {
      lines.push(`  warning in block ${index + 1}: ${describeWarning(warning)}`);
    }
  });
  return lines;
}

function describeWarning(warning: BlockWarning): string {
  switch (warning.kind) {
    case "noPage":
      return `no exercise page is named "${warning.exercise}"`;
    case "nameConflict":
      return `more than one exercise page claims "${warning.exercise}"`;
    case "missingPreset":
      return `the timer preset "${warning.preset}" doesn't exist`;
  }
}

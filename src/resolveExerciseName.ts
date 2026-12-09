import {
  CLIENT_CAPABILITIES_META_KEY,
  acceptedContent,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  isUnmatchedName,
  similarPages,
} from "@app/features/modals/exercise/logic/unmatchedExerciseName";
import type {
  ExerciseLibrary,
  ExercisePage,
} from "@app/services/exercise/ExerciseLibrary";

/** The form's choices besides the pages */
const NEW_PAGE = "new_page";
const KEEP_AS_TYPED = "keep_as_typed";
const PAGE_PREFIX = "page:";

export const PageSchema = z.object({
  name: z
    .string()
    .describe(
      "The page's file name: the name its sets are logged under",
    ),
  path: z.string().describe("The page's path in the vault"),
  aliases: z
    .array(z.string())
    .describe(
      "Other names the page answers to (exercise_name, aliases)",
    ),
  type: z
    .string()
    .optional()
    .describe("exercise_type as written on the page"),
});
export type PageInfo = z.infer<typeof PageSchema>;

/**
 * How an exercise name a tool was given was read. `page`: a page answers to
 * it (or the user picked one in the form). `conflict`: two or more pages
 * claim it, so none is picked and the name is used as typed. `unmatched`:
 * no page answers to it, so the name is used as typed.
 */
export const NameResolutionSchema = z.object({
  status: z.enum(["page", "conflict", "unmatched"]),
  typed: z.string().describe("The name as the request gave it"),
  answer: z
    .enum(["page", NEW_PAGE, KEEP_AS_TYPED, "declined", "cancelled"])
    .optional()
    .describe(
      "The user's answer when they were asked in a form; nothing was written to the vault either way",
    ),
  page: PageSchema.optional(),
  candidates: z
    .array(PageSchema)
    .optional()
    .describe(
      "Unmatched without a form: the closest pages, closest first, to ask the user about",
    ),
  conflict: z
    .object({ name: z.string(), pages: z.array(PageSchema) })
    .optional()
    .describe("The pages claiming the name"),
});
export type NameResolution = z.infer<typeof NameResolutionSchema>;

/** What resolving a name needs from the tool call's request */
export interface NameRequest {
  /** This request's client capabilities declare form elicitation */
  canAskForm: boolean;
  /** The answers a retried request carries (`ctx.mcpReq.inputResponses`) */
  responses?: Record<string, unknown>;
}

/** The step's outcome: the name to read with, or a form to send first */
export type NameStep =
  | { kind: "resolved"; name: string; resolution: NameResolution }
  | { kind: "ask"; result: InputRequiredResult };

/**
 * The request's view for `resolveExerciseName`: whether this request's
 * client capabilities (the 2026-07-28 envelope, else the 2025 session's)
 * declare form elicitation, and the answers it carries.
 */
export function nameRequest(
  server: McpServer,
  ctx: ServerContext,
): NameRequest {
  const envelope = ctx.mcpReq.envelope as
    | Record<string, ClientCapabilities | undefined>
    | undefined;
  const caps =
    envelope?.[CLIENT_CAPABILITIES_META_KEY] ??
    sessionCapabilities(server);
  const elicitation = caps?.elicitation as
    | Record<string, unknown>
    | undefined;
  const canAskForm =
    elicitation !== undefined &&
    (elicitation.form !== undefined ||
      Object.keys(elicitation).length === 0);
  return { canAskForm, responses: ctx.mcpReq.inputResponses };
}

/**
 * The one name-resolution step of every read tool that takes an exercise
 * name. A name a page answers to reads as that page. A name two pages claim
 * is never asked about: it is used as typed and the conflict reported. A
 * name no page answers to (`isUnmatchedName`) is asked about in one flat
 * form when the request allows it (the closest pages, "Create a new page",
 * "Keep as typed"): a page picked reads as that page; anything else, or no
 * form, uses the name as typed and says so (with the candidates when no form
 * was sent). Never writes: no alias is added, no page created.
 *
 * `key` names the form in the request's answers; give each name a tool
 * resolves in one call its own key.
 */
export function resolveExerciseName(
  library: ExerciseLibrary,
  typed: string,
  request: NameRequest,
  key = "exercise",
): NameStep {
  const page = library.find(typed);
  if (page)
    return resolved(page.file.basename, {
      status: "page",
      typed,
      page: pageInfo(page),
    });

  const conflict = library.conflictFor(typed);
  if (conflict) {
    return resolved(typed, {
      status: "conflict",
      typed,
      conflict: {
        name: conflict.name,
        pages: conflict.pages.map(pageInfo),
      },
    });
  }

  const askable = isUnmatchedName(library, typed);
  const candidates = askable ? similarPages(library, typed) : [];
  const unmatched = (answer?: NameResolution["answer"]) =>
    resolved(typed, { status: "unmatched", typed, answer });

  if (!request.canAskForm || !askable) {
    return resolved(typed, {
      status: "unmatched",
      typed,
      candidates: candidates.map(pageInfo),
    });
  }

  const view = inputResponse(request.responses, key);
  if (view.kind === "elicit" && view.action === "decline")
    return unmatched("declined");
  if (view.kind === "elicit" && view.action === "cancel")
    return unmatched("cancelled");

  const values = [
    ...candidates.map(pageValue),
    NEW_PAGE,
    KEEP_AS_TYPED,
  ];
  const answer = acceptedContent(
    request.responses,
    key,
    z.object({ exercise: z.enum(values as [string, ...string[]]) }),
  );
  if (answer?.exercise === NEW_PAGE) return unmatched(NEW_PAGE);
  if (answer?.exercise === KEEP_AS_TYPED)
    return unmatched(KEEP_AS_TYPED);
  const picked = candidates.find(
    (c) => pageValue(c) === answer?.exercise,
  );
  if (picked) {
    return resolved(picked.file.basename, {
      status: "page",
      typed,
      answer: "page",
      page: pageInfo(picked),
    });
  }

  return { kind: "ask", result: askAbout(typed, candidates, key) };
}

/** One line saying how the name was read, for a tool's text summary */
export function describeResolution(
  resolution: NameResolution,
): string | undefined {
  const { typed } = resolution;
  switch (resolution.status) {
    case "page":
      return resolution.answer === "page"
        ? `"${typed}" read as the page ${resolution.page?.name}, as the user picked (no alias was added).`
        : undefined;
    case "conflict":
      return `"${typed}" is claimed by more than one page (${(
        resolution.conflict?.pages ?? []
      )
        .map((p) => p.name)
        .join(", ")}); using the name as typed.`;
    case "unmatched": {
      const base = `No exercise page is named "${typed}"; using the name as typed`;
      const why: Record<string, string> = {
        [NEW_PAGE]: " (the user chose a new page; none was created)",
        [KEEP_AS_TYPED]: " (the user chose to keep it)",
        declined: " (the user declined to pick a page)",
        cancelled: " (the user cancelled the question)",
      };
      if (resolution.answer)
        return `${base}${why[resolution.answer] ?? ""}.`;
      const names = (resolution.candidates ?? []).map((c) => c.name);
      return names.length > 0
        ? `${base}. Closest pages: ${names.join(", ")}; ask the user which one they meant.`
        : `${base}.`;
    }
  }
}

export function pageInfo(page: ExercisePage): PageInfo {
  return {
    name: page.file.basename,
    path: page.file.path,
    aliases: page.names.slice(1),
    type: page.type,
  };
}

/**
 * A 2025-era client's capabilities, declared once at `initialize`: its
 * requests carry no envelope. The SDK marks `getClientCapabilities`
 * deprecated in favour of the envelope, and its note names it as the value
 * 2025-era connections keep using; read through this narrow view so modern
 * requests never reach it.
 */
function sessionCapabilities(
  server: McpServer,
): ClientCapabilities | undefined {
  const session = server.server as unknown as {
    getClientCapabilities(): ClientCapabilities | undefined;
  };
  return session.getClientCapabilities();
}

function resolved(
  name: string,
  resolution: NameResolution,
): NameStep {
  return { kind: "resolved", name, resolution };
}

function pageValue(page: ExercisePage): string {
  return `${PAGE_PREFIX}${page.file.path}`;
}

/** The flat form: one single-select enum field (titled choices), nothing else */
function askAbout(
  typed: string,
  candidates: ExercisePage[],
  key: string,
): InputRequiredResult {
  const choices = [
    ...candidates.map((c) => ({
      const: pageValue(c),
      title: c.file.basename,
    })),
    { const: NEW_PAGE, title: "Create a new page" },
    { const: KEEP_AS_TYPED, title: "Keep as typed" },
  ];
  return inputRequired({
    inputRequests: {
      [key]: inputRequired.elicit({
        message: `No exercise page is named "${typed}". Which exercise did you mean?`,
        requestedSchema: {
          type: "object",
          properties: {
            exercise: {
              type: "string",
              title: "Exercise",
              description: `What "${typed}" means. Nothing in the vault changes.`,
              oneOf: choices,
            },
          },
          required: ["exercise"],
        },
      }),
    },
  });
}

// The tasks extension (`io.modelcontextprotocol/tasks`, protocol 2026-07-28)
// built by hand: the MCP TypeScript SDK 2.4.0 has no support for it yet
// (typescript-sdk#2189). Everything that knows the extension's wire shape is
// in this module, so it can be swapped for the SDK's own tasks once they ship.
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  isInputRequiredResult,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { randomUUID } from "crypto";
import * as z from "zod/v4";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** JSON-RPC "Invalid params": an unknown or expired task id */
const INVALID_PARAMS = -32602;
/** JSON-RPC "Internal error": the work threw */
const INTERNAL_ERROR = -32603;

type TaskStatus = "working" | "completed" | "failed" | "cancelled";

/** A task as `tasks/get` returns it (the extension's `DetailedTask`) */
export interface TaskState {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  result?: CallToolResult;
  error?: { code: number; message: string };
}

/**
 * Work a task runs; it stops when `signal` is aborted. A task can't ask the
 * client anything, so a tool asks its questions before it starts one.
 */
export type TaskWork = (
  signal: AbortSignal,
) => Promise<CallToolResult | InputRequiredResult>;

export interface TaskStoreOptions {
  /** How long a task is kept after it is created; default one hour */
  ttlMs?: number;
  /** How often a client should poll; default one second */
  pollIntervalMs?: number;
  now?: () => Date;
}

interface Entry {
  state: TaskState;
  abort: AbortController;
}

/**
 * The tasks of one server process, in memory: a stdio server serves one
 * client, so its tasks live as long as it does. Shared by every server
 * instance the SDK builds from the factory (one per request over HTTP).
 */
export class TaskStore {
  private readonly tasks = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => Date;

  constructor(options: TaskStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 60 * 60 * 1000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.now = options.now ?? (() => new Date());
  }

  /** Creates a working task and runs `work` in the background */
  start(work: TaskWork): TaskState {
    this.purgeExpired();
    const at = this.now().toISOString();
    const entry: Entry = {
      state: {
        taskId: randomUUID(),
        status: "working",
        createdAt: at,
        lastUpdatedAt: at,
        ttlMs: this.ttlMs,
        pollIntervalMs: this.pollIntervalMs,
      },
      abort: new AbortController(),
    };
    this.tasks.set(entry.state.taskId, entry);
    void this.run(entry, work);
    return { ...entry.state };
  }

  /** The task now, or undefined when unknown or expired */
  get(taskId: string): TaskState | undefined {
    this.purgeExpired();
    const entry = this.tasks.get(taskId);
    return entry && { ...entry.state };
  }

  /**
   * Stops a task's work: a working task becomes cancelled and its result,
   * if the work still finishes, is dropped. False when the task is unknown or expired.
   */
  cancel(taskId: string): boolean {
    this.purgeExpired();
    const entry = this.tasks.get(taskId);
    if (!entry) return false;
    if (entry.state.status === "working") {
      this.settle(entry, {
        status: "cancelled",
        statusMessage: "Cancelled by the client",
      });
      entry.abort.abort();
    }
    return true;
  }

  private async run(entry: Entry, work: TaskWork): Promise<void> {
    try {
      const result = await work(entry.abort.signal);
      if (isInputRequiredResult(result)) {
        throw new Error(
          "The task needs input from the client, which a task can't ask for",
        );
      }
      this.settle(entry, { status: "completed", result });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      this.settle(entry, {
        status: "failed",
        statusMessage: message,
        error: { code: INTERNAL_ERROR, message },
      });
    }
  }

  /** Moves a working task to a terminal status; a terminal one never changes */
  private settle(
    entry: Entry,
    change: Partial<TaskState> & { status: TaskStatus },
  ): void {
    if (entry.state.status !== "working") return;
    entry.state = {
      ...entry.state,
      ...change,
      lastUpdatedAt: this.now().toISOString(),
    };
  }

  private purgeExpired(): void {
    const now = this.now().getTime();
    for (const [id, entry] of this.tasks) {
      if (Date.parse(entry.state.createdAt) + this.ttlMs <= now) {
        entry.abort.abort();
        this.tasks.delete(id);
      }
    }
  }
}

/** Whether this request's client capabilities declare the tasks extension */
export function clientDeclaresTasks(ctx: ServerContext): boolean {
  // The envelope's published type doesn't list its keys
  const envelope = ctx.mcpReq.envelope as
    | Record<string, ClientCapabilities | undefined>
    | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  return capabilities?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/**
 * Runs a tool's work as a task when it is long and the request declares
 * tasks (the result is then the extension's `CreateTaskResult`), otherwise
 * as a normal call. A task is never returned to a client that didn't ask.
 */
export async function runAsTaskWhen(
  long: boolean,
  ctx: ServerContext,
  tasks: TaskStore,
  work: TaskWork,
): Promise<CallToolResult | InputRequiredResult> {
  if (!long || !clientDeclaresTasks(ctx))
    return work(new AbortController().signal);
  // CreateTaskResult is not one of the SDK's tool results yet
  return {
    ...tasks.start(work),
    resultType: "task",
  } as unknown as CallToolResult;
}

/**
 * Advertises the tasks extension (it then shows in `server/discover`) and
 * answers `tasks/get`, `tasks/cancel` and `tasks/update`.
 */
export function attachTasks(
  server: McpServer,
  tasks: TaskStore,
): void {
  server.server.registerCapabilities({
    extensions: { [TASKS_EXTENSION]: {} },
  });
  letTaskResultsThrough(server);
  const TaskId = z.object({ taskId: z.string() });

  server.server.setRequestHandler(
    "tasks/get",
    { params: TaskId },
    ({ taskId }, ctx) => {
      requireTasks(ctx);
      const task = tasks.get(taskId);
      if (!task) throw notFound("retrieve", taskId);
      return { ...task, resultType: "complete" };
    },
  );

  server.server.setRequestHandler(
    "tasks/cancel",
    { params: TaskId },
    ({ taskId }, ctx) => {
      requireTasks(ctx);
      if (!tasks.cancel(taskId)) throw notFound("cancel", taskId);
      return { resultType: "complete" };
    },
  );

  // No task here ever waits for input, so there is nothing to update
  server.server.setRequestHandler(
    "tasks/update",
    {
      params: TaskId.extend({
        inputResponses: z.record(z.string(), z.unknown()),
      }),
    },
    ({ taskId }, ctx) => {
      requireTasks(ctx);
      if (!tasks.get(taskId)) throw notFound("update", taskId);
      throw new ProtocolError(
        INVALID_PARAMS,
        `Task ${taskId} is not waiting for input`,
      );
    },
  );
}

type OutputValidator = (
  tool: unknown,
  result: CallToolResult,
  name: string,
) => Promise<void>;

/**
 * `McpServer` checks a tool's result against its output schema, which a
 * `CreateTaskResult` (no structured content) fails. Skip that check for
 * task results only; the task's final result is the tool's own and was
 * built against its schema. Patches the SDK's private method: remove when
 * the SDK supports tasks.
 */
function letTaskResultsThrough(server: McpServer): void {
  const sdk = server as unknown as {
    validateToolOutput: OutputValidator;
  };
  const validate = sdk.validateToolOutput.bind(server);
  sdk.validateToolOutput = (tool, result, name) =>
    (result as { resultType?: unknown }).resultType === "task"
      ? Promise.resolve()
      : validate(tool, result, name);
}

function requireTasks(ctx: ServerContext): void {
  if (!clientDeclaresTasks(ctx)) {
    throw new MissingRequiredClientCapabilityError({
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
}

function notFound(action: string, taskId: string): ProtocolError {
  return new ProtocolError(
    INVALID_PARAMS,
    `Failed to ${action} task: task ${taskId} not found`,
  );
}

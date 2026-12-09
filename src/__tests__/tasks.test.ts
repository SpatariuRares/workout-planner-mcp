import {
  createMcpHandler,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";
import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { InMemoryLogStorage } from "@app/services/data/__tests__/InMemoryLogStorage";
import { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import type { WorkoutChartsSettings } from "@app/types/WorkoutLogData";
import {
  createWorkoutDataServer,
  type OpenVault,
  type WorkoutVault,
} from "../WorkoutDataServer";
import { TaskStore } from "../tasks";
import { connect, type Connection } from "./mcpClient";
import { TASKS_CAPABILITIES, rawRequest } from "./rawRequest";

const HEADER =
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit";

const LOG = [
  HEADER,
  "2024-01-08T09:00:00.000Z,Bench Press,8,60,480,,Push,1704704400000,,warmup,kg",
  "2024-01-08T09:05:00.000Z,Bench Press,8,80,640,,Push,1704704700000,,,kg",
  "2024-01-10T09:00:00.000Z,bp,6,85,510,,Push,1704877200000,,,kg",
  "2024-01-10T09:10:00.000Z,Squat,5,100,500,,Legs,1704877800000,,,kg",
  "2024-01-17T09:00:00.000Z,Squat,5,110,550,,Legs,1705482000000,,,kg",
].join("\n");

const NOTES = { "Exercises/Bench Press.md": { aliases: ["BP"] } };

const TERMINAL = ["completed", "failed", "cancelled"];

function settings(
  fields: Partial<WorkoutChartsSettings> = {},
): WorkoutChartsSettings {
  return {
    ...DEFAULT_SETTINGS,
    exerciseFolderPath: "Exercises",
    weightUnit: "kg",
    ...fields,
  };
}

describe("long analyses as tasks", () => {
  let handler: McpHttpHandler | undefined;
  let connection: Connection | undefined;
  afterEach(async () => {
    await connection?.close();
    await handler?.close();
    connection = undefined;
    handler = undefined;
  });

  function vaultOf(csv: string | null = LOG): WorkoutVault {
    return {
      storage: new InMemoryLogStorage(csv),
      library: new FakeVault(NOTES).app,
      settings: settings(),
    };
  }

  /** One task store for the whole test, as the stdio server keeps one per process */
  function serve(
    open: OpenVault,
    options: ConstructorParameters<typeof TaskStore>[0] = {},
  ) {
    const tasks = new TaskStore({ pollIntervalMs: 1, ...options });
    handler = createMcpHandler(() =>
      createWorkoutDataServer(open, { tasks }),
    );
    return handler;
  }

  async function callTool(
    h: McpHttpHandler,
    name: string,
    args: Record<string, unknown>,
    capabilities = TASKS_CAPABILITIES,
  ) {
    return rawRequest(
      h,
      "tools/call",
      { name, arguments: args },
      capabilities,
    );
  }

  async function settle(h: McpHttpHandler, taskId: string) {
    for (let i = 0; i < 200; i++) {
      const got = await rawRequest(
        h,
        "tasks/get",
        { taskId },
        TASKS_CAPABILITIES,
      );
      if (got.error || TERMINAL.includes(String(got.result?.status)))
        return got;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error(`task ${taskId} never settled`);
  }

  /** What the plain call returns, through the stock client */
  async function plain(name: string, args: Record<string, unknown>) {
    const vault = vaultOf();
    connection = await connect(async () => vault);
    const result = await connection.client.callTool({
      name,
      arguments: args,
    });
    await connection.close();
    connection = undefined;
    return result;
  }

  it("advertises the tasks extension in server/discover", async () => {
    const h = serve(async () => vaultOf());

    const discovered = await rawRequest(h, "server/discover", {});

    expect(discovered.result).toMatchObject({
      capabilities: {
        extensions: { "io.modelcontextprotocol/tasks": {} },
      },
    });
  });

  it("runs personal_records of every exercise as a task that completes with the plain call's result", async () => {
    const expected = await plain("personal_records", {});
    const h = serve(async () => vaultOf());

    const created = await callTool(h, "personal_records", {});

    expect(created.error).toBeUndefined();
    expect(created.result).toMatchObject({
      resultType: "task",
      status: "working",
      ttlMs: expect.any(Number),
      pollIntervalMs: 1,
    });
    expect(created.result?.createdAt).toEqual(expect.any(String));
    const taskId = String(created.result?.taskId);

    const done = await settle(h, taskId);

    expect(done.result).toMatchObject({
      resultType: "complete",
      taskId,
      status: "completed",
    });
    expect(done.result?.result).toMatchObject({
      content: expected.content,
      structuredContent: expected.structuredContent,
    });
    expect(
      (expected.structuredContent as { records: unknown[] }).records,
    ).toHaveLength(2);
  });

  it("runs exercise_progress over more than four weeks as a task with the plain call's result", async () => {
    const args = {
      exercise: "BP",
      type: "heaviest",
      from: "2024-01-01",
      to: "2024-03-01",
    };
    const expected = await plain("exercise_progress", args);
    const h = serve(async () => vaultOf());

    const created = await callTool(h, "exercise_progress", args);
    expect(created.result).toMatchObject({
      resultType: "task",
      status: "working",
    });
    const done = await settle(h, String(created.result?.taskId));

    expect(done.result?.status).toBe("completed");
    expect(done.result?.result).toMatchObject({
      content: expected.content,
      structuredContent: expected.structuredContent,
    });
    expect(expected.structuredContent).toMatchObject({
      exercise: "Bench Press",
      points: [
        { day: "2024-01-08", value: 80 },
        { day: "2024-01-10", value: 85 },
      ],
    });
  });

  it("runs exercise_progress with no from (the whole history) as a task", async () => {
    const h = serve(async () => vaultOf());

    const created = await callTool(h, "exercise_progress", {
      exercise: "Squat",
    });

    expect(created.result).toMatchObject({ resultType: "task" });
  });

  it.each([
    [
      "exercise_progress over four weeks",
      "exercise_progress",
      { exercise: "Squat", from: "2024-01-01", to: "2024-01-29" },
    ],
    [
      "personal_records of one exercise",
      "personal_records",
      { exercise: "Squat" },
    ],
    ["last_sets", "last_sets", { exercise: "Squat" }],
  ])(
    "answers %s directly even when the client takes tasks",
    async (_label, name, args) => {
      const h = serve(async () => vaultOf());

      const response = await callTool(h, name, args);

      expect(response.result?.resultType).toBe("complete");
      expect(response.result?.taskId).toBeUndefined();
      expect(response.result?.structuredContent).toBeDefined();
    },
  );

  it.each([
    ["personal_records", {}],
    [
      "exercise_progress",
      { exercise: "BP", from: "2024-01-01", to: "2024-03-01" },
    ],
  ])(
    "without the tasks capability creates no task: %s returns the plain result",
    async (name, args) => {
      const expected = await plain(name, args);
      const h = serve(async () => vaultOf());

      const response = await callTool(h, name, args, {});

      expect(response.result?.resultType).toBe("complete");
      expect(response.result?.taskId).toBeUndefined();
      expect(response.result?.status).toBeUndefined();
      expect(response.result?.structuredContent).toEqual(
        expected.structuredContent,
      );
    },
  );

  it("cancels a working task: it reaches cancelled, reads no log and writes nothing", async () => {
    const vault = vaultOf();
    const storage = vault.storage as InMemoryLogStorage;
    const read = jest.spyOn(storage, "read");
    const writes = [
      jest.spyOn(storage, "process"),
      jest.spyOn(storage, "create"),
      jest.spyOn(storage, "backup"),
    ];
    let release = () => {};
    const opened = new Promise<void>(
      (resolve) => (release = resolve),
    );
    const h = serve(async () => {
      await opened;
      return vault;
    });

    const created = await callTool(h, "personal_records", {});
    const taskId = String(created.result?.taskId);
    expect(created.result?.status).toBe("working");

    const cancelled = await rawRequest(
      h,
      "tasks/cancel",
      { taskId },
      TASKS_CAPABILITIES,
    );
    expect(cancelled.error).toBeUndefined();
    expect(cancelled.result).toMatchObject({
      resultType: "complete",
    });

    release();
    const done = await settle(h, taskId);

    expect(done.result).toMatchObject({
      taskId,
      status: "cancelled",
    });
    expect(done.result?.result).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(storage.content).toBe(LOG);
  });

  it("leaves a finished task as it is when it is cancelled", async () => {
    const h = serve(async () => vaultOf());
    const created = await callTool(h, "personal_records", {});
    const taskId = String(created.result?.taskId);
    await settle(h, taskId);

    await rawRequest(
      h,
      "tasks/cancel",
      { taskId },
      TASKS_CAPABILITIES,
    );

    expect((await settle(h, taskId)).result?.status).toBe(
      "completed",
    );
  });

  it("completes with the tool error a plain call gives when the vault can't be read", async () => {
    const h = serve(async () => {
      throw new Error("Vault not found: /nowhere");
    });

    const created = await callTool(h, "personal_records", {});
    const done = await settle(h, String(created.result?.taskId));

    expect(done.result?.status).toBe("completed");
    expect(done.result?.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Vault not found: /nowhere" }],
    });
  });

  it("answers an unknown task id with invalid params", async () => {
    const h = serve(async () => vaultOf());

    for (const method of ["tasks/get", "tasks/cancel"]) {
      const response = await rawRequest(
        h,
        method,
        { taskId: "nope" },
        TASKS_CAPABILITIES,
      );
      expect(response.error?.code).toBe(-32602);
    }
  });

  it("forgets a task once its ttl has passed", async () => {
    let now = new Date("2024-02-01T10:00:00.000Z");
    const h = serve(async () => vaultOf(), {
      ttlMs: 60_000,
      now: () => now,
    });
    const created = await callTool(h, "personal_records", {});
    const taskId = String(created.result?.taskId);
    expect(created.result?.ttlMs).toBe(60_000);
    expect((await settle(h, taskId)).result?.status).toBe(
      "completed",
    );

    now = new Date("2024-02-01T10:01:00.000Z");

    const response = await rawRequest(
      h,
      "tasks/get",
      { taskId },
      TASKS_CAPABILITIES,
    );
    expect(response.error?.code).toBe(-32602);
  });

  it("refuses to cancel a task whose ttl has passed", async () => {
    let now = new Date("2024-02-01T10:00:00.000Z");
    const h = serve(async () => vaultOf(), {
      ttlMs: 60_000,
      now: () => now,
    });
    const created = await callTool(h, "personal_records", {});
    const taskId = String(created.result?.taskId);
    await settle(h, taskId);

    now = new Date("2024-02-01T10:01:00.000Z");

    const response = await rawRequest(
      h,
      "tasks/cancel",
      { taskId },
      TASKS_CAPABILITIES,
    );
    expect(response.error?.code).toBe(-32602);
  });

  it("refuses tasks/get from a request that doesn't declare tasks", async () => {
    const h = serve(async () => vaultOf());
    const created = await callTool(h, "personal_records", {});

    const response = await rawRequest(
      h,
      "tasks/get",
      { taskId: String(created.result?.taskId) },
      {},
    );

    expect(response.error?.code).toBe(-32021);
  });

  it("asks about an unmatched name before it starts the task, then runs it on the picked page", async () => {
    const h = serve(async () => vaultOf());
    const capabilities = {
      ...TASKS_CAPABILITIES,
      elicitation: { form: {} },
    };
    const args = {
      exercise: "Bench Pres",
      from: "2024-01-01",
      to: "2024-03-01",
    };

    const asked = await callTool(
      h,
      "exercise_progress",
      args,
      capabilities,
    );

    expect(asked.result?.resultType).toBe("input_required");
    expect(asked.result?.taskId).toBeUndefined();
    const form = asked.result?.inputRequests as Record<
      string,
      {
        params: {
          requestedSchema: {
            properties: {
              exercise: { oneOf: Array<{ const: string }> };
            };
          };
        };
      }
    >;
    const page =
      form.exercise.params.requestedSchema.properties.exercise
        .oneOf[0].const;

    const answered = await rawRequest(
      h,
      "tools/call",
      {
        name: "exercise_progress",
        arguments: args,
        inputResponses: {
          exercise: { action: "accept", content: { exercise: page } },
        },
      },
      capabilities,
    );

    expect(answered.result?.resultType).toBe("task");
    const done = await settle(h, String(answered.result?.taskId));
    expect(done.result?.status).toBe("completed");
    expect(done.result?.result).toMatchObject({
      structuredContent: {
        exercise: "Bench Press",
        points: [
          { day: "2024-01-08", value: 80 },
          { day: "2024-01-10", value: 85 },
        ],
      },
    });
  });
});

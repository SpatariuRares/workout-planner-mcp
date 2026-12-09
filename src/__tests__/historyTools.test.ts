import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { InMemoryLogStorage } from "@app/services/data/__tests__/InMemoryLogStorage";
import { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import type {
  WorkoutChartsSettings,
  WorkoutLogData,
} from "@app/types/WorkoutLogData";
import { WorkoutLogFile } from "@app/services/data/WorkoutLogFile";
import { WorkoutEventBus } from "@app/services/events/WorkoutEventBus";
import {
  TrainingHistory,
  trendOf,
} from "@app/services/history/TrainingHistory";
import { round2 } from "@app/utils/round2";
import { fakeVaultNotes } from "./fakeVaultNotes";
import { connect, type Connection } from "./mcpClient";

const HEADER =
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit,blockId";

/** Two weeks of training; "bp" is an alias of Bench Press */
const LOG = [
  HEADER,
  // Week of Monday 2024-01-08
  "2024-01-08T09:00:00.000Z,Bench Press,8,60,480,,Push,1704704400000,,warmup,kg,",
  "2024-01-08T09:05:00.000Z,Bench Press,8,80,640,,Push,1704704700000,,,kg,b1",
  "2024-01-08T09:10:00.000Z,Squat,5,100,500,,Push,1704705000000,,,kg,",
  "2024-01-10T09:00:00.000Z,bp,6,85,510,,Push,1704877200000,,,kg,b1",
  "2024-01-10T09:05:00.000Z,Bench Press,10,70,700,,Push,1704877500000,,,kg,b2",
  // Week of Monday 2024-01-15
  "2024-01-15T09:00:00.000Z,Bench Press,5,200,1000,,Push,1705309200000,,,lb,b1",
  "2024-01-15T09:05:00.000Z,Bench Press,3,120,360,,Push,1705309500000,,drop_set,kg,b1",
  "2024-01-17T09:00:00.000Z,Squat,5,110,550,,Legs,1705482000000,,,kg,",
].join("\n");

const NOTES = { "Exercises/Bench Press.md": { aliases: ["BP"] } };

function settings(fields: Partial<WorkoutChartsSettings> = {}): WorkoutChartsSettings {
  return { ...DEFAULT_SETTINGS, exerciseFolderPath: "Exercises", weightUnit: "kg", ...fields };
}

type Structured = Record<string, unknown>;

describe("history tools", () => {
  let connection: Connection | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
  });

  async function serve(csv: string | null = LOG) {
    const storage = new InMemoryLogStorage(csv);
    const vault = new FakeVault(NOTES);
    connection = await connect(async () => ({
      storage,
      library: vault.app,
      notes: fakeVaultNotes(vault),
      settings: settings(),
    }));
    return { client: connection.client, storage, vault };
  }

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await connection!.client.callTool({ name, arguments: args });
    expect(result.isError).toBeFalsy();
    return result.structuredContent as Structured;
  }

  /** The log as the plugin reads it, every set named after its page */
  async function rows(storage: InMemoryLogStorage): Promise<WorkoutLogData[]> {
    const read = await new WorkoutLogFile(storage, settings(), new WorkoutEventBus()).read();
    return read.map((row) =>
      row.exercise === "bp" ? { ...row, exercise: "Bench Press" } : row,
    );
  }

  it("lists the history tools, read-only and with an output schema", async () => {
    const { client } = await serve(null);

    expect((await client.discover()).capabilities.tools).toBeDefined();
    const { tools } = await client.listTools();
    for (const name of ["last_time", "exercise_progress", "weekly_volume", "personal_records"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.outputSchema).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    }
  });

  describe("last_time", () => {
    it("gives the previous training day with all its sets, aliases included", async () => {
      await serve();

      const result = await call("last_time", { exercise: "BP" });

      expect(result).toMatchObject({ exercise: "Bench Press", unit: "kg", day: "2024-01-15" });
      expect((result.sets as Structured[]).map((s) => [s.reps, s.weight])).toEqual([
        [5, 90.72],
        [3, 120],
      ]);
    });

    it("gives a workout-sets block's own last time", async () => {
      const { storage } = await serve(
        LOG.split("\n").slice(0, 6).join("\n"), // up to the 10th
      );

      const result = await call("last_time", { exercise: "Bench Press", block: "b2" });

      expect(result.day).toBe("2024-01-10");
      expect((result.sets as Structured[]).map((s) => s.reps)).toEqual([10]);
      const expected = new TrainingHistory(await rows(storage)).previousDay(
        "Bench Press",
        "2099-01-01",
        { block: "b2" },
      );
      expect((result.sets as Structured[]).map((s) => s.timestamp)).toEqual(
        expected?.sets.map((s) => s.timestamp),
      );
    });

    it("gives no day for an exercise never done", async () => {
      await serve();

      expect(await call("last_time", { exercise: "Deadlift" })).toMatchObject({
        exercise: "Deadlift",
        sets: [],
      });
    });
  });

  describe("exercise_progress", () => {
    it("gives the heaviest set of each day with the chart's trend", async () => {
      const { storage } = await serve();

      const result = await call("exercise_progress", { exercise: "bp", type: "heaviest" });

      expect(result.points).toEqual([
        { day: "2024-01-08", value: 80 },
        { day: "2024-01-10", value: 85 },
        { day: "2024-01-15", value: 120 },
      ]);
      const history = new TrainingHistory(await rows(storage));
      expect((result.points as Structured[]).map((p) => p.value)).toEqual(
        history.heaviestPerDay("Bench Press"),
      );
      expect(result.trend).toMatchObject({ direction: "up" });
      expect(result.trend).toEqual(trendOf(history.heaviestPerDay("Bench Press")));
    });

    it("gives the volume of each day within from and to", async () => {
      const { storage } = await serve();

      const result = await call("exercise_progress", {
        exercise: "Bench Press",
        type: "volume",
        from: "2024-01-10",
        to: "2024-01-15",
      });

      expect(result.points).toEqual([
        { day: "2024-01-10", value: 1210 },
        { day: "2024-01-15", value: 813.6 },
      ]);
      const inRange = (await rows(storage)).filter(
        (r) => r.exercise === "Bench Press" && r.date >= "2024-01-10",
      );
      expect((result.points as Structured[]).map((p) => p.value)).toEqual([
        ...new TrainingHistory(inRange).volumeByDay().values(),
      ]);
    });

    it("gives the estimated 1RM of each day, warm-up and drop sets left out", async () => {
      const { storage } = await serve();

      const result = await call("exercise_progress", { exercise: "Bench Press", type: "e1rm" });

      const expected = new TrainingHistory(await rows(storage)).estimatedOneRepMaxPerDay(
        "Bench Press",
      );
      expect(result.points).toEqual(
        [...expected].map(([day, value]) => ({ day, value: round2(value) })),
      );
      expect((result.points as Structured[]).map((p) => p.day)).toEqual([
        "2024-01-08",
        "2024-01-10",
        "2024-01-15",
      ]);
      expect((result.points as Structured[])[2].value).toBe(105.84);
    });

    it("gives no points and no trend for an exercise never done", async () => {
      await serve();

      const result = await call("exercise_progress", { exercise: "Deadlift", type: "volume" });

      expect(result.points).toEqual([]);
      expect(result.trend).toBeUndefined();
    });
  });

  describe("weekly_volume", () => {
    it("gives the calendar week's volume per day and per exercise page", async () => {
      const { storage } = await serve();

      const result = await call("weekly_volume", { week: "2024-01-10" });

      expect(result).toMatchObject({
        weekStart: "2024-01-08",
        weekEnd: "2024-01-14",
        unit: "kg",
        total: 2830,
        days: [
          { day: "2024-01-08", volume: 1620 },
          { day: "2024-01-10", volume: 1210 },
        ],
        exercises: [
          { exercise: "Bench Press", volume: 2330 },
          { exercise: "Squat", volume: 500 },
        ],
      });
      const week = (await rows(storage)).filter((r) => r.date < "2024-01-15");
      expect((result.days as Structured[]).map((d) => d.volume)).toEqual([
        ...new TrainingHistory(week).volumeByDay().values(),
      ]);
    });

    it("counts lb sets in the settings unit", async () => {
      await serve();

      const result = await call("weekly_volume", { week: "2024-01-21" });

      expect(result).toMatchObject({
        weekStart: "2024-01-15",
        days: [
          { day: "2024-01-15", volume: 813.6 },
          { day: "2024-01-17", volume: 550 },
        ],
      });
    });
  });

  describe("personal_records", () => {
    it("gives an exercise's record, warm-up and drop sets left out", async () => {
      const { storage } = await serve();

      const result = await call("personal_records", { exercise: "BP" });

      expect(result.records).toEqual([
        expect.objectContaining({
          exercise: "Bench Press",
          weight: 90.72,
          reps: 5,
          day: "2024-01-15",
        }),
      ]);
      const pr = new TrainingHistory(await rows(storage)).personalRecord("Bench Press");
      expect((result.records as Structured[])[0]).toMatchObject({
        weight: pr?.weight,
        reps: pr?.reps,
        day: pr?.day,
      });
    });

    it("gives every exercise's record when none is named", async () => {
      await serve();

      const result = await call("personal_records");

      expect(
        (result.records as Structured[]).map((r) => [r.exercise, r.weight, r.reps]),
      ).toEqual([
        ["Bench Press", 90.72, 5],
        ["Squat", 110, 5],
      ]);
    });

    it("gives one record for an exercise with no page logged with different case", async () => {
      await serve(
        [
          LOG,
          "2024-01-18T09:00:00.000Z,Deadlift,5,140,700,,Legs,1705568400000,,,kg,",
          "2024-01-19T09:00:00.000Z,deadlift,5,150,750,,Legs,1705654800000,,,kg,",
        ].join("\n"),
      );

      const result = await call("personal_records");

      expect(
        (result.records as Structured[]).map((r) => [r.exercise, r.weight]),
      ).toEqual([
        ["Bench Press", 90.72],
        ["Deadlift", 150],
        ["Squat", 110],
      ]);
    });
  });

  describe("figures", () => {
    // 2000.1 + 2512.2 is 4512.299999999999 in floating point
    const ODD = [
      HEADER,
      "2024-01-08T09:00:00.000Z,Squat,1,2000.1,2000.1,,Legs,1704704400000,,,kg,",
      "2024-01-08T09:05:00.000Z,Squat,1,2512.2,2512.2,,Legs,1704704700000,,,kg,",
    ].join("\n");

    it("rounds a week's sums and writes them in the plugin's number format", async () => {
      await serve(ODD);

      const result = await connection!.client.callTool({
        name: "weekly_volume",
        arguments: { week: "2024-01-08" },
      });

      expect(result.structuredContent).toMatchObject({
        total: 4512.3,
        days: [{ day: "2024-01-08", volume: 4512.3 }],
        exercises: [{ exercise: "Squat", volume: 4512.3 }],
      });
      expect(result.content).toEqual([
        { type: "text", text: "Week of 2024-01-08: 4,512.3 kg\nSquat: 4,512.3 kg" },
      ]);
    });

    it("rounds a day's volume in exercise_progress", async () => {
      await serve(ODD);

      const result = await connection!.client.callTool({
        name: "exercise_progress",
        arguments: { exercise: "Squat", type: "volume", from: "2024-01-08", to: "2024-01-09" },
      });

      expect((result.structuredContent as Structured).points).toEqual([
        { day: "2024-01-08", value: 4512.3 },
      ]);
      expect(result.content).toEqual([
        {
          type: "text",
          text:
            'No exercise page is named "Squat"; using the name as typed.\n' +
            "volume of Squat per day (kg):\n2024-01-08: 4,512.3",
        },
      ]);
    });
  });

  describe("days", () => {
    it.each([
      ["weekly_volume", { week: "2026-02-30" }],
      ["exercise_progress", { exercise: "Squat", from: "2026-13-01" }],
      ["exercise_progress", { exercise: "Squat", to: "2026-02-30" }],
    ])("refuses an impossible day in %s", async (name, args) => {
      await serve();

      const result = await connection!.client.callTool({ name, arguments: args });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/2026-(02-30|13-01)/);
    });
  });

  it("every tool gives empty results on an empty log", async () => {
    await serve(null);

    expect(await call("last_time", { exercise: "Squat" })).toMatchObject({ sets: [] });
    expect(await call("exercise_progress", { exercise: "Squat", type: "heaviest" })).toMatchObject({
      points: [],
    });
    expect(await call("weekly_volume", { week: "2024-01-10" })).toMatchObject({
      total: 0,
      days: [],
      exercises: [],
    });
    expect(await call("personal_records")).toEqual({ unit: "kg", records: [] });
  });

  it("every tool leaves the log and the vault unchanged", async () => {
    const { storage, vault } = await serve();
    const before = vault.paths().map((p) => [p, vault.frontmatter(p), vault.content(p)]);

    await call("last_time", { exercise: "BP", block: "b1" });
    await call("exercise_progress", { exercise: "BP", type: "e1rm" });
    await call("weekly_volume", { week: "2024-01-10" });
    await call("personal_records");

    expect(storage.content).toBe(LOG);
    expect(storage.backups).toEqual([]);
    expect(vault.paths().map((p) => [p, vault.frontmatter(p), vault.content(p)])).toEqual(
      before,
    );
  });
});

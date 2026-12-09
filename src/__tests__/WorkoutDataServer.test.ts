import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { InMemoryLogStorage } from "@app/services/data/__tests__/InMemoryLogStorage";
import { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import type { WorkoutChartsSettings } from "@app/types/WorkoutLogData";
import { WorkoutLogFile } from "@app/services/data/WorkoutLogFile";
import { WorkoutEventBus } from "@app/services/events/WorkoutEventBus";
import { TrainingHistory } from "@app/services/history/TrainingHistory";
import { fakeVaultNotes } from "./fakeVaultNotes";
import { connect, type Connection } from "./mcpClient";

const HEADER =
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit";

function settings(fields: Partial<WorkoutChartsSettings> = {}): WorkoutChartsSettings {
  return { ...DEFAULT_SETTINGS, exerciseFolderPath: "Exercises", ...fields };
}

describe("WorkoutDataServer", () => {
  let connection: Connection | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
  });

  async function serve(
    csv: string | null,
    notes: ConstructorParameters<typeof FakeVault>[0] = {},
    fields: Partial<WorkoutChartsSettings> = {},
  ) {
    const storage = new InMemoryLogStorage(csv);
    const vault = new FakeVault(notes);
    connection = await connect(async () => ({
      storage,
      library: vault.app,
      notes: fakeVaultNotes(vault),
      settings: settings(fields),
    }));
    return { client: connection.client, storage, vault };
  }

  it("answers server/discover and lists last_sets with an output schema", async () => {
    const { client } = await serve(null);

    const discovered = await client.discover();
    expect(discovered.capabilities.tools).toBeDefined();

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "last_sets");
    expect(tool?.outputSchema).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  });

  describe("last_sets", () => {
    // Written out of order: the 16th is before the 15th in the file
    const LOG = [
      HEADER,
      "2024-01-16T10:00:00.000Z,Bench Press,6,85,510,,Push,1705399200000,,,kg",
      "2024-01-15T10:00:00.000Z,Bench Press,8,80,640,,Push,1705312800000,,,kg",
      "2024-01-15T10:05:00.000Z,Bench Press,8,80,640,,Push,1705313100000,,,kg",
      "2024-01-15T10:10:00.000Z,Squat,5,120,600,,Legs,1705313400000,,,kg",
      "2024-01-16T10:05:00.000Z,Bench Press,5,85,425,,Push,1705399500000,last one,,kg",
    ].join("\n");

    async function lastSets(client: Connection["client"], args: Record<string, unknown>) {
      const result = await client.callTool({ name: "last_sets", arguments: args });
      expect(result.isError).toBeFalsy();
      return result.structuredContent as {
        exercise: string;
        sets: Array<Record<string, unknown>>;
      };
    }

    it("gives the last n sets in set order, as TrainingHistory orders them", async () => {
      const { client, storage } = await serve(LOG);

      const { exercise, sets } = await lastSets(client, { exercise: "Bench Press", n: 3 });

      expect(exercise).toBe("Bench Press");
      expect(sets.map((s) => s.timestamp)).toEqual([
        1705313100000, 1705399200000, 1705399500000,
      ]);
      expect(sets[2]).toMatchObject({ reps: 5, weight: 85, volume: 425, notes: "last one" });

      const rows = await new WorkoutLogFile(storage, settings(), new WorkoutEventBus()).read();
      const expected = new TrainingHistory(rows).setsOf("Bench Press").slice(-3);
      expect(sets.map((s) => s.timestamp)).toEqual(expected.map((s) => s.timestamp));
    });

    it("resolves an alias to its page, with the sets logged under the alias", async () => {
      const log = [
        LOG,
        "2024-01-17T10:00:00.000Z,bp,4,90,360,,Push,1705485600000,,,kg",
      ].join("\n");
      const { client } = await serve(log, {
        "Exercises/Bench Press.md": { aliases: ["BP", "Panca piana"] },
      });

      const { exercise, sets } = await lastSets(client, { exercise: "panca piana", n: 2 });

      expect(exercise).toBe("Bench Press");
      expect(sets.map((s) => [s.exercise, s.reps, s.weight])).toEqual([
        ["Bench Press", 5, 85],
        ["bp", 4, 90],
      ]);
    });

    it("gives lb sets in a kg setting, with the weight and unit as entered", async () => {
      const log = [
        HEADER,
        "2024-01-15T10:00:00.000Z,Bench Press,5,225,1125,,Push,1705312800000,,,lb",
      ].join("\n");
      const { client } = await serve(log, {}, { weightUnit: "kg" });

      const result = await client.callTool({
        name: "last_sets",
        arguments: { exercise: "Bench Press", n: 1 },
      });

      expect(result.structuredContent).toMatchObject({
        unit: "kg",
        sets: [
          { reps: 5, weight: 102.06, volume: 510.3, enteredWeight: 225, enteredUnit: "lb" },
        ],
      });
    });

    it("changes neither the log nor any vault file", async () => {
      const notes = { "Exercises/Bench Press.md": { aliases: "BP" } };
      const { client, storage, vault } = await serve(LOG, notes);
      const before = vault.paths().map((p) => [p, vault.frontmatter(p), vault.content(p)]);

      await lastSets(client, { exercise: "BP", n: 2 });

      expect(storage.content).toBe(LOG);
      expect(storage.backups).toEqual([]);
      expect(vault.paths().map((p) => [p, vault.frontmatter(p), vault.content(p)])).toEqual(
        before,
      );
    });

    it("gives no sets when there is no log yet", async () => {
      const { client } = await serve(null);

      const { sets } = await lastSets(client, { exercise: "Squat", n: 5 });

      expect(sets).toEqual([]);
    });

    it("reports a log that can't be read as a tool error naming the problem", async () => {
      const { client, storage } = await serve(LOG);
      jest.spyOn(storage, "read").mockRejectedValue(new Error("EACCES: permission denied"));

      const result = await client.callTool({
        name: "last_sets",
        arguments: { exercise: "Bench Press" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text: "Can't read the workout log workout_logs.csv: EACCES: permission denied",
        },
      ]);
    });

    it("writes the weights of its text rounded, in the plugin's number format", async () => {
      const log = [
        HEADER,
        "2024-01-15T10:00:00.000Z,Bench Press,2,1000.3333,2000.6666,,Push,1705312800000,,,kg",
      ].join("\n");
      const { client } = await serve(log, { "Exercises/Bench Press.md": {} });

      const result = await client.callTool({
        name: "last_sets",
        arguments: { exercise: "Bench Press", n: 1 },
      });

      expect(result.content).toEqual([
        { type: "text", text: "Last 1 sets of Bench Press:\n2024-01-15: 2 × 1,000.33 kg" },
      ]);
    });

    it("reports a vault that can't be opened as a tool error naming the problem", async () => {
      connection = await connect(async () => {
        throw new Error("Vault not found: /nowhere");
      });

      const result = await connection.client.callTool({
        name: "last_sets",
        arguments: { exercise: "Squat" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "Vault not found: /nowhere" }]);
    });
  });
});

import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { InMemoryLogStorage } from "@app/services/data/__tests__/InMemoryLogStorage";
import { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import type {
  ElicitRequest,
  ElicitResult,
} from "@modelcontextprotocol/client";
import { fakeVaultNotes } from "./fakeVaultNotes";
import { connect, type Connection } from "./mcpClient";

const LOG = [
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit",
  "2024-01-15T10:00:00.000Z,Bench Press,8,80,640,,Push,1705312800000,,,kg",
  "2024-01-15T10:05:00.000Z,Panca,6,70,420,,Push,1705313100000,,,kg",
  "2024-01-16T10:00:00.000Z,Bench Pres,5,85,425,,Push,1705399200000,,,kg",
].join("\n");

const PAGES = {
  "Exercises/Bench Press.md": {
    aliases: ["BP", "Panca piana"],
    exercise_type: "strength",
  },
  "Exercises/Incline Bench Press.md": { aliases: "IBP" },
  "Exercises/Squat.md": {},
  // Two pages claim "Row", neither by file name: a conflict
  "Exercises/Barbell Row.md": { aliases: ["Row"] },
  "Exercises/Cable Row.md": { aliases: ["Row"] },
};

type Answer = (params: ElicitRequest["params"]) => ElicitResult;

interface Resolution {
  status: "page" | "conflict" | "unmatched";
  typed: string;
  answer?: string;
  page?: {
    name: string;
    path: string;
    aliases: string[];
    type?: string;
  };
  candidates?: Array<{ name: string }>;
  conflict?: { name: string; pages: Array<{ name: string }> };
}

const pick =
  (value: (params: ElicitRequest["params"]) => string): Answer =>
  (params) => ({
    action: "accept",
    content: { exercise: value(params) },
  });

/** The form's choices, as [value, label] */
function choices(
  params: ElicitRequest["params"],
): Array<[string, string]> {
  const schema = (
    params as {
      requestedSchema: { properties: Record<string, unknown> };
    }
  ).requestedSchema;
  const field = schema.properties.exercise as {
    oneOf: Array<{ const: string; title: string }>;
  };
  return field.oneOf.map((o) => [o.const, o.title]);
}
const valueOf =
  (label: string) => (params: ElicitRequest["params"]) =>
    choices(params).find(([, title]) => title === label)![0];

describe("exercise names", () => {
  let connection: Connection | undefined;
  let storage: InMemoryLogStorage;
  let vault: FakeVault;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
  });

  async function serve(
    answerForm?: Answer,
    era: "modern" | "legacy" = "modern",
  ) {
    storage = new InMemoryLogStorage(LOG);
    vault = new FakeVault(PAGES);
    connection = await connect(
      async () => ({
        storage,
        library: vault.app,
        notes: fakeVaultNotes(vault),
        settings: {
          ...DEFAULT_SETTINGS,
          exerciseFolderPath: "Exercises",
        },
      }),
      { answerForm, era },
    );
    return connection;
  }

  function snapshot() {
    return {
      log: storage.content,
      backups: [...storage.backups],
      notes: vault
        .paths()
        .map((p) => [p, vault.frontmatter(p), vault.content(p)]),
    };
  }

  async function call(name: string, args: Record<string, unknown>) {
    const result = await connection!.client.callTool({
      name,
      arguments: args,
    });
    expect(result.isError).toBeFalsy();
    return result;
  }

  describe("resolve_exercise", () => {
    async function resolve(name: string) {
      const result = await call("resolve_exercise", { name });
      return result.structuredContent as unknown as Resolution;
    }

    it("gives the page an alias finds: its name, aliases and type", async () => {
      await serve();

      expect(await resolve("panca piana")).toEqual({
        status: "page",
        typed: "panca piana",
        page: {
          name: "Bench Press",
          path: "Exercises/Bench Press.md",
          aliases: ["BP", "Panca piana"],
          type: "strength",
        },
      });
    });

    it("reports a name two pages claim as a conflict, naming both pages", async () => {
      await serve();

      const resolution = await resolve("row");

      expect(resolution.status).toBe("conflict");
      expect(resolution.page).toBeUndefined();
      expect(resolution.conflict?.pages.map((p) => p.name)).toEqual([
        "Barbell Row",
        "Cable Row",
      ]);
    });

    it("gives no page and the closest pages for a name that finds none", async () => {
      await serve();

      const resolution = await resolve("Bench Pres");

      expect(resolution).toMatchObject({
        status: "unmatched",
        typed: "Bench Pres",
      });
      expect(resolution.candidates?.[0].name).toBe("Bench Press");
      expect(resolution.candidates?.map((c) => c.name)).not.toContain(
        "Squat",
      );
    });

    it("never asks the user, even when the client could answer a form", async () => {
      const { elicitations } = await serve(() => ({
        action: "cancel",
      }));

      await resolve("Bench Pres");

      expect(elicitations).toEqual([]);
    });
  });

  describe("an unmatched name in a read tool (last_sets)", () => {
    async function lastSets(exercise: string) {
      const result = await call("last_sets", { exercise, n: 5 });
      return result as typeof result & {
        structuredContent: {
          exercise: string;
          resolution: Resolution;
          sets: Array<{ exercise: string; reps: number }>;
        };
      };
    }

    it("asks once in a flat form: the closest pages, a new page or keep as typed", async () => {
      const { elicitations } = await serve(
        pick(valueOf("Keep as typed")),
      );

      await lastSets("Bench Pres");

      expect(elicitations).toHaveLength(1);
      const [form] = elicitations;
      expect(form.mode ?? "form").toBe("form");
      const schema = (
        form as {
          requestedSchema: {
            properties: Record<string, Record<string, unknown>>;
          };
        }
      ).requestedSchema;
      for (const field of Object.values(schema.properties)) {
        expect(["string", "number", "integer", "boolean"]).toContain(
          field.type,
        );
        expect(field.format).toBeUndefined();
        expect(field.properties).toBeUndefined();
        expect(field.items).toBeUndefined();
      }
      expect(choices(form).map(([, label]) => label)).toEqual([
        "Bench Press",
        "Create a new page",
        "Keep as typed",
      ]);
      expect(JSON.stringify(form)).not.toMatch(
        /password|token|secret|credential/i,
      );
    });

    it("continues with the picked page and its sets", async () => {
      await serve(pick(valueOf("Bench Press")));
      const before = snapshot();

      const { structuredContent } = await lastSets("Bench Pres");

      expect(structuredContent.exercise).toBe("Bench Press");
      expect(structuredContent.resolution).toMatchObject({
        status: "page",
        typed: "Bench Pres",
        answer: "page",
        page: { name: "Bench Press" },
      });
      expect(structuredContent.sets.map((s) => s.exercise)).toEqual([
        "Bench Press",
      ]);
      expect(snapshot()).toEqual(before);
    });

    it.each([
      [
        "Create a new page",
        pick(valueOf("Create a new page")),
        "new_page",
      ],
      [
        "Keep as typed",
        pick(valueOf("Keep as typed")),
        "keep_as_typed",
      ],
      [
        "decline",
        (() => ({ action: "decline" })) as Answer,
        "declined",
      ],
      [
        "cancel",
        (() => ({ action: "cancel" })) as Answer,
        "cancelled",
      ],
    ])(
      "continues on the name as typed after %s, and says so",
      async (_label, answer, expected) => {
        await serve(answer);
        const before = snapshot();

        const result = await lastSets("Bench Pres");

        expect(result.structuredContent.exercise).toBe("Bench Pres");
        expect(result.structuredContent.resolution).toMatchObject({
          status: "unmatched",
          typed: "Bench Pres",
          answer: expected,
        });
        expect(
          result.structuredContent.sets.map((s) => s.reps),
        ).toEqual([5]);
        const text = (result.content as Array<{ text: string }>)
          .map((c) => c.text)
          .join("\n");
        expect(text).toContain(
          'No exercise page is named "Bench Pres"',
        );
        expect(snapshot()).toEqual(before);
      },
    );

    it("sends no form to a client without form elicitation and gives the candidates", async () => {
      await serve();

      const { structuredContent } = await lastSets("Bench Pres");

      expect(structuredContent.exercise).toBe("Bench Pres");
      expect(structuredContent.resolution.answer).toBeUndefined();
      expect(
        structuredContent.resolution.candidates?.map((c) => c.name),
      ).toEqual(["Bench Press"]);
    });

    it("never asks about a name two pages claim, and reports the conflict", async () => {
      const { elicitations } = await serve(
        pick(valueOf("Keep as typed")),
      );

      const { structuredContent } = await lastSets("Row");

      expect(elicitations).toEqual([]);
      expect(structuredContent.resolution.status).toBe("conflict");
      expect(
        structuredContent.resolution.conflict?.pages.map(
          (p) => p.name,
        ),
      ).toEqual(["Barbell Row", "Cable Row"]);
    });

    it("asks nothing for a name a page answers to", async () => {
      const { elicitations } = await serve(
        pick(valueOf("Keep as typed")),
      );

      const { structuredContent } = await lastSets("BP");

      expect(elicitations).toEqual([]);
      expect(structuredContent.resolution).toMatchObject({
        status: "page",
        typed: "BP",
        page: { name: "Bench Press" },
      });
      expect(structuredContent.resolution.answer).toBeUndefined();
    });

    describe("from a 2025-era client", () => {
      it("asks through elicitation/create and continues on the answer", async () => {
        const { elicitations } = await serve(
          pick(valueOf("Bench Press")),
          "legacy",
        );

        const { structuredContent } = await lastSets("Bench Pres");

        expect(elicitations).toHaveLength(1);
        expect(structuredContent.resolution).toMatchObject({
          status: "page",
          answer: "page",
        });
        expect(structuredContent.exercise).toBe("Bench Press");
      });

      it("gives the candidates when the client declared no elicitation", async () => {
        await serve(undefined, "legacy");

        const { structuredContent } = await lastSets("Bench Pres");

        expect(
          structuredContent.resolution.candidates?.map((c) => c.name),
        ).toEqual(["Bench Press"]);
      });
    });
  });

  /** The other read tools that take an exercise name, and the name each read with */
  describe.each([
    ["last_time", {}, (r: Record<string, unknown>) => r.exercise],
    [
      "exercise_progress",
      {},
      (r: Record<string, unknown>) => r.exercise,
    ],
    [
      "personal_records",
      {},
      (r: Record<string, unknown>) =>
        (r.records as Array<{ exercise: string }>)[0]?.exercise,
    ],
  ])(
    "%s resolves its exercise name the same way",
    (tool, extra, readWith) => {
      async function run(exercise: string) {
        const result = await call(tool, { exercise, ...extra });
        return result.structuredContent as Record<string, unknown> & {
          resolution: Resolution;
        };
      }

      it("continues with the page picked in the form, writing nothing", async () => {
        const { elicitations } = await serve(
          pick(valueOf("Bench Press")),
        );
        const before = snapshot();

        const result = await run("Bench Pres");

        expect(elicitations).toHaveLength(1);
        expect(result.resolution).toMatchObject({
          status: "page",
          answer: "page",
          typed: "Bench Pres",
        });
        expect(readWith(result)).toBe("Bench Press");
        expect(snapshot()).toEqual(before);
      });

      it("continues on the name as typed when the user cancels, and says so", async () => {
        await serve(() => ({ action: "cancel" }));

        const result = await run("Bench Pres");

        expect(result.resolution).toMatchObject({
          status: "unmatched",
          answer: "cancelled",
        });
        expect(readWith(result)).toBe("Bench Pres");
      });

      it("gives the candidates and sends no form without form elicitation", async () => {
        await serve();

        const result = await run("Bench Pres");

        expect(result.resolution.answer).toBeUndefined();
        expect(
          result.resolution.candidates?.map((c) => c.name),
        ).toEqual(["Bench Press"]);
      });

      it("reports a conflict and asks nothing", async () => {
        const { elicitations } = await serve(
          pick(valueOf("Keep as typed")),
        );

        const result = await run("Row");

        expect(elicitations).toEqual([]);
        expect(result.resolution.status).toBe("conflict");
      });
    },
  );
});

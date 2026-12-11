import * as YAML from "yaml";
import { resolveLinkpath, rewriteLinksForMove } from "../fs/vaultLinks";

const FROM = "Workouts/Day 1.md";
const TO = "Archive/2026-12-10/Day 1.md";

/** The vault before the move */
const PATHS = [
  FROM,
  "Workouts/Day 2.md",
  "Workouts/Plan.md",
  "Notes/Journal.md",
  "Notes/Day 1 notes.md",
  "Home.md",
  "Archive/2026-12-10/.keep",
];

/** The text of a note at `notePath` after Day 1 moved */
function moved(content: string, notePath = "Notes/Journal.md", paths = PATHS): string {
  return rewriteLinksForMove(content, notePath, { from: FROM, to: TO }, paths);
}

describe("resolveLinkpath", () => {
  it("finds a note by name, by vault path and by a path relative to the linking note", () => {
    expect(resolveLinkpath("Day 1", "Home.md", PATHS)).toBe(FROM);
    expect(resolveLinkpath("day 1", "Home.md", PATHS)).toBe(FROM);
    expect(resolveLinkpath("Workouts/Day 1", "Home.md", PATHS)).toBe(FROM);
    expect(resolveLinkpath("Workouts/Day 1.md", "Home.md", PATHS)).toBe(FROM);
    expect(resolveLinkpath("../Workouts/Day 1.md", "Notes/Journal.md", PATHS)).toBe(FROM);
    expect(resolveLinkpath("./Day 2.md", "Workouts/Plan.md", PATHS)).toBe("Workouts/Day 2.md");
  });

  it("prefers the note in the linking note's folder, then the shortest path", () => {
    const paths = ["A/Note.md", "B/Note.md", "Note.md"];
    expect(resolveLinkpath("Note", "B/Other.md", paths)).toBe("B/Note.md");
    expect(resolveLinkpath("Note", "C/Other.md", paths)).toBe("Note.md");
    expect(resolveLinkpath("Note", "C/Other.md", ["B/Note.md", "A/Note.md"])).toBe("A/Note.md");
  });

  it("gives nothing for a link no note answers to", () => {
    expect(resolveLinkpath("Day 9", "Home.md", PATHS)).toBeUndefined();
  });
});

describe("rewriteLinksForMove", () => {
  it("rewrites a wikilink to the moved note's path, keeping the text it showed", () => {
    expect(moved("See [[Day 1]] today.")).toBe(
      "See [[Archive/2026-12-10/Day 1|Day 1]] today.",
    );
  });

  it("keeps an alias, a heading and a block reference", () => {
    expect(moved("[[Day 1|Legs]] [[Day 1#Squat]] [[Day 1#^abc|x]]")).toBe(
      "[[Archive/2026-12-10/Day 1|Legs]] " +
        "[[Archive/2026-12-10/Day 1#Squat|Day 1 > Squat]] " +
        "[[Archive/2026-12-10/Day 1#^abc|x]]",
    );
  });

  it("rewrites links written as a vault path or with .md, keeping the .md", () => {
    expect(moved("[[Workouts/Day 1]] [[Day 1.md]]")).toBe(
      "[[Archive/2026-12-10/Day 1|Workouts/Day 1]] [[Archive/2026-12-10/Day 1.md|Day 1.md]]",
    );
  });

  it("rewrites an embed without giving it an alias", () => {
    expect(moved("![[Day 1]]\n![[Day 1#Squat]]")).toBe(
      "![[Archive/2026-12-10/Day 1]]\n![[Archive/2026-12-10/Day 1#Squat]]",
    );
  });

  it("uses an escaped pipe for a link in a table row", () => {
    expect(moved("| Day | Note |\n| --- | --- |\n| Mon | [[Day 1]] |")).toBe(
      "| Day | Note |\n| --- | --- |\n| Mon | [[Archive/2026-12-10/Day 1\\|Day 1]] |",
    );
    expect(moved("| [[Day 1\\|Legs]] |")).toBe("| [[Archive/2026-12-10/Day 1\\|Legs]] |");
  });

  it("rewrites markdown links relative to the linking note, URL-encoded", () => {
    expect(moved("[legs](../Workouts/Day%201.md) [l](Workouts/Day%201.md)", "Notes/Journal.md")).toBe(
      "[legs](../Archive/2026-12-10/Day%201.md) [l](../Archive/2026-12-10/Day%201.md)",
    );
    expect(moved("[legs](Workouts/Day%201.md#Squat)", "Home.md")).toBe(
      "[legs](Archive/2026-12-10/Day%201.md#Squat)",
    );
    expect(moved("![x](<Workouts/Day 1.md>) [y](Day%201 \"title\")", "Home.md")).toBe(
      "![x](<Archive/2026-12-10/Day 1.md>) [y](Archive/2026-12-10/Day%201 \"title\")",
    );
  });

  it("encodes the parentheses of an archive folder named with ' (2)'", () => {
    const to = "Archive/2026-12-10 (2)/Day 1.md";
    expect(
      rewriteLinksForMove("[l](Workouts/Day%201.md)", "Home.md", { from: FROM, to }, PATHS),
    ).toBe("[l](Archive/2026-12-10%20%282%29/Day%201.md)");
    // and a link to it still resolves after the move
    expect(resolveLinkpath("Archive/2026-12-10 (2)/Day 1.md", "Home.md", [to])).toBe(to);
  });

  it("leaves external links, self links and links to other notes alone", () => {
    const text =
      "[site](https://example.com/Day%201.md) [[#Squat]] [top](#Squat) [[Day 2]] [[Day 1 notes]] [[Day 9]]";
    expect(moved(text)).toBe(text);
  });

  it("leaves links inside fenced code and inline code alone", () => {
    const text = [
      "```",
      "[[Day 1]]",
      "```",
      "~~~~markdown",
      "[l](Workouts/Day%201.md)",
      "~~~~",
      "> ```",
      "> [[Day 1]]",
      "> ```",
      "Inline `[[Day 1]]` and ``[[Day 1]]`` but [[Day 1]].",
    ].join("\n");
    expect(moved(text)).toBe(
      text.replace("but [[Day 1]].", "but [[Archive/2026-12-10/Day 1|Day 1]]."),
    );
  });

  it("rewrites wikilinks in the frontmatter and keeps it valid YAML", () => {
    const text = [
      "---",
      'previous: "[[Day 1]]"',
      "related:",
      "  - '[[Day 1#Squat]]'",
      "  - \"[[Day 2]]\"",
      "---",
      "Body [[Day 1]]",
    ].join("\n");
    const out = moved(text);
    const yaml = YAML.parse(out.split("---")[1]) as Record<string, unknown>;
    expect(yaml).toEqual({
      previous: "[[Archive/2026-12-10/Day 1|Day 1]]",
      related: ["[[Archive/2026-12-10/Day 1#Squat|Day 1 > Squat]]", "[[Day 2]]"],
    });
    expect(out.endsWith("Body [[Archive/2026-12-10/Day 1|Day 1]]")).toBe(true);
  });

  it("keeps CRLF line endings", () => {
    expect(moved("a\r\n[[Day 1]]\r\n")).toBe("a\r\n[[Archive/2026-12-10/Day 1|Day 1]]\r\n");
  });

  it("gives back the same text when nothing links to the moved note", () => {
    const text = "No links here, just [[Day 2]].";
    expect(moved(text)).toBe(text);
  });

  it("rewrites a link that would now find the moved note instead of the one it found", () => {
    // Day 1 lands in the folder of the linking note, which linked to another "Day 1"
    const paths = [FROM, "Other/Day 1.md", "Archive/2026-12-10/Index.md"];
    expect(
      rewriteLinksForMove("[[Day 1]]", "Archive/2026-12-10/Index.md", { from: FROM, to: TO }, paths),
    ).toBe("[[Other/Day 1|Day 1]]");
  });

  describe("the moved note's own links", () => {
    it("keeps its relative markdown links pointing where they pointed", () => {
      expect(moved("[next](Day%202.md) [plan](./Plan.md)", FROM)).toBe(
        "[next](../../Workouts/Day%202.md) [plan](../../Workouts/Plan.md)",
      );
    });

    it("keeps a wikilink that found a note in its old folder", () => {
      const paths = [...PATHS, "Notes/Plan.md"];
      expect(moved("[[Plan]] [[Day 2]] [[#Squat]]", FROM, paths)).toBe(
        "[[Workouts/Plan|Plan]] [[Day 2]] [[#Squat]]",
      );
    });

    it("rewrites its links to itself written as a name", () => {
      expect(moved("[[Day 1#Squat]]", FROM)).toBe(
        "[[Archive/2026-12-10/Day 1#Squat|Day 1 > Squat]]",
      );
    });
  });

  it("keeps resolving to the moved note when a note with the same name is created later", () => {
    const out = moved("[[Day 1]] [l](Workouts/Day%201.md)", "Home.md");
    const later = [TO, "Workouts/Day 1.md", "Home.md"];
    const wiki = /\[\[([^|\]]+)/.exec(out)?.[1] ?? "";
    const md = decodeURIComponent(/\]\(([^)]+)\)/.exec(out)?.[1] ?? "");
    expect(resolveLinkpath(wiki, "Home.md", later)).toBe(TO);
    expect(resolveLinkpath(md, "Home.md", later)).toBe(TO);
  });
});

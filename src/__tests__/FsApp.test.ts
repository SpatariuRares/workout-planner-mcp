import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { TFile, TFolder } from "obsidian";
import * as YAML from "yaml";
import { VaultLogStorage } from "@app/services/data/LogStorage";
import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { FsApp } from "../fs/FsApp";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A vault on disk, outside the worktree, removed after each test */
function makeVault(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "workout-mcp-fsapp-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

function fileAt(app: FsApp, path: string): TFile {
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) throw new Error(`No file at ${path}`);
  return file;
}

describe("FsApp", () => {
  describe("vault", () => {
    it("finds files and folders with their children, skipping hidden entries", () => {
      const root = makeVault({
        "Workouts/Day 1.md": "# Day 1",
        "Workouts/Sub/Note.md": "",
        "Workouts/.hidden.md": "",
      });
      const app = new FsApp(root);

      const folder = app.vault.getAbstractFileByPath("Workouts");
      expect(folder).toBeInstanceOf(TFolder);
      const children = (folder as TFolder).children;
      expect(children.map((c) => c.path).sort()).toEqual(["Workouts/Day 1.md", "Workouts/Sub"]);
      const day = fileAt(app, "Workouts/Day 1.md");
      expect(day).toMatchObject({ name: "Day 1.md", basename: "Day 1", extension: "md" });
      expect(day.parent?.path).toBe("Workouts");
      expect(app.vault.getAbstractFileByPath("Missing")).toBeNull();
    });

    it("reads, creates (never over a file), creates folders and processes a note", async () => {
      const root = makeVault({ "A.md": "one" });
      const app = new FsApp(root);

      expect(await app.vault.read(fileAt(app, "A.md"))).toBe("one");
      expect(await app.vault.cachedRead(fileAt(app, "A.md"))).toBe("one");
      await app.vault.createFolder("New");
      const created = await app.vault.create("New/B.md", "two");
      expect(created.path).toBe("New/B.md");
      expect(read(root, "New/B.md")).toBe("two");
      await expect(app.vault.create("A.md", "other")).rejects.toThrow("already exists");
      expect(read(root, "A.md")).toBe("one");
      await expect(app.vault.createFolder("New")).rejects.toThrow("already exists");

      await app.vault.process(fileAt(app, "A.md"), (text) => `${text}!`);
      expect(read(root, "A.md")).toBe("one!");
    });
  });

  describe("metadataCache and processFrontMatter", () => {
    it("reads the frontmatter as it is on disk now", async () => {
      const root = makeVault({ "A.md": "---\nid: abc\n---\nbody" });
      const app = new FsApp(root);
      const file = fileAt(app, "A.md");
      expect(app.metadataCache.getFileCache(file)?.frontmatter).toEqual({ id: "abc" });
      writeFileSync(join(root, "A.md"), "---\nid: xyz\n---\n");
      expect(app.metadataCache.getFileCache(file)?.frontmatter).toEqual({ id: "xyz" });
    });

    it("adds frontmatter to a note without any, keeping its text", async () => {
      const root = makeVault({ "A.md": "# Day\n\nbody\n" });
      const app = new FsApp(root);

      await app.fileManager.processFrontMatter(fileAt(app, "A.md"), (fm: Record<string, unknown>) => {
        fm.id = "n1";
      });

      expect(read(root, "A.md")).toBe("---\nid: n1\n---\n# Day\n\nbody\n");
    });

    it("keeps the other keys and the body, through YAML", async () => {
      const root = makeVault({ "A.md": "---\r\ntags: [legs]\r\ntitle: 'a: b'\r\n---\r\nbody\r\n" });
      const app = new FsApp(root);

      await app.fileManager.processFrontMatter(fileAt(app, "A.md"), (fm: Record<string, unknown>) => {
        fm.id = "n1";
      });

      const text = read(root, "A.md");
      expect(text.endsWith("---\r\nbody\r\n")).toBe(true);
      expect(YAML.parse(text.split("---")[1])).toEqual({ tags: ["legs"], title: "a: b", id: "n1" });
    });

    it("changes nothing when the frontmatter is not valid YAML or the callback throws", async () => {
      const bad = "---\nid: [unclosed\n---\nbody";
      const root = makeVault({ "A.md": bad, "B.md": "---\nid: x\n---\n" });
      const app = new FsApp(root);

      await expect(
        app.fileManager.processFrontMatter(fileAt(app, "A.md"), () => undefined),
      ).rejects.toThrow("A.md");
      expect(read(root, "A.md")).toBe(bad);
      await expect(
        app.fileManager.processFrontMatter(fileAt(app, "B.md"), () => {
          throw new Error("no");
        }),
      ).rejects.toThrow("no");
      expect(read(root, "B.md")).toBe("---\nid: x\n---\n");
    });
  });

  describe("fileManager.renameFile", () => {
    it("moves the note and rewrites the links that found it, in other notes and in itself", async () => {
      const root = makeVault({
        "Workouts/Day 1.md": "[[Day 1#Squat]] [next](Day%202.md)",
        "Workouts/Day 2.md": "Back to [[Day 1]]",
        "Home.md": "---\nlast: \"[[Day 1]]\"\n---\n[d](Workouts/Day%201.md) `[[Day 1]]`",
        "Untouched.md": "[[Day 2]]",
      });
      mkdirSync(join(root, "Archive/X"), { recursive: true });
      const app = new FsApp(root);

      await app.fileManager.renameFile(fileAt(app, "Workouts/Day 1.md"), "Archive/X/Day 1.md");

      expect(existsSync(join(root, "Workouts/Day 1.md"))).toBe(false);
      expect(read(root, "Archive/X/Day 1.md")).toBe(
        "[[Archive/X/Day 1#Squat|Day 1 > Squat]] [next](../../Workouts/Day%202.md)",
      );
      expect(read(root, "Workouts/Day 2.md")).toBe("Back to [[Archive/X/Day 1|Day 1]]");
      expect(read(root, "Home.md")).toBe(
        '---\nlast: "[[Archive/X/Day 1|Day 1]]"\n---\n[d](Archive/X/Day%201.md) `[[Day 1]]`',
      );
      expect(read(root, "Untouched.md")).toBe("[[Day 2]]");
    });

    it("refuses a path that is taken and changes nothing", async () => {
      const root = makeVault({ "A.md": "a", "B.md": "b", "C.md": "[[A]]" });
      const app = new FsApp(root);

      await expect(app.fileManager.renameFile(fileAt(app, "A.md"), "B.md")).rejects.toThrow(
        "already exists",
      );
      expect(read(root, "A.md")).toBe("a");
      expect(read(root, "B.md")).toBe("b");
      expect(read(root, "C.md")).toBe("[[A]]");
    });

    it("moves files to the vault's .trash folder", async () => {
      const root = makeVault({ "Log/old.csv": "x" });
      const app = new FsApp(root);
      await app.fileManager.trashFile(fileAt(app, "Log/old.csv"));
      expect(existsSync(join(root, "Log/old.csv"))).toBe(false);
      expect(read(root, ".trash/old.csv")).toBe("x");
    });
  });

  it("lets the plugin's VaultLogStorage back up and rewrite the log, keeping 3 backups", async () => {
    const root = makeVault({
      "Log/workout_logs.csv": "date,exercise\n",
      "Log/workout_logs.backup-2026-01-01.csv": "1",
      "Log/workout_logs.backup-2026-01-02.csv": "2",
      "Log/workout_logs.backup-2026-01-03.csv": "3",
    });
    const app = new FsApp(root);
    const storage = new VaultLogStorage(app as never, {
      ...DEFAULT_SETTINGS,
      csvLogFilePath: "Log/workout_logs.csv",
    });

    const file = storage.file();
    expect(file?.path).toBe("Log/workout_logs.csv");
    await storage.backup(file as TFile);
    await storage.process(file as TFile, (text) => `${text}row\n`);

    const backups = readdirSync(join(root, "Log")).filter((n) => n.includes(".backup-"));
    expect(backups).toHaveLength(3);
    expect(backups).not.toContain("workout_logs.backup-2026-01-01.csv");
    const fresh = backups.find((n) => !n.startsWith("workout_logs.backup-2026-01-0"));
    expect(read(root, `Log/${fresh}`)).toBe("date,exercise\n");
    expect(read(root, "Log/workout_logs.csv")).toBe("date,exercise\nrow\n");
    expect(read(root, ".trash/workout_logs.backup-2026-01-01.csv")).toBe("1");
  });
});

import { constants, existsSync, readFileSync, readdirSync, realpathSync, statSync, type Stats } from "fs";
import { access, mkdir, readFile, rename, writeFile } from "fs/promises";
import { join } from "path";
import { TFile, TFolder, normalizePath } from "obsidian";
import * as YAML from "yaml";
import type { ArchiveApp } from "../WorkoutDataServer";
import { frontmatterOf } from "./FsLibraryApp";
import { rewriteLinksForMove } from "./vaultLinks";
import { vaultFile, vaultFolder } from "./vaultFiles";

type FileCache = { frontmatter?: Record<string, unknown> };

const TRASH = ".trash";
const FRONTMATTER = /^---(\r?\n)(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * Obsidian's vault, file manager and metadata cache over a vault on disk,
 * for the one tool that writes (`start_new_program`). Every read is live
 * (no cache), so a write is seen at once. Hidden files and folders are
 * skipped, as Obsidian does.
 *
 * - `vault.create` never replaces a file; `createFolder` fails on an
 *   existing folder; `process` is a read-modify-write of the file.
 * - `fileManager.renameFile` moves the file and rewrites the links to it
 *   in every note (`rewriteLinksForMove`), as Obsidian does.
 * - `fileManager.processFrontMatter` reads and writes the frontmatter as
 *   YAML; YAML it can't read is an error and the note is left as it is.
 * - `fileManager.trashFile` moves the file to the vault's `.trash` folder.
 */
export class FsApp {
  readonly vault = {
    getAbstractFileByPath: (path: string): TFile | TFolder | null => this.entry(path),
    read: (file: TFile): Promise<string> => this.read(file.path),
    cachedRead: (file: TFile): Promise<string> => this.read(file.path),
    create: (path: string, content: string): Promise<TFile> => this.create(path, content),
    createFolder: (path: string): Promise<void> => this.createFolder(path),
    process: (file: TFile, fn: (content: string) => string): Promise<string> =>
      this.process(file.path, fn),
  };

  readonly fileManager = {
    renameFile: (file: TFile, newPath: string): Promise<void> => this.renameFile(file.path, newPath),
    processFrontMatter: (
      file: TFile,
      fn: (frontmatter: Record<string, unknown>) => void,
    ): Promise<void> => this.processFrontMatter(file.path, fn),
    trashFile: (file: TFile): Promise<void> => this.trashFile(file.path),
  };

  readonly metadataCache = {
    getFileCache: (file: TFile): FileCache | null => this.fileCache(file.path),
  };

  constructor(private readonly vaultPath: string) {}

  /** This app as the plugin types it (only the members above are used) */
  get app(): ArchiveApp {
    return this as unknown as ArchiveApp;
  }

  private full(path: string): string {
    return join(this.vaultPath, path);
  }

  private stat(path: string): Stats | null {
    try {
      return statSync(this.full(path));
    } catch {
      return null;
    }
  }

  private entry(rawPath: string): TFile | TFolder | null {
    const path = normalizePath(rawPath);
    if (path.split("/").some((part) => part.startsWith("."))) return null;
    const stat = this.stat(path);
    if (stat?.isFile()) return this.file(path, stat);
    if (stat?.isDirectory()) return this.folder(path);
    return null;
  }

  /** A file whose `parent` is its folder, read when asked for */
  private file(path: string, stat: Stats): TFile {
    const file = vaultFile(path, stat);
    const slash = path.lastIndexOf("/");
    Object.defineProperty(file, "parent", {
      get: () => (slash > 0 ? this.folder(path.slice(0, slash)) : this.folder("/")),
    });
    return file;
  }

  /** A folder whose `children` are read from disk when asked for */
  private folder(path: string): TFolder {
    const folder = vaultFolder(path);
    Object.defineProperty(folder, "children", {
      get: () => this.children(path === "/" ? "" : path),
    });
    return folder;
  }

  private children(path: string): (TFile | TFolder)[] {
    let names: string[];
    try {
      names = readdirSync(this.full(path)).sort();
    } catch {
      return [];
    }
    return names.flatMap((name): (TFile | TFolder)[] => {
      if (name.startsWith(".")) return [];
      const child = path ? `${path}/${name}` : name;
      const stat = this.stat(child);
      if (stat?.isFile()) return [this.file(child, stat)];
      if (stat?.isDirectory()) return [this.folder(child)];
      return [];
    });
  }

  private read(path: string): Promise<string> {
    return readFile(this.full(path), "utf8");
  }

  private async create(rawPath: string, content: string): Promise<TFile> {
    const path = normalizePath(rawPath);
    if (this.stat(path)) throw new Error(`File already exists: ${path}`);
    await writeFile(this.full(path), content, { flag: "wx" });
    return this.file(path, statSync(this.full(path)));
  }

  private async createFolder(rawPath: string): Promise<void> {
    const path = normalizePath(rawPath);
    if (this.stat(path)) throw new Error(`Folder already exists: ${path}`);
    await mkdir(this.full(path));
  }

  private async process(path: string, fn: (content: string) => string): Promise<string> {
    const content = fn(await this.read(path));
    await writeFile(this.full(path), content);
    return content;
  }

  private fileCache(path: string): FileCache | null {
    try {
      if (!statSync(this.full(path)).isFile()) return null;
      return { frontmatter: frontmatterOf(readFileSync(this.full(path), "utf8")) };
    } catch {
      return null;
    }
  }

  private async processFrontMatter(
    path: string,
    fn: (frontmatter: Record<string, unknown>) => void,
  ): Promise<void> {
    const content = await this.read(path);
    const match = FRONTMATTER.exec(content);
    const eol = match?.[1] ?? (content.includes("\r\n") ? "\r\n" : "\n");
    let frontmatter: Record<string, unknown> = {};
    if (match) {
      let parsed: unknown;
      try {
        parsed = YAML.parse(match[2] ?? "");
      } catch (error) {
        throw new Error(`Can't read the frontmatter of ${path}: ${messageOf(error)}`);
      }
      if (parsed !== null && parsed !== undefined) {
        if (typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`Can't read the frontmatter of ${path}: not a list of properties`);
        }
        frontmatter = parsed as Record<string, unknown>;
      }
    }
    fn(frontmatter);
    const yaml = YAML.stringify(frontmatter).replace(/\n/g, eol);
    const body = match ? content.slice(match[0].length) : content;
    await writeFile(this.full(path), `---${eol}${yaml}---${eol}${body}`);
  }

  /**
   * Moves a file, then rewrites the links that found it (and the moved
   * note's own links that would find something else) in every note. A
   * taken path changes nothing. A note whose links can't be written is an
   * error that says the file has moved.
   */
  private async renameFile(fromPath: string, rawPath: string): Promise<void> {
    const from = normalizePath(fromPath);
    const to = normalizePath(rawPath);
    if (this.stat(to)) throw new Error(`File already exists: ${to}`);
    const paths = this.allFiles();
    const notes = paths.filter((path) => path.toLowerCase().endsWith(".md"));
    const rewrites: { path: string; text: string }[] = [];
    for (const note of notes) {
      const text = await this.read(note);
      const rewritten = rewriteLinksForMove(text, note, { from, to }, paths);
      if (rewritten !== text) rewrites.push({ path: note === from ? to : note, text: rewritten });
    }

    // Every note whose links change must be writable before the file moves:
    // a move whose links can't follow is refused with nothing moved
    for (const { path } of rewrites) {
      const current = path === to ? from : path;
      try {
        await access(this.full(current), constants.W_OK);
      } catch (error) {
        throw new Error(
          `${from} was not moved: the links in ${current} could not be updated: ${messageOf(error)}`,
        );
      }
    }

    await rename(this.full(from), this.full(to));
    // Past the move, a write that still fails (the file changed in between)
    // doesn't stop the other notes; the error names every note left behind
    const failed: string[] = [];
    for (const { path, text } of rewrites) {
      try {
        await writeFile(this.full(path), text);
      } catch (error) {
        failed.push(`${path} (${messageOf(error)})`);
      }
    }
    if (failed.length > 0) {
      throw new Error(`${from} moved to ${to}, but the links in ${failed.join(", ")} could not be updated`);
    }
  }

  private async trashFile(rawPath: string): Promise<void> {
    const path = normalizePath(rawPath);
    const name = path.split("/").pop() ?? path;
    await mkdir(this.full(TRASH), { recursive: true });
    const dot = name.lastIndexOf(".");
    const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    let target = `${TRASH}/${name}`;
    for (let n = 2; existsSync(this.full(target)); n++) target = `${TRASH}/${base} ${n}${ext}`;
    await rename(this.full(path), this.full(target));
  }

  /**
   * Every file of the vault, hidden ones skipped; a folder reached again
   * through a symlink (`visited`, real paths) is not walked twice
   */
  private allFiles(folder = "", visited = new Set<string>()): string[] {
    let names: string[];
    try {
      const real = realpathSync(this.full(folder));
      if (visited.has(real)) return [];
      visited.add(real);
      names = readdirSync(this.full(folder)).sort();
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      if (name.startsWith(".")) return [];
      const path = folder ? `${folder}/${name}` : name;
      const stat = this.stat(path);
      if (stat?.isDirectory()) return this.allFiles(path, visited);
      return stat?.isFile() ? [path] : [];
    });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

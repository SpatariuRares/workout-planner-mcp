import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from "fs";
import { join } from "path";
import type { EventRef, TFile, TFolder } from "obsidian";
import * as YAML from "yaml";
import type { LibraryApp } from "../WorkoutDataServer";
import { vaultFile, vaultFolder } from "./vaultFiles";

type FileCache = { frontmatter?: Record<string, unknown> };

/**
 * The part of Obsidian's app `ExerciseLibrary` reads, over the vault on
 * disk: folders with their notes, and each note's frontmatter parsed as
 * YAML. Hidden files and folders are skipped, as Obsidian does. Built for
 * one call, so it never needs to watch for changes.
 */
export class FsLibraryApp implements LibraryApp {
  private readonly caches = new Map<string, FileCache | null>();

  readonly vault = {
    getFolderByPath: (path: string): TFolder | null => this.folder(path),
    on: (): EventRef => ({}),
  } as unknown as LibraryApp["vault"];

  readonly metadataCache = {
    getFileCache: (file: TFile): FileCache | null => this.fileCache(file),
    on: (): EventRef => ({}),
  } as unknown as LibraryApp["metadataCache"];

  constructor(private readonly vaultPath: string) {}

  /**
   * A folder with everything under it. An entry that can't be read (a
   * broken symlink) is skipped, and a folder already walked through a
   * symlink (`visited`, real paths) is not walked again, so a loop ends.
   */
  private folder(
    path: string,
    parent: TFolder | null = null,
    visited = new Set<string>(),
  ): TFolder | null {
    const full = join(this.vaultPath, path);
    let names: string[];
    try {
      if (!statSync(full).isDirectory()) return null;
      const real = realpathSync(full);
      if (visited.has(real)) return null;
      visited.add(real);
      names = readdirSync(full).sort();
    } catch {
      return null;
    }
    const folder = vaultFolder(path, parent);
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const childPath = `${path}/${name}`;
      let stat: Stats;
      try {
        stat = statSync(join(this.vaultPath, childPath));
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        const child = this.folder(childPath, folder, visited);
        if (child) folder.children.push(child);
      } else if (stat.isFile()) {
        folder.children.push(vaultFile(childPath, stat, folder));
      }
    }
    return folder;
  }

  private fileCache(file: TFile): FileCache | null {
    if (!this.caches.has(file.path)) {
      let content: string | null;
      try {
        content = readFileSync(join(this.vaultPath, file.path), "utf8");
      } catch {
        content = null;
      }
      this.caches.set(file.path, content === null ? null : { frontmatter: frontmatterOf(content) });
    }
    return this.caches.get(file.path) ?? null;
  }
}

const FRONTMATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** A note's frontmatter as Obsidian reads it; none when absent or not valid YAML */
export function frontmatterOf(content: string): Record<string, unknown> | undefined {
  const match = FRONTMATTER.exec(content);
  if (!match) return undefined;
  try {
    const parsed: unknown = YAML.parse(match[1] ?? "");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

import { readdirSync, statSync } from "fs";
import { readFile } from "fs/promises";
import { join } from "path";
import type { WorkoutNotes } from "../workoutNotes";

/**
 * The markdown notes of a vault on disk. Hidden files and folders (the
 * config folder, `.trash`) are skipped, as Obsidian does. Never writes.
 */
export class FsNotes implements WorkoutNotes {
  constructor(private readonly vaultPath: string) {}

  paths(): string[] {
    return this.walk("");
  }

  read(path: string): Promise<string> {
    return readFile(join(this.vaultPath, path), "utf8");
  }

  private walk(folder: string): string[] {
    let names: string[];
    try {
      names = readdirSync(join(this.vaultPath, folder)).sort();
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      if (name.startsWith(".")) return [];
      const path = folder ? `${folder}/${name}` : name;
      let stat;
      try {
        stat = statSync(join(this.vaultPath, path));
      } catch {
        return [];
      }
      if (stat.isDirectory()) return this.walk(path);
      return stat.isFile() && name.toLowerCase().endsWith(".md") ? [path] : [];
    });
  }
}


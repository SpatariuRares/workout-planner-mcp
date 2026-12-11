import { statSync } from "fs";
import { readFile } from "fs/promises";
import { join } from "path";
import { normalizePath, TFile } from "obsidian";
import type { LogStorage } from "@app/services/data/LogStorage";
import type { WorkoutChartsSettings } from "@app/types/WorkoutLogData";
import { vaultFile } from "./vaultFiles";

/**
 * The log CSV on disk at `settings.csvLogFilePath` under the vault, read
 * live, for the tools that only read: every write refuses
 * (`start_new_program` writes through `WorkoutVault.writer` instead).
 */
export class FsLogStorage implements LogStorage {
  private readonly path: string;

  constructor(
    private readonly vaultPath: string,
    settings: Pick<WorkoutChartsSettings, "csvLogFilePath">,
  ) {
    this.path = normalizePath(settings.csvLogFilePath);
  }

  file(): TFile | null {
    try {
      const stat = statSync(join(this.vaultPath, this.path));
      return stat.isFile() ? vaultFile(this.path, stat) : null;
    } catch {
      return null;
    }
  }

  read(file: TFile): Promise<string> {
    return readFile(join(this.vaultPath, file.path), "utf8");
  }

  process(): Promise<void> {
    return readOnly();
  }

  create(): Promise<void> {
    return readOnly();
  }

  backup(): Promise<void> {
    return readOnly();
  }
}

function readOnly(): Promise<never> {
  return Promise.reject(new Error("The read tools never write the workout log"));
}

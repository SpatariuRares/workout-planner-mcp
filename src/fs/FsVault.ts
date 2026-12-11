import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import type { WorkoutChartsSettings } from "@app/types/WorkoutLogData";
import { VaultLogStorage } from "@app/services/data/LogStorage";
import type { OpenVault } from "../WorkoutDataServer";
import { FsApp } from "./FsApp";
import { FsLibraryApp } from "./FsLibraryApp";
import { FsLogStorage } from "./FsLogStorage";
import { FsNotes } from "./FsNotes";

/** The plugin's id in manifest.json: its settings are in `plugins/<id>/data.json` */
const PLUGIN_ID = "workout-planner";

export interface FsVaultOptions {
  /** The vault's config folder (Obsidian's `configDir`), `.obsidian` by default */
  configDir?: string;
}

/**
 * A vault on disk, opened again on every call so each call reads the files
 * as they are now. Only `start_new_program` writes, through `writer`: the
 * notes through `FsApp`, the log through the plugin's `VaultLogStorage`
 * (backup first) over it. Every other tool reads through `FsLogStorage`,
 * which refuses every write.
 */
export function fsVault(vaultPath: string, options: FsVaultOptions = {}): OpenVault {
  const configDir = options.configDir ?? ".obsidian";
  return () => {
    if (!isFolder(vaultPath)) {
      return Promise.reject(new Error(`Vault folder not found: ${vaultPath}`));
    }
    const settings = readSettings(join(pluginFolder(join(vaultPath, configDir, "plugins")), "data.json"));
    const app = new FsApp(vaultPath).app;
    return Promise.resolve({
      storage: new FsLogStorage(vaultPath, settings),
      library: new FsLibraryApp(vaultPath),
      notes: new FsNotes(vaultPath),
      settings,
      writer: { app, storage: new VaultLogStorage(app as never, settings) },
    });
  };
}

/**
 * The plugin's folder: Obsidian keeps a plugin's data.json in the folder it
 * was installed in, usually named after its id, but a manual install (a
 * clone) may use another name, found by its manifest's id
 */
function pluginFolder(pluginsPath: string): string {
  const byId = join(pluginsPath, PLUGIN_ID);
  if (isFolder(byId)) return byId;
  let folders: string[];
  try {
    folders = readdirSync(pluginsPath).sort();
  } catch {
    return byId;
  }
  for (const folder of folders) {
    try {
      const manifest: unknown = JSON.parse(
        readFileSync(join(pluginsPath, folder, "manifest.json"), "utf8"),
      );
      if ((manifest as { id?: unknown } | null)?.id === PLUGIN_ID) {
        return join(pluginsPath, folder);
      }
    } catch {
      // Not a plugin folder, or not this plugin
    }
  }
  return byId;
}

/**
 * The plugin's settings merged over the defaults, as the plugin loads them;
 * the defaults when it has saved none
 */
function readSettings(path: string): WorkoutChartsSettings {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return { ...DEFAULT_SETTINGS };
    throw new Error(`Can't read the plugin settings at ${path}: ${messageOf(error)}`);
  }
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch (error) {
    throw new Error(`Can't read the plugin settings at ${path}: ${messageOf(error)}`);
  }
  if (saved !== null && (typeof saved !== "object" || Array.isArray(saved))) {
    throw new Error(`Can't read the plugin settings at ${path}: not a JSON object`);
  }
  return Object.assign({}, DEFAULT_SETTINGS, saved as Partial<WorkoutChartsSettings> | null);
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === "ENOENT";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

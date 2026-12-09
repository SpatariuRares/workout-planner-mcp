import type { Stats } from "fs";
import { TFile, TFolder } from "obsidian";

/**
 * A vault file as Obsidian describes it, from the `obsidian` module in use
 * (the stand-in in the bundle), so the plugin's `instanceof TFile` checks hold
 */
export function vaultFile(path: string, stat: Stats, parent: TFolder | null = null): TFile {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return Object.assign(new TFile(), {
    path,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1) : "",
    stat: { ctime: stat.ctimeMs, mtime: stat.mtimeMs, size: stat.size },
    parent,
  });
}

/** A vault folder with no children yet */
export function vaultFolder(path: string, parent: TFolder | null = null): TFolder {
  return Object.assign(new TFolder(), {
    path,
    name: path.split("/").pop() ?? path,
    children: [],
    parent,
  });
}

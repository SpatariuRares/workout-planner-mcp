/**
 * The `obsidian` module for the MCP server bundle (esbuild alias), so the
 * plugin's modules run in plain Node. Only the runtime values those modules
 * reach are here; their type-only imports are erased at build time.
 */
import { parse, stringify } from "yaml";

export class TAbstractFile {
  path = "";
  name = "";
  parent: TFolder | null = null;
}

export class TFile extends TAbstractFile {
  basename = "";
  extension = "";
  stat = { ctime: 0, mtime: 0, size: 0 };
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
}

/** Obsidian's path rule: forward slashes, no doubled or edge slashes */
export function normalizePath(path: string): string {
  const cleaned = path
    .replace(/[\\/]+/g, "/")
    .replace(/\u00A0|\u202F/g, " ")
    .replace(/^\/+|\/+$/g, "");
  return cleaned === "" ? "/" : cleaned;
}

/** No one to show a notice to: the server reports through its results */
export class Notice {
  constructor(_message?: unknown, _duration?: number) {}
  setMessage(_message: unknown): this {
    return this;
  }
  hide(): void {}
}

/** Tool results are in English */
export function getLanguage(): string {
  return "en";
}

export const moment = { locale: (): string => "en" };

export function parseYaml(text: string): unknown {
  return parse(text);
}

export function stringifyYaml(value: unknown): string {
  return stringify(value);
}

/** Only named by code paths the server never runs (the active note) */
export class MarkdownView {}

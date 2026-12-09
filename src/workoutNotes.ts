import { normalizePath } from "obsidian";
import { PathUtils } from "@app/utils/PathUtils";

/** The vault's markdown notes, to find a workout note in */
export interface WorkoutNotes {
  /** Vault paths of every markdown note */
  paths(): string[];
  /** The text of the note at a path from `paths()` */
  read(path: string): Promise<string>;
}

export interface WorkoutNote {
  /** The note's name, the workout its sets are logged under */
  name: string;
  path: string;
  content: string;
}

/**
 * The note a workout points to, the way Obsidian resolves a link with no
 * note to start from: a vault path (with or without `.md`, a leading `/`
 * or `[[ ]]`), the end of a path, or the note's name, case ignored; the
 * shortest path when several match. Throws an error naming the workout
 * when no note matches.
 */
export async function findWorkoutNote(
  notes: WorkoutNotes,
  workout: string,
): Promise<WorkoutNote> {
  const path = matchingPath(notes.paths(), workout);
  if (!path) throw new Error(`No workout note found for "${workout}"`);
  return { name: PathUtils.noteName(path), path, content: await notes.read(path) };
}

function matchingPath(paths: string[], workout: string): string | undefined {
  const link = linkpath(workout);
  if (!link) return undefined;
  const exact = `${link}.md`;
  const tail = `/${exact}`;
  return paths
    .filter((path) => {
      const lower = path.toLowerCase();
      return lower === exact || lower.endsWith(tail);
    })
    .sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
}

/**
 * A workout as a lower-case link path: no brackets, alias, `#heading` or
 * `#^block`, edge slashes or `.md`
 */
function linkpath(workout: string): string {
  const target = workout.trim().replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0];
  return normalizePath(target.trim())
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.md$/i, "")
    .toLowerCase();
}

import type { McpServer } from "@modelcontextprotocol/server";
import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { LOG_REVIEW_SKILL_MD } from "./logReview";

const BASE_URI = "skill://";
const MARKDOWN = "text/markdown";

/** Every skill the server ships: folder name → its files (path → text), held in the bundle */
const SKILLS: Record<string, Record<string, string>> = {
  "log-review": { "SKILL.md": LOG_REVIEW_SKILL_MD },
};

let entries: Promise<Skill[]> | undefined;

/** The skills' entries (frontmatter checked, digests and sizes), built once */
function skillEntries(): Promise<Skill[]> {
  entries ??= Promise.all(
    Object.entries(SKILLS).map(([name, files]) =>
      skillEntry(name, files, { baseUri: BASE_URI }),
    ),
  );
  return entries;
}

/** Whether `key` is an own key of `object` (`Object.hasOwn` is past the ES2018 lib) */
function ownKey(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** A file's text from its `skill://<skill>/<path>` URI */
function fileAt(uri: string): string | undefined {
  if (!uri.startsWith(BASE_URI)) return undefined;
  const [skill, ...rest] = uri.slice(BASE_URI.length).split("/");
  const path = rest.join("/");
  // Own keys only: the URI comes from the client, and "constructor" is on every object
  if (!ownKey(SKILLS, skill)) return undefined;
  const files = SKILLS[skill];
  if (!ownKey(files, path)) return undefined;
  const text: unknown = files[path];
  return typeof text === "string" ? text : undefined;
}

/**
 * The skills from the bundle, served without reading any file: the server
 * factory is synchronous, so the source builds its entries on first use
 * instead of `SkillsExtension.load` awaiting a catalog before the server exists.
 */
const source: SkillSource = {
  list: async () => ({ skills: await skillEntries() }),
  get: async (uri) => (await skillEntries()).find((skill) => skill.uri === uri),
  read: async (uri) => {
    const text = fileAt(uri);
    return text === undefined ? undefined : { text, mimeType: MARKDOWN };
  },
};

const extension = new SkillsExtension({ source, baseUri: BASE_URI });

/** Serves the skills extension (`skills/list`, `skills/get`, `resources/read`) on a server */
export function attachSkills(server: McpServer): void {
  extension.attach(server);
}

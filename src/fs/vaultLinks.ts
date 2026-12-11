// Links between the vault's notes, for moving a note on disk the way
// Obsidian's file manager does: every link that found the moved note is
// rewritten so it still finds it, and no other link changes what it finds.
// Pure: works on a note's text and the vault's file paths.

/** A file moving from one vault path to another */
export interface Move {
  from: string;
  to: string;
}

/**
 * The file a link path finds from the note at `sourcePath`, the way
 * Obsidian resolves it: relative to the note's folder, then as a vault
 * path, then by the end of a path (the note's name), preferring the note's
 * own folder, then the shortest path. Case is ignored, and a link path
 * with no extension finds a `.md` note. Undefined when nothing matches.
 */
export function resolveLinkpath(
  linkpath: string,
  sourcePath: string,
  paths: readonly string[],
): string | undefined {
  const link = linkpath.trim();
  if (!link) return undefined;
  const byKey = new Map(paths.map((path) => [path.toLowerCase(), path] as const));
  const names = withMarkdown(link);

  for (const name of names) {
    const relative = joinPath(folderOf(sourcePath), name);
    const found = relative === undefined ? undefined : byKey.get(relative.toLowerCase());
    if (found) return found;
  }
  for (const name of names) {
    const exact = byKey.get(clean(name).toLowerCase());
    if (exact) return exact;
  }
  const folder = folderOf(sourcePath).toLowerCase();
  for (const name of names) {
    const tail = `/${clean(name).toLowerCase()}`;
    const found = paths
      .filter((path) => `/${path.toLowerCase()}`.endsWith(tail))
      .sort(
        (a, b) =>
          Number(folderOf(b).toLowerCase() === folder) -
            Number(folderOf(a).toLowerCase() === folder) ||
          a.length - b.length ||
          a.localeCompare(b),
      )[0];
    if (found) return found;
  }
  return undefined;
}

/**
 * The text of the note at `notePath` (its path before the move) once
 * `move` is done: a link that found the moved file now names its new path
 * (a wikilink keeps the text it showed, as an alias; a markdown link is
 * relative to the note, URL-encoded), so a note given the same name later
 * can't take it; a link that would find something else after the move
 * (the moved note's own relative links, a name the moved note now answers
 * to) names what it found before. Links in fenced code and inline code,
 * self links (`[[#heading]]`) and external URLs stay as they are; links in
 * the frontmatter are rewritten too. The same text when nothing changes.
 */
export function rewriteLinksForMove(
  content: string,
  notePath: string,
  move: Move,
  paths: readonly string[],
): string {
  const after = paths.map((path) => (path === move.from ? move.to : path));
  const noteAfter = notePath === move.from ? move.to : notePath;
  const isMovedNote = notePath === move.from;

  /** The file the link must name after the move, or undefined to leave it */
  const targetOf = (linkpath: string, markdown: boolean): string | undefined => {
    const before = resolveLinkpath(linkpath, notePath, paths);
    if (!before) return undefined;
    if (before === move.from) return move.to;
    if (resolveLinkpath(linkpath, noteAfter, after) !== before) return before;
    // A markdown link in the moved note is relative to its folder: restate it
    return isMovedNote && markdown ? before : undefined;
  };

  const masked = maskCode(content);
  const edits: Edit[] = [];
  for (const link of findWikilinks(masked)) {
    const target = targetOf(link.linkpath, false);
    if (target) edits.push({ ...link, text: wikilinkText(link, target, content) });
  }
  for (const link of findMarkdownLinks(masked, content)) {
    const target = targetOf(link.linkpath, true);
    if (target) edits.push({ ...link, text: markdownLinkText(link, target, noteAfter) });
  }
  return applyEdits(content, edits);
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface Wikilink {
  start: number;
  end: number;
  embed: boolean;
  linkpath: string;
  /** "#heading" / "#^block", as written, without the "#" */
  subpath?: string;
  /** "|" or "\|" (in a table), with the alias after it */
  separator?: string;
  alias?: string;
}

interface MarkdownLink {
  start: number;
  end: number;
  embed: boolean;
  label: string;
  linkpath: string;
  /** "#heading" as written (still encoded), with its "#" */
  subpath: string;
  angle: boolean;
  /** ` "title"` as written */
  title: string;
}

const WIKILINK = /(!?)\[\[([^[\]\n]+?)\]\]/g;

function findWikilinks(masked: string): Wikilink[] {
  const links: Wikilink[] = [];
  for (const match of masked.matchAll(WIKILINK)) {
    const inner = match[2];
    const pipe = /\\?\|/.exec(inner);
    const target = pipe ? inner.slice(0, pipe.index) : inner;
    const hash = target.indexOf("#");
    const linkpath = hash === -1 ? target : target.slice(0, hash);
    if (!linkpath.trim()) continue; // [[#heading]]: the note itself
    links.push({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      embed: match[1] === "!",
      linkpath,
      subpath: hash === -1 ? undefined : target.slice(hash + 1),
      separator: pipe?.[0],
      alias: pipe ? inner.slice(pipe.index + pipe[0].length) : undefined,
    });
  }
  return links;
}

function wikilinkText(link: Wikilink, target: string, content: string): string {
  const keepsMd = /\.md$/i.test(link.linkpath.trim());
  const path = keepsMd ? target : target.replace(/\.md$/i, "");
  const subpath = link.subpath === undefined ? "" : `#${link.subpath}`;
  let tail = "";
  if (link.separator !== undefined) {
    tail = `${link.separator}${link.alias ?? ""}`;
  } else if (!link.embed) {
    // The text Obsidian showed: the link path, then each heading after " > "
    const shown = [link.linkpath.trim(), ...(link.subpath ?? "").split("#").filter(Boolean)];
    tail = `${inTableRow(content, link.start) ? "\\|" : "|"}${shown.join(" > ")}`;
  }
  return `${link.embed ? "!" : ""}[[${path}${subpath}${tail}]]`;
}

/** Whether the line holding `index` is a table row (starts with "|") */
function inTableRow(content: string, index: number): boolean {
  const lineStart = content.lastIndexOf("\n", index - 1) + 1;
  return /^\s*(?:>\s*)*\|/.test(content.slice(lineStart, index));
}

// [label](dest "title"), dest either <...> or a run without spaces that may
// hold balanced parentheses
const MARKDOWN_LINK =
  /(!?)\[([^\]\n]*)\]\(\s*(<[^<>\n]+>|(?:[^\s()<>]|\([^\s()<>]*\))+)((?:\s+"[^"\n]*")?)\s*\)/g;

function findMarkdownLinks(masked: string, content: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  const bodyStart = frontmatterEnd(content);
  for (const match of masked.matchAll(MARKDOWN_LINK)) {
    const start = match.index ?? 0;
    if (start < bodyStart) continue; // frontmatter holds wikilinks only
    const angle = match[3].startsWith("<");
    const dest = angle ? match[3].slice(1, -1) : match[3];
    if (/^[a-z][a-z0-9+.-]*:/i.test(dest) || dest.startsWith("#")) continue;
    const hash = dest.indexOf("#");
    const rawPath = hash === -1 ? dest : dest.slice(0, hash);
    links.push({
      start,
      end: start + match[0].length,
      embed: match[1] === "!",
      label: content.slice(start + match[1].length + 1, start + match[1].length + 1 + match[2].length),
      linkpath: angle ? rawPath : decode(rawPath),
      subpath: hash === -1 ? "" : dest.slice(hash),
      angle,
      title: match[4],
    });
  }
  return links;
}

function markdownLinkText(link: MarkdownLink, target: string, notePath: string): string {
  const keepsMd = /\.md$/i.test(link.linkpath.trim());
  const path = relativePath(folderOf(notePath), keepsMd ? target : target.replace(/\.md$/i, ""));
  const dest = link.angle ? `<${path}${link.subpath}>` : `${encodePath(path)}${link.subpath}`;
  return `${link.embed ? "!" : ""}[${link.label}](${dest}${link.title})`;
}

/**
 * The text with fenced code blocks, inline code spans and the frontmatter
 * delimiters blanked out (same length), so links inside code are not found
 */
function maskCode(content: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  const lines = content.split("\n");
  let fence: { char: string; length: number } | undefined;
  const out: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) out.push(maskInlineCode(paragraph.join("\n")));
    paragraph = [];
  };
  for (const line of lines) {
    const opener = /^ {0,3}(?:>\s*)*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (opener && opener[1][0] === fence.char && opener[1].length >= fence.length) {
        fence = undefined;
      }
      out.push(blank(line));
    } else if (opener && !(opener[1][0] === "`" && line.slice(opener.index + opener[0].length).includes("`"))) {
      flush();
      fence = { char: opener[1][0], length: opener[1].length };
      out.push(blank(line));
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return out.join("\n");
}

/** Inline code spans: a run of backticks up to the next run of the same length */
function maskInlineCode(text: string): string {
  return text.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (span) => span.replace(/[^\n]/g, " "));
}

/** Where the frontmatter ends (0 when the note has none) */
function frontmatterEnd(content: string): number {
  const match = /^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(content);
  return match ? match[0].length : 0;
}

function applyEdits(content: string, edits: Edit[]): string {
  let out = content;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

/** The names a link path may mean: as written, and as a `.md` note when it has no extension */
function withMarkdown(link: string): string[] {
  return /\.md$/i.test(link) ? [link] : [link, `${link}.md`];
}

/** A vault path: forward slashes, no edge or doubled slashes, "." and ".." applied */
function clean(path: string): string {
  return joinPath("", path) ?? "";
}

/** `name` from `folder`, with "." and ".." applied; undefined when it climbs out of the vault */
function joinPath(folder: string, name: string): string | undefined {
  const parts: string[] = [];
  for (const part of `${folder}/${name}`.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** `target` as a path relative to `folder` ("../Archive/Day 1.md") */
function relativePath(folder: string, target: string): string {
  const from = folder ? folder.split("/") : [];
  const to = target.split("/");
  let common = 0;
  while (
    common < from.length &&
    common < to.length - 1 &&
    from[common].toLowerCase() === to[common].toLowerCase()
  ) {
    common++;
  }
  return [...from.slice(common).map(() => ".."), ...to.slice(common)].join("/");
}

/** A path for a markdown link: spaces, "%", parentheses and brackets percent-encoded */
function encodePath(path: string): string {
  return path.replace(/[\s%()<>[\]]/g, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x80 ? `%${code.toString(16).toUpperCase().padStart(2, "0")}` : encodeURIComponent(char);
  });
}

function decode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

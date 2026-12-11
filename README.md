# Workout Planner MCP server

An MCP server that lets an agent such as Claude Code read your training through the [Workout Planner](https://github.com/SpatariuRares/obsidian-workout-plugin) Obsidian plugin's own rules, so its figures match your tables and charts. It reads the vault from disk: Obsidian can stay closed and nothing goes over the network. Only one tool writes to your vault, `start_new_program`, and only after you confirm; every other tool only reads. It takes the log path, the exercise folder, the weight unit and the program folders from the plugin's settings.

It is a separate download: the plugin works without it.

## Requirements

- A vault that uses the Workout Planner plugin (its workout log, exercise pages and settings).
- Node.js 20 or later, on a computer. It is not available on phones.

## Setup

```bash
git clone --recurse-submodules https://github.com/SpatariuRares/workout-planner-mcp.git workout-planner-mcp
cd workout-planner-mcp
npm ci
npm run build
```

`npm run build` writes `mcp-server.js`. Add it to Claude Code with:

```bash
claude mcp add workout-planner -- node /path/to/mcp-server.js /path/to/your/vault
```

If your vault's config folder is not `.obsidian`, add `--config-dir <folder>` after the vault path.

The server is built from the plugin's code, which this repository holds as a git submodule in `plugin/`. If you cloned without `--recurse-submodules`, run `git submodule update --init` before `npm ci`.

## Tools

`last_sets` gives the most recent sets of an exercise in the order the plugin shows them. An alias finds its exercise page, and weights come in your settings unit with the weight you typed kept alongside. `last_time` gives the previous training day an exercise was done with all its sets (only a `workout-sets` block's sets when you name its id). `exercise_progress` gives one figure per training day (heaviest set, volume or estimated 1RM, between two dates if you like) and the trend the chart shows. `weekly_volume` gives a calendar week's volume (Monday to Sunday) per day and per exercise. `personal_records` gives the heaviest set of one exercise or of every exercise, without warm-up and drop sets. A vault path that is not a folder, or settings it can't read, give an error that names the problem; a vault with no log yet gives empty results.

### Workout notes

`session_plan` gives the plan of a workout note as a `workout-session` block reads it: its exercises and supersets in note order, with planned sets and warm-ups, targets, rest and protocol. `current_week` gives the program week a workout is in, the "Week N" its sets block and session card show; pass `day` (YYYY-MM-DD) to count it for another day. Both find the note by its name or its vault path, and a workout with no note gives an error that names it.

### Exercise names and the form

`resolve_exercise` tells which exercise page a name means: the page a name or alias finds, with its aliases and type; the pages that all claim the name, when more than one does (none is picked); or, when no page answers to it, the closest pages. When `last_sets`, `last_time`, `exercise_progress` or `personal_records` gets a name no page answers to and your client can show a form, it asks you which page you meant, offering the closest pages, "Create a new page" and "Keep as typed". Picking a page reads that page's sets; any other answer, or closing the form, reads the name as typed, and the answer says so. Nothing is written either way: no alias is added and no page is created. A client that can't show forms gets the closest pages in the answer, so the agent can ask you in the chat, and a name two pages claim is reported, never asked about.

### Starting a new program

`start_new_program` does what the plugin's "Start new program" does, with the plugin's own rules: the workout notes of the current-program folder move to a new archive folder (named by the archive name you give, or the plugin's name pattern), each note gets its workout note id and the sets logged without one receive it, the new plan's day notes are created with their blocks (`days`, each with a name and its `workout-sets`, `workout-chart`, `workout-timer`, `workout-session` or `workout-duration` blocks), and the index notes are written when the plugin's setting (or `writeIndex`) says so.

It is the only tool that changes your vault, so **close Obsidian while it runs**: Obsidian would not see the files change under it.

- The first call returns a preview of what would move and what would be created, the days' errors and warnings, and a token, and changes nothing.
- If your client can show forms, it asks you to confirm the preview; accepting applies exactly that plan, declining or closing the form changes nothing. Otherwise the agent shows you the preview and calls the tool again with the same arguments and the preview's `token`.
- If anything changed since the preview (a note added or edited, other arguments, a wrong token), nothing changes and you get a new preview with a new token. A plan with a day error, or with no current-program folder, is never applied.
- Moving a note rewrites the links to it in your other notes (`[[wikilinks]]` with headings and aliases, embeds, markdown links, links in the frontmatter, not links in code), so they keep pointing to the archived note even when a new day note gets the same name.
- The workout log is backed up next to itself before the sets receive their ids, as the plugin does.
- If a step fails, the answer says which notes were already moved or created and which step failed; nothing is retried.

## Skill

The server ships a `log-review` skill, which teaches the agent to read progress, spot a stalled lift and summarize a week or a training block with these tools and the plugin's own meanings of training day, session, "Last time", PR and trend. Clients that support MCP skills find it on their own; it is part of `mcp-server.js`, so there is nothing else to copy.

## Long analyses (tasks)

Long analyses, `personal_records` of every exercise and `exercise_progress` over more than four weeks (or with no start date), run as a task when your client supports MCP tasks: the client stays usable, checks on the task and can cancel it, and cancelling never changes anything. A question about the exercise name comes first, before the task starts. With a client that doesn't support tasks they answer like any other call.

## Development

`npm test` runs the server's tests, `npm run typecheck` checks the types and `npm run build` bundles the server. See `CLAUDE.md` for the layout and how to move the plugin submodule to a newer commit.

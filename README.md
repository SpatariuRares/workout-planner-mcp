# Workout Planner MCP server

An MCP server that lets an agent such as Claude Code read your training through the [Workout Planner](https://github.com/SpatariuRares/obsidian-workout-plugin) Obsidian plugin's own rules, so its figures match your tables and charts. It reads the vault from disk: Obsidian can stay closed, nothing goes over the network, and it never writes to your vault. It takes the log path, the exercise folder and the weight unit from the plugin's settings.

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

## Skill

The server ships a `log-review` skill, which teaches the agent to read progress, spot a stalled lift and summarize a week or a training block with these tools and the plugin's own meanings of training day, session, "Last time", PR and trend. Clients that support MCP skills find it on their own; it is part of `mcp-server.js`, so there is nothing else to copy.

## Long analyses (tasks)

Long analyses, `personal_records` of every exercise and `exercise_progress` over more than four weeks (or with no start date), run as a task when your client supports MCP tasks: the client stays usable, checks on the task and can cancel it, and cancelling never changes anything. A question about the exercise name comes first, before the task starts. With a client that doesn't support tasks they answer like any other call.

## Development

`npm test` runs the server's tests, `npm run typecheck` checks the types and `npm run build` bundles the server. See `CLAUDE.md` for the layout and how to move the plugin submodule to a newer commit.

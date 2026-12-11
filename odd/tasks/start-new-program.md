# start_new_program (plugin issue #144, parent spec #137)

Objective: an MCP tool that previews and, after confirmation, applies the plugin's "Start new program" plan with Obsidian closed. Branch `feat/144-start-new-program` (workout-planner-mcp), plugin submodule pinned to plugin `b38f4c1a` (local main, not pushed yet). Delivery: local commits only; push and PR are the user's decision. Test runner: `npm test` (Jest), plus `npm run typecheck` and `npm run build`.

## Specs

- **S1** (issue #144, verbatim): "`start_new_program()` calls the archive rule of #128, never file moves of its own." The tool calls `ProgramArchive.plan` / `ProgramArchive.apply` from the plugin (`@app/services/programs/ProgramArchive`), including the new plan's days (`days`, plugin #145/#153), with the plugin's settings (`currentProgramFolder`, `programArchiveFolder`, `programArchiveNamePattern`, `programIndexNote`, `writeProgramIndex`). Never re-implement planning, naming, id assignment or index text.
- **S2** (issue #144, verbatim): "The first call returns a preview of what would move. The vault changes only after confirmation through elicitation (when the client declares it) or a second call carrying the preview's token."
- **S3** (acceptance, verbatim): "The first call changes nothing and returns a preview"
- **S4** (acceptance, verbatim): "Confirming applies exactly the previewed archive; declining or cancelling changes nothing"
- **S5** (acceptance, verbatim): "A stale or wrong token changes nothing and says why"
- **S6** (acceptance, verbatim): "`server/discover` lists the tool"
- **S7** (user decision, 2026-12-11, answer to "How should `start_new_program` deal with links to the notes it moves?"): "Rewrite links (Recommended)" — "On disk, after each move, rewrite the [[links]] that point to the moved notes in the other vault notes (wikilinks and markdown links), with the same rules as finding a note. Matches Obsidian's behaviour; it re-implements a piece of Obsidian, so it needs thorough tests." The disk adapter's `fileManager.renameFile` moves the file and rewrites every link that resolved to it (wikilinks with `#heading`/`|alias`, embeds `![[...]]`, markdown links `[text](path.md)` with URL-encoding, links in frontmatter), so that each link still points to the moved note after the plan's new day notes (same names, possibly) are created. Links inside fenced code blocks and inline code are not links and stay as they are. Notes being moved get their own links rewritten too.
- **S8** (plugin #145 acceptance, verbatim): "The plan (moves and creations) is the same one the MCP server's `start_new_program` (#144) previews and applies." The tool accepts the days and their blocks and the result reports the plan's day errors and warnings; a plan with errors is never applied.
- **S9** (failure reporting, from `ProgramArchive.apply`): a failed apply says which notes were already moved or created and which step failed; nothing is retried.
- **S10** (docs): the README and `CLAUDE.md` of workout-planner-mcp say the server now has one tool that changes the vault (this one), that Obsidian should be closed while it runs, and describe the write adapter. Every other tool still never writes.

Assumption (not asked): the tool is not gated by the plugin's `startNewProgram` beta flag; the MCP server is itself an opt-in download.

## Tasks

| ID | Specs | Route | Status | Commit |
|----|-------|-------|--------|--------|
| T1 | S1, S7 | delegated (context backstop) | done: RED→GREEN vaultLinks.test (20), FsApp.test (10) | 7d1e1bd (pin 5d3a8e0) |
| T2 | S1–S6, S8, S9 | delegated (same writer, after T1) | done: RED→GREEN programTools.test (14), FsVault.test on disk (1); bundle stdio test | f8ef1b9 |
| T3 | S10 | delegated (same writer) | done: README, CLAUDE.md | f8ef1b9 |
| T4 | all | independent verifier (high risk: items 1 and 3) | done: S1–S8 pass, S9 blocker B1 fixed (RED→GREEN), S10 not verified by the verifier | see L5 |

## Log

- **L1** (2026-12-11, user): "implementale" — implement #144 (and so complete #137) in the workout-planner-mcp repository.
- **L2** (2026-12-11, user decision): links to moved notes are rewritten on disk ("Rewrite links (Recommended)").
- **L3**: base check with the new plugin pin: typecheck ok, 118/118 tests pass.
- **L4**: writer report checked by the parent: typecheck ok, 164/164 tests. Commits 5d3a8e0, 7d1e1bd, f8ef1b9. Independent verifier launched (T4).
- **L5**: verifier verdict: S1, S2, S3, S4, S5, S7, S8 pass; S6 pass through the existing test; S10 not verified; S9 failed (B1: a note whose links can't be written moved anyway and was reported as not moved). Fix: `FsApp.renameFile` checks every note to rewrite is writable before moving (nothing moves otherwise); past the move, a failed write no longer stops the other notes. Regression test in `FsVault.test.ts` (RED: note moved on disk; GREEN). Checks: typecheck ok, 165/165 tests, build ok.
- **L6**: non-blocking notes left for the user: a bare name shared by several notes resolves to the shortest path (Obsidian's exact choice not checked); reference-style link definitions, `.canvas` files are not rewritten; links in indented code and HTML comments are rewritten; vault-absolute markdown links become relative; frontmatter comments are dropped when a note gets its id; the plugin's log rewrite turns CRLF into LF and empty protocol into `standard`.

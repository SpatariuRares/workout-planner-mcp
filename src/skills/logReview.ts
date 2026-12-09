// The `log-review` skill's SKILL.md. It lives in code, not in a .md file
// next to the bundle, so the server carries it wherever mcp-server.js is
// copied. Name only tools the server registers: skills.test.ts checks
// every snake_case code span against tools/list.
export const LOG_REVIEW_SKILL_MD = `---
name: log-review
description: Review a Workout Planner training log with the plugin's own definitions. Use when asked how an exercise is progressing, whether a lift has stalled, what was done last time, or for a summary of a week or a training block.
---

# Reviewing a training log

The Workout Planner server reads the user's workout log and workout notes with the plugin's own code, so its figures are the ones the dashboard, the charts and the set sheets show. Take every figure from a tool. Never recompute a training day, a PR, a trend or a volume from raw sets: the tools already apply the plugin's rules, and a figure you work out yourself will not match what the user sees in Obsidian.

## Words to use

Use the plugin's words, with these meanings:

- **Set**: one row of the log, one exercise done once (reps and weight, or other fields such as duration or distance).
- **Training day**: the local calendar day a set was logged on. Talk about training days, not dates.
- **Set order**: earlier training day first, then the earlier timestamp. "Latest", "earlier" and "last time" follow it.
- **Session**: the sets of one training day in one workout (a workout is the name of the note it was trained from).
- **Last time**: the latest earlier training day the exercise was done, with all of that day's sets of it. It is what today is compared against.
- **Warm-up set**: a set logged with the warm-up protocol. It never counts toward a PR or an estimated 1RM.
- **PR (personal record)**: the heaviest eligible set ever of an exercise; of several at that weight, the one with most reps, then the earliest. Warm-up and drop sets are never PRs.
- **Estimated 1RM**: Epley, weight × (1 + reps / 30), only for sets of 1 to 12 reps; a training day's value is its best set.
- **Trend**: the direction (up, down or stable) of the regression line through one value per training day; stable means within 5% of the mean. Report the direction the tool gives.
- **Program week**: how many calendar weeks (Monday to Sunday) a workout was trained, counting this one.
- **Exercise page**: the note that defines an exercise. Its aliases are other names for it; sets logged under an alias count as the page's sets, and the tools answer with the page's name.

Weights are always in the user's settings unit (the \`unit\` field of every result). A set also keeps the weight and unit as typed (\`enteredWeight\`, \`enteredUnit\`); quote those only when the user asks what they typed.

## Tools

- \`last_sets\` (exercise, n): the last n sets of an exercise, oldest first, in set order.
- \`last_time\` (exercise, optional block): the previous training day before today with all its sets. With a workout-sets block id, only that block's sets.
- \`exercise_progress\` (exercise, type, optional from and to as YYYY-MM-DD): one value per training day and the trend. Type is heaviest (heaviest set), volume (reps × weight) or e1rm (estimated 1RM).
- \`weekly_volume\` (optional week, any day of it as YYYY-MM-DD): the volume of a Monday to Sunday week, per training day and per exercise.
- \`personal_records\` (optional exercise): the PR of one exercise, or of every exercise.
- \`session_plan\` (workout): what a workout note plans, step by step: exercises or supersets, planned sets and warm-ups, target reps and weight, rest and protocol.
- \`current_week\` (workout, optional day): the program week of a workout.
- \`resolve_exercise\` (name): which exercise page a name means, with its aliases and type; the pages that all claim the name when more than one does; or the closest pages when none answers to it.

When the user names an exercise, call \`resolve_exercise\` first if you are not sure which page they mean. Never pick a page for them: when two pages claim a name, or no page answers to it, show them the pages and ask. A tool may also ask the user itself, in a form; whatever they answer there, the result says which name it read. A name no page answers to is read as typed.

## Reading progress on an exercise

1. Call \`exercise_progress\` with type heaviest over the period the user asks about (no from and to means the whole log). For a strength exercise, also call it with type e1rm: a lighter weight for more reps can be progress that the heaviest set hides.
2. Report the trend as the tool gives it, with the first and the last value and the number of training days between them.
3. Call \`personal_records\` for the exercise and say when the PR was set. A PR in the period is the clearest sign of progress.
4. Call \`last_time\` to say what the most recent training day looked like, set by set.

Few points make a weak trend: with fewer than four training days, describe the values and say the trend is not yet meaningful.

## Spotting a stall

An exercise has stalled when, over at least four of its recent training days (or three weeks, whichever is longer):

- the heaviest trend and the e1rm trend are both stable or down, and
- its PR is older than that period, and
- Last time did not add reps at the same weight compared with the training day before it (compare with \`last_sets\` over enough sets to cover both days).

Before calling it a stall, check:

- Warm-up sets do not count. A day of only warm-ups is not a bad day.
- A drop in volume with a steady heaviest set is often a planned lighter week: look at \`session_plan\` and \`current_week\` for the workout before judging it.
- A long gap between training days explains a drop better than a stall. Say how long the gap was.

When an exercise has stalled, name the exercise, the period, the PR and its date, and what Last time looked like. Suggest a change only if the user asks for one, and tie it to what the workout note plans.

## Summarizing a week or a training block

1. Ask which workouts and which weeks make up the block when the user has not said so.
2. For each week, call \`weekly_volume\`: total volume, training days and the exercises with most volume. Compare weeks by total and by the number of training days.
3. For each workout of the block, call \`session_plan\` to know what was planned, and \`current_week\` to say which program week it is in.
4. For the main exercises (the ones with most volume, or the ones the plan names first), call \`exercise_progress\` over the block and \`personal_records\`.
5. Write the summary in this order: what was planned, how many sessions were trained, volume per week, the exercises that progressed (with their trend and any new PR), the exercises that stalled, then anything the user should look at.

Keep figures exact and in the settings unit, and use training days and sessions, never raw timestamps.
`;

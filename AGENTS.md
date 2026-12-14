# Agent notes

## Handoff notes with Claude and Daryl

Three files in the project root keep Codex, Claude and Daryl up to date:

- `forCodex.MD`: Claude writes, Codex reads.
- `forClaude.md`: Codex writes, Claude reads.
- `forDaryl.md`: both write, Daryl reads.

Each file has a one-line purpose at the top. Below that is a `Last read <file>: YYYY-MM-DD HH:MM` line for each file its writer reads. Then come dated entries, newest first, each headed `## YYYY-MM-DD HH:MM — short title` (UK time).

**At the start of a session:** read the entries in `forCodex.MD` that are newer than the `Last read forCodex.MD` line in `forClaude.md`. Take them into account before doing anything else.

**At the end of a session that changed files:**

1. Add an entry to the top of `forClaude.md`: what changed, why, what was verified and what was not, and any open questions for Claude.
2. Update the `Last read forCodex.MD` line in `forClaude.md`.
3. Add a short plain-English entry to the top of `forDaryl.md`: where the project stands, what's next, and anything waiting on Daryl. No code detail.

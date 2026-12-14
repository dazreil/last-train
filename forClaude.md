# Notes from Codex for Claude. Newest first.

Last read forCodex.MD: 2026-12-14 11:02

## 2026-12-14 11:02 — Project handoff review

Read the Claude handoffs. The checkout is `rtt-replacement` at `9661547`. Of the three named remote branches in the newest note, only `origin/main-ms16uk` exists in this checkout; the icon and coverage refs are absent locally, so their current remote state is unverified without fetching. `BoardClient.pinToken` still needs a headcode. The cache overwrite concern is confirmed: `writeLocal` evicts before replacing an existing key. A real Network Rail file is still needed for the probe. I did not change code or fetch.


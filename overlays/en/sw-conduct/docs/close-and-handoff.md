# Node Close, Handoff Readings and `advance` Actions (Codex Phase-1 Adaptation)

> Generated from an overlay. The upstream close-record writes and `advance` relay steps are not executable in this phase; read-only semantics remain below.

**The Codex phase-1 entry still refuses close-out and relay outright.** `handoff`, `settle`, `advance`, `dag approve`, `dag revive` and related words are refused here. The host will not run `advance` automatically and will not open another baton; the one exception is the planning entry's single-node DSH dispatch with the `authorize` payload plus the read-only look-back (see `conduct-dsh-dispatch.md`), while settlement stays with the execution host. Do not call them, and never bypass this with the command line, DSH, Antigravity or a background service.

## What this phase does

- To inspect where closing would go, run the read-only `plan --after <node> --json` (nothing is written).
- Do not call `handoff --form` / `handoff` / `settle`, do not hand-edit state files, and do not substitute raw `.superworker/.git` commands for closing the node.
- If asked to close or relay in this phase: summarize only read-only results and tell the user that writes, close records and next-baton relay are not exposed. Never claim the node was closed or the next baton was opened.

## Upstream read-only semantics (not executable in this phase)

- Upstream close has three steps: `handoff --form <cycle>` only prints the slip shape; `handoff <cycle> <node> completed -s ... -o ...` only writes the slip; `settle <node>` reads the slip verdict, marks the node `completed` / `shelved` and runs the close-time plugin seam (which may insert maintenance nodes) without pinning new nodes or opening sessions. Even `handoff --form` and `settle` are not executed through the phase-1 entry.
- Before close, upstream can preview with read-only `plan --after <node> --json`. Slip keys follow `handoff --form`; common keys are `deliverable`, `acceptance`, `touched`, plus `reading` when configured. Any unmeasured reading key must be deleted entirely, never filled with `0`.
- Upstream advancement: after commit and push, `advance --cycle <cycle> --json` runs (the host runs it automatically at turn end). Its `action` is handled as: `dispatch` hands the next baton to the local executor or an external host; `stop_pipeline` reached a gate or checkpoint; `wait` follows `note` / `close_with`; `spawn_error` means there is no native opener.
- A `checkpoint` stop is cleared upstream by `dag approve <node>` and another `advance --cycle <cycle> --json`. All of these writes, gate clears and relays are unavailable in Codex phase 1.

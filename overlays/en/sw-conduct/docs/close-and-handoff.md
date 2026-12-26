# Node Close, Handoff Readings and `advance` Actions (Codex Phase-1 Adaptation)

> Generated from an overlay. The upstream close-record writes and `advance` relay steps are not executable in this phase; read-only semantics remain below.

**The Codex phase-1 entry refuses close-out and relay by default; close-out has exactly one exception.** `advance`, `dag approve`, `dag revive` and related words are refused here. The host will not run `advance` automatically and will not open another baton. The exception: a **desktop-delivered node** (the planning entry's authorized `dispatch` with the `authorize` payload routed at the `codex` host, see `sw-route`'s `cycle-launch.md`) is closed out by its own dispatched chat — `handoff` first, then `settle`, always carrying the `delivery` token in the tool call (the one that chat's prompt received; the entry verifies it against the workspace's delivery record and releases exactly that one node). Calls without the token, with a wrong token, for another node, or from the planning side are refused; the settlement of a `dsh` or `antigravity` dispatch stays with the selected execution host. Never bypass these refusals with the command line, DSH, Antigravity or a background service.

## What this phase does

- To inspect where closing would go, run the read-only `plan --after <node> --json` (nothing is written).
- Do not call `handoff --form` / `handoff` / `settle` on your own initiative, do not hand-edit state files, and do not substitute raw `.superworker/.git` commands for closing the node. The one exception is above: a desktop-delivered chat closes out its own node through the tool with the delivery token from its prompt.
- If asked to close or relay in this phase: summarize only read-only results and tell the user that writes, close records and next-baton relay are not exposed. Never claim the node was closed or the next baton was opened.

## Upstream read-only semantics (not executable in this phase)

- Upstream close has three steps: `handoff --form <cycle>` only prints the slip shape; `handoff <cycle> <node> completed -s ... -o ...` only writes the slip; `settle <node>` reads the slip verdict, marks the node `completed` / `shelved` and runs the close-time plugin seam (which may insert maintenance nodes) without pinning new nodes or opening sessions. Even `handoff --form` and `settle` are not executed through the phase-1 entry.
- Before close, upstream can preview with read-only `plan --after <node> --json`. Slip keys follow `handoff --form`; common keys are `deliverable`, `acceptance`, `touched`, plus `reading` when configured. Any unmeasured reading key must be deleted entirely, never filled with `0`.
- Upstream advancement: after commit and push, `advance --cycle <cycle> --json` runs (the host runs it automatically at turn end). Its `action` is handled as: `dispatch` hands the next baton to the local executor or an external host; `stop_pipeline` reached a gate or checkpoint; `wait` follows `note` / `close_with`; `spawn_error` means there is no native opener.
- A `checkpoint` stop is cleared upstream by `dag approve <node>` and another `advance --cycle <cycle> --json`. All of these writes, gate clears and relays are unavailable in Codex phase 1.

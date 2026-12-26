# Manual Startup and Cycle Selection (Codex Phase-1 Adaptation)

> The upstream document describes `/sw-conduct` manual startup, cycle selection and `advance` stopping rules. This file is generated from an overlay and applies only the read-only override; upstream semantics stay below as reference.

**The Codex phase-1 production entry is read-only in this manual-startup scenario.** `cycle start`, `cycle add`, `dag approve` and `dag revive` — the launch and gate-clearing words — are refused outright; `advance` stays read-only here (`advance <cycle> --preview`), and its other two faces (one wave under a whole-line grant, `--stop`) belong to the planning side's whole-line advance behind a grant (see `sw-route`'s `cycle-launch.md`), never run from this startup scenario; the `hold` claim and the single-node DSH dispatch with the `authorize` payload open only through the planning entry on the user's explicit authorization, never via this scenario. The plugin opens no new session on its own, queues nothing and forwards nothing; never bypass this with the command line, DSH, Antigravity or a background service.

## This phase only reads

- When the user manually invokes `$codex-superworker:sw-conduct`, `status`, or describes a task to run, first run `cycle list`, then `cycle current` / `plan` as needed, and report the existing cycles and state truthfully.
- Do not advance, start up or clear gates. Tell the user that this planning entry is used read-only in this scenario (to inspect existing records, including the read-only `advance <cycle> --preview`): landing, launch, gate clearing and relay are not exposed here, while planning writes, the authorized dispatch and the restricted whole-line advance run only through the planning entry within its boundary, never via this scenario. Never claim "started", "running" or "waiting for the next baton".

## Upstream semantics (read-only reference, not executable)

- Upstream manual entry uses `cycle list` + `cycle current` to tell `running` / `waiting` / no cycle, then decides between `advance --cycle <id> --json` and start-up.
- Upstream start-up needs ready nodes already on the graph colored into the new line: `cycle start <slug> --title ... --nodes <ids>`, then `advance --json`.
- Upstream `advance` pins top-ranked free slots (up to `parallel`), materializes prompts and run documents and hands them to the executor. With a native opener it opens sessions immediately and ends this session; without one it returns `spawn_error` and hands over keys.
- Stop gates are derived live from node `mode` (e.g. `checkpoint`) and `when_shelved`; upstream clears them with `dag approve` / `dag revive` and runs `advance` again. None of these operations run in this phase; contract facts remain in `conduct-state.md`.

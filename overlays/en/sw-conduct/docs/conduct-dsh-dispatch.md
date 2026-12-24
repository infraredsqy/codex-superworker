# DSH Dispatch Chain (Upstream Read-only Reference)

> This file was the upstream DSH host dispatch-chain description. Codex phase 1 enables no DSH dispatch, Sidecar control plane, host relay or `DSH_CONDUCT_SPAWN_DRY_RUN` drill: the production entry is read-only, `dispatch` / `advance` are refused, and nothing is forwarded, started, queued or parked through DSH or Antigravity. The entry only exposes the read-only planning surface (graph queries, `cycle preflight` checks, `hosts`/`hosts --models` discovery with targeted catalogs, the side-effect-free `dispatch <cycle> --dry-run` rehearsal); the notes below are kept only as upstream read-only reference.

Upstream DSH dispatch facts (read-only):

- The host-side judge drives `advance` and only proceeds when the plan answers `dispatch`; on `wait` it stops strictly. Panel clicks and automatic relay (on turn end or session disposal) feed that same judge.
- On the default route the host creates and tracks sessions in-process and attaches each to its target workspace root; external routes open the session out-of-process, and this host neither tracks it nor receives a completion callback. There is no cross-host polling.
- The static prompt is only a one-line invocation `/sw-conduct <node-id> [pipeline]`; dynamic context and user instructions are injected per turn by the host, never baked into the static prompt.
- Dispatch order: read the `started` claim → plugin dispatch gate (read-only, idempotent, may refuse while leaving the claim untouched) → materialize launch files → call executor to open a session → write the `started` claim last. A process without an opener refuses `dispatch`; `advance` only pins nodes and records `spawn_error`; `settle` only updates records and opens no session.
- Upstream also has `DSH_CONDUCT_SPAWN_DRY_RUN`, `DSH_CONDUCT_MODEL` and other host switches. The Codex plugin phase 1 never reads or enables them, and none of the DSH channels named here can be called. The only rehearsal the entry exposes is `dispatch <cycle> --dry-run`: it resolves routes and gates read-only, writes no `started` claim and opens no session.

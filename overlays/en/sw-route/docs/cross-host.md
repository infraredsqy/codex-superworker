# Cross-host and Multi-model Routing (Codex Phase-1 Read-only Reference)

**Cross-host routing, model discovery and configuration writes are not exposed in this phase.** `hosts`, `hosts --models`, `config set` and any cross-host dispatch are refused by the read-only production entry; never forward, relay, start a chat or queue through DSH, Antigravity or another host. The upstream semantics below are kept for reference only.

## Upstream semantics (not executable in this phase)

- Upstream runs `hosts` to probe online local hosts and their `modelFormat`, then `hosts --models <host>` on demand for one host; never fan out `--models` to every host and never guess model IDs.
- `model` is merged per host and binds a model to an optional thinking effort; the explicit-model gate is on by default, so a cross-host dispatch without a model is refused with `model_required`.
- Routing a node or cycle off the current host requires the user's explicit approval first, with a "node / cycle → target host → model name & ID" allocation table and quota/billing notes.
- The phase-1 entry is read-only: none of those commands, writes or dispatches are available; only existing graphs and existing settings can be read (`config get` / `config list` / `config describe`).

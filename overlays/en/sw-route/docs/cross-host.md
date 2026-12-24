# Cross-host and Multi-model Routing (Codex Phase-1 Read-only Reference)

**This phase exposes read-only host and model discovery, but no cross-host writes or dispatch.** `hosts` (discover reachable hosts) and `hosts --models <host>` (targeted model catalog of one named host) are available; `config set` and any cross-host dispatch are refused by the read-only production entry; never forward, relay, start a chat or queue through DSH, Antigravity or another host. Validate selections with the read-only `cycle preflight` and rehearse dispatch intent with the side-effect-free `dispatch <cycle> --dry-run`; neither claims, writes or opens anything. Host and model listings are planning readings only: listing a model does not mean execution capability exists. The upstream semantics below are kept for reference only.

## Upstream semantics (read-only reference; the targeted-query and gate semantics are provided read-only by this entry)

- Upstream runs `hosts` to probe online local hosts and their `modelFormat`, then `hosts --models <host>` on demand for one host; never fan out `--models` to every host and never guess model IDs.
- `model` is merged per host and binds a model to an optional thinking effort; the explicit-model gate is on by default, so a cross-host dispatch without a model is refused with `model_required`.
- Routing a node or cycle off the current host requires the user's explicit approval first, with a "node / cycle → target host → model name & ID" allocation table and quota/billing notes.
- The phase-1 entry is read-only: configuration writes and dispatches are unavailable; only existing graphs and settings can be read (`config get` / `config list` / `config describe`), hosts can be discovered with targeted model catalogs, and selection checks and dispatch rehearsals can run.

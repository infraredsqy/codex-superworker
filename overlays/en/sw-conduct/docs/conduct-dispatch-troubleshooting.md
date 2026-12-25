# DSH Dispatch Troubleshooting (Upstream Read-only Reference)

> The upstream file is a DSH host dispatch troubleshooting manual (`no-session-service`, Sidecar control plane, external-route callbacks, etc.). Codex phase 1 runs no conduct-side DSH dispatch chain, starts no Sidecar and relies on no model fallback or automatic recovery; the notes below remain only as upstream read-only reference.

## Upstream facts (not executable in Codex phase 1)

- External routes have no completion callback and no automatic recovery: external sessions never emit on the host event bus, the host receives no external termination reason, and waiting/continuation is decided by the normal plan/judge path (the host judges only sessions it opened itself).
- When upstream dispatch is refused (`no-session-service`, `prompt-missing`, `open-failed`) no `started` claim is written; the panel shows the error `detail` to the user and automatic relay logs a warning without throwing onto the event bus.
- If a session opened but writing the `started` claim failed, upstream errors with the session ID so a duplicate dispatch is avoided; recovery follows `cycle retry <cycle> <node> --drop` → `hold` → `advance` or the normal plan path.
- Upstream external transport prefers the Sidecar control plane and falls back to the hub when unavailable (authentication failures refuse directly); on `approval-required` it warns or refuses per host policy.
- In Codex phase 1 none of these conduct-side dispatch channels, Sidecars or retry paths are open: `advance` and a real `dispatch` without the `authorize` payload are refused outright, and nothing is forwarded, queued, started or parked; the entry's only enabled DSH channel is the single-node authorized dispatch with the `authorize` payload (acceptance receipt, pending check, never re-dispatched automatically), beside the side-effect-free `dispatch <cycle> --dry-run` rehearsal and the read-only `cycle preflight` check.

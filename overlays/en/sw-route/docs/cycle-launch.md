# Start a cycle

1. Use `superworker` to inspect `plan`, create the approved graph and write specifications and selections. Stop if the ledger is missing.
2. Check dependencies, mode, concurrency and costs per host with the [routing guide](cross-host.md). Both `cycle preflight` and `advance <cycle> --preview` are read-only.
3. After approval for the line, use `{"word":"advance","args":["<cycle>"],"authorize":{"cycle":"<cycle>"},"cwd":"<absolute workspace>"}`. Core claims one wave. Each execution host settles and continues locally. The planner may disconnect. Do not poll.
4. On user request, use `cycle pause <cycle>` or `cycle resume <cycle>` with `authorize: {cycle}`. A pause leaves active work alone. Check the plan after resume and advance once if authorized and idle.

For one held node, use `dispatch <cycle>` with `authorize: {node}`. This authorizes one open. Peer hosts apply their own pipeline rules. Explain possible continuation and arrange a pause if needed. A local Codex task delivered individually stops after settlement.

Two-step desktop delivery creates a chat first. Only after the user sees and approves the chat in the shared desktop, use `dispatch <cycle> --visible` in Codex with that node authorization to send one turn. Reconcile uncertain outcomes first.

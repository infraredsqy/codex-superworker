# Host relay

Each execution host files its own ticket, settles and calls its local Core. Inspect the shared record with read-only `plan` and `cycle show`. The planner never watches or settles for another host.

DSH and Antigravity receive normal pipeline work. Codex creates a chat first. Wait until the user sees and confirms it, then use `dispatch <cycle> --visible` with `authorize: {node}` at the shared Codex entry. Acceptance alone cannot prove completion.

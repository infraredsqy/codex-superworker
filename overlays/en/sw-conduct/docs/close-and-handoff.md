# Handoff and settlement

Verify artifacts, required cleanup, authorized records and downstream readability before closing. Use read-only `plan` to check state. Arrange a pause first if required post-settlement work blocks the next node.

Only the receiving chat passes absolute `cwd` and `delivery: {token}` to `superworker`. Follow the delivery instructions. File `handoff <cycle> <node> <status> -s <summary> -o <JSON>` then `settle <node> --json`. Report actual results, evidence and touched files. Use the appropriate status for failure or stop. Do not settle a failed handoff. `--dry-run` previews only.

After successful pipeline settlement the tool calls Core once. Core applies dependencies, checkpoints, pauses and concurrency. Never call `advance` again. A single local delivery stops after settlement. If relay fails, report the successful settlement and the remaining blocker separately. Never resend uncertain work.

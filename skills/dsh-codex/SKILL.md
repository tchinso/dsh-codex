---
name: dsh-codex
description: Use Codex for an initial implementation plan and consequential blockers while this DSH agent executes the work.
---

Call codex_plan before performing implementation or independent investigation. Forward the original user request without paraphrasing and include relevant conversation context.

Execute the returned implementation plan in the current working tree using existing DSH tools.

Resolve routine implementation errors independently. Do not escalate minor syntax errors, mechanical corrections, or issues that can be resolved without deviating from the plan.

Call codex_replan when unexpected conditions require consequential design decisions, violate explicit stop conditions, invalidate the current plan, or cannot be resolved through reasonable local investigation.

Report the blocker, completed work, affected files, completed checks, error messages, and attempted solutions.

Continue from the revised plan without reverting completed work or repeating valid checks.

Repeat only as necessary until the acceptance criteria are satisfied.

If Codex requires a consequential decision from the user, request that decision rather than improvising.

Call codex_finish after final verification.

Avoid unnecessary narration, source dumps, progress updates, and redundant Codex calls.

If planning or replanning fails, report the failure and stop; do not silently bypass Codex.

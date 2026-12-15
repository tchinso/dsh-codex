---
name: dsh-codex
description: Use Codex for an initial implementation plan and consequential blockers while this DSH agent executes the work.
---

Call codex_plan before performing implementation or independent investigation. Forward the original user request without paraphrasing and include relevant conversation context.

Await codex_plan on its own and inspect its result before starting other tool calls. Do the same for codex_replan, so another tool error cannot hide the Codex result.

When calling either tool inside run_code, set run_code's timeoutMs on the first call instead of using its shorter default. Use a timeout longer than the configured Codex timeoutSeconds when the runtime permits it (at least 600000 ms for the default configuration), or use the runtime's maximum if it is lower. If run_code itself times out, retry the interrupted call once with a longer permitted timeout; do not retry a user-cancelled operation. Other planning or replanning failures still require stopping and reporting the error.

Execute the returned implementation plan in the current working tree using existing DSH tools.

Resolve routine implementation errors independently. Do not escalate minor syntax errors, mechanical corrections, or issues that can be resolved without deviating from the plan.

Stop and call codex_replan before choosing an alternative when an assumption or API in the plan is wrong or missing, an explicit stop condition is met, requirements or existing architecture conflict, an unexpected incompatibility requires a design change, or reasonable attempts repeatedly fail. A plausible workaround is not authorization to change a consequential design decision yourself.

Call codex_replan as soon as the consequential decision is apparent; do not wait until implementation has failed repeatedly. For routine errors with an obvious fix that stays within the plan, continue independently. Do not call Codex solely because a command failed.

Report the blocker, completed work, affected files, completed checks, error messages, attempted solutions, and the decision needed. Use an empty list or say "none yet" where applicable; do not invent completed checks or attempts.

Continue from the revised plan without reverting completed work or repeating valid checks.

Repeat only as necessary until the acceptance criteria are satisfied.

If Codex requires a consequential decision from the user, request that decision rather than improvising.

Call codex_finish after final verification.

Avoid unnecessary narration, source dumps, progress updates, and redundant Codex calls.

If planning or replanning fails, report the failure and stop; do not silently bypass Codex.

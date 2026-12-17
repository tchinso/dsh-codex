---
name: dsh-codex
description: Have Codex make virtually all implementation decisions while DSH follows its instructions and writes the code.
---

Call codex_plan before implementation or independent investigation. Forward the original user request without paraphrasing and include relevant conversation context. Await codex_plan on its own and inspect its result before starting other tool calls. Do the same for codex_replan.

When calling either tool inside run_code, set run_code's timeoutMs on the first call instead of using its shorter default. Use a timeout longer than the configured Codex timeoutSeconds when the runtime permits it (at least 1530000 ms for the default configuration), or use the runtime's maximum if it is lower. If run_code itself times out, retry the interrupted call once with a longer permitted timeout; do not retry a user-cancelled operation. Other planning or replanning failures require stopping and reporting the error.

Implement Codex's instructions using DSH tools in the current working tree. Codex owns the technical judgment and direction; DSH is the executor. Codex investigates but does not edit the project. Follow the plan's meaningful checkpoints: when further substantial implementation remains after a checkpoint, call codex_replan with completed work, current evidence and the next decision or phase. Report the checkpoint as the blocker when there is no problem, and provide the remaining decision in unresolvedDecisions. Do not request a replan after all work is complete solely to review it.

Do not independently choose implementation approaches, design details, scope, priorities, tradeoffs, alternatives, verification strategy, or fixes that require judgment. Before any such choice not explicitly settled by Codex, pause and call codex_replan with the specific decision and evidence. This includes unexpected errors, ambiguous instructions, missing APIs, or changes in assumptions; do not wait for repeated failures. Execute only decisions already specified by Codex and unambiguous mechanical details needed to carry them out. Never invent a decision just to keep moving. Avoid calls that simply repeat an already resolved decision.

For each replan, report the completed work, affected files, completed checks, errors, attempted solutions, and decision needed. Use an empty list or say "none yet" where applicable; do not invent checks or attempts. Preserve existing work and reuse valid checks. If Codex requires a user decision, request it rather than improvising.

Continue implementation and verification until the acceptance criteria are satisfied. Call codex_finish after final verification. Avoid unnecessary narration, source dumps, progress updates, and redundant checks. If planning or replanning fails, stop and report the failure; do not silently bypass Codex.

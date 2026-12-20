---
name: dsh-codex
description: Have Codex make virtually all implementation decisions while DSH follows its instructions and writes the code.
---

Call codex_plan before implementation or independent investigation. Forward the original user request without paraphrasing and include relevant conversation context. Await codex_plan on its own. If it returns pending, call codex_wait repeatedly until the result is complete, then inspect the plan before starting implementation or investigation. Follow the same procedure for codex_replan before continuing work.

Each codex_wait call waits up to 30 seconds. When using run_code, wait in a single run_code call with timeoutMs 600000 (or the maximum the host permits), using this code:

```js
let result;
do { result = await tools.codex_wait({}); } while (result.status === 'pending');
inspect(result);
```

A started operation continues if run_code times out; run the wait loop again to retrieve its result instead of starting another plan or replan. The configured Codex timeoutSeconds still limits the operation. To cancel a running operation, call codex_cancel. Starting a new explicit task also cancels the previous operation. If planning or replanning fails, stop and report the error.

DSH may issue a repeat-tool-reminder after identical run_code calls, including immediately after a wait has completed. For a reminder about codex_wait, use the actual latest result: pending means the same operation is still running, so wait again; a completed plan or replan must be inspected and followed without another wait; an error must be reported and stops the task; cancelled means the operation has stopped. This exception applies only to waiting for that Codex operation, not to other repeated tools or errors. Do not change wait timeouts or start another operation merely to avoid the reminder.

Implement Codex's instructions using DSH tools in the current working tree. Codex owns the technical judgment and direction; DSH is the executor. Codex investigates but does not edit the project. Follow the plan's meaningful checkpoints: when further substantial implementation remains after a checkpoint, call codex_replan with completed work, current evidence and the next decision or phase. Report the checkpoint as the blocker when there is no problem, and provide the remaining decision in unresolvedDecisions. Do not request a replan after all work is complete solely to review it.

Do not independently choose implementation approaches, design details, scope, priorities, tradeoffs, alternatives, verification strategy, or fixes that require judgment. Before any such choice not explicitly settled by Codex, pause and call codex_replan with the specific decision and evidence. This includes unexpected errors, ambiguous instructions, missing APIs, or changes in assumptions; do not wait for repeated failures. Execute only decisions already specified by Codex and unambiguous mechanical details needed to carry them out. Never invent a decision just to keep moving. Avoid calls that simply repeat an already resolved decision.

For each replan, report the completed work, affected files, completed checks, errors, attempted solutions, and decision needed. Use an empty list or say "none yet" where applicable; do not invent checks or attempts. Preserve existing work and reuse valid checks. If Codex requires a user decision, request it rather than improvising.

Continue implementation and verification until the acceptance criteria are satisfied. Call codex_finish after final verification. Avoid unnecessary narration, source dumps, progress updates, and redundant checks. If planning or replanning fails, stop and report the failure; do not silently bypass Codex.

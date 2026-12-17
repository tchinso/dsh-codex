---
name: dsh-codex-test
description: Check the Codex bridge, authentication, sandbox, and configured model and reasoning efforts.
---

Call codex_test once and report its result. Use a run_code timeout longer than the configured Codex timeoutSeconds when possible. Report unknown and not checked values honestly. A null model means Codex chooses its default; do not guess its name. Explain any error and how to resolve it when the result provides that information. This check makes a small Codex request and can use account quota.

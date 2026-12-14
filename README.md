# dsh-codex

An opt-in DeepSeek Harness (DSH) bundle that asks the locally authenticated Codex CLI for an implementation plan. The current DSH agent implements the plan in the existing workspace and can ask Codex to resolve consequential blockers in the same planning session.

## Prerequisites

- Windows 11, Node.js 24.9 or later, npm, and a DSH installation. The integration targets DSH 0.2.2-rc.5. Newer releases may change plugin APIs.
- The official `codex.exe` on `PATH`, signed in with `codex login`. No separate API key is needed for an existing Codex account.
- A DSH profile with the tools, skills, agents and working-directory services enabled. DSH's package manager requires pnpm, or the package manager provided by the DSH desktop application.

Codex must support the CLI options used by this bundle. The plugin fails closed when it cannot establish the required read-only configuration. The planner ignores the user-level Codex configuration for execution, allowing user-only MCP entries to remain in place. It refuses all project configuration layers and non-user MCP entries, including disabled ones, and a non-default model provider because their external capabilities cannot be constrained by the filesystem sandbox.

## Build and install

From this directory in PowerShell:

```powershell
npm install
npm run build
npm test
npm pack
dsh plugin --profile web add "file:$((Resolve-Path .\dsh-codex-0.1.0.tgz).Path)" --config.auto-install-peers=true
```

Replace `web` with your DSH profile name. `dsh plugin` forwards the package operation to pnpm and enables the bundle in that profile. Restart DSH if its plugin changes are not applied live. For the `desktop` profile, use the DSH command shipped with the Desktop installation; the npm CLI cannot manage that profile.

To update the local package, rebuild and pack it, then reinstall it:

```powershell
npm run build
npm pack
dsh plugin --profile web add "file:$((Resolve-Path .\dsh-codex-0.1.0.tgz).Path)" --config.auto-install-peers=true
```

To uninstall:

```powershell
dsh plugin --profile web remove dsh-codex
```

These commands modify only the selected DSH profile when you run them. No package is published. The plugin is not installed into Codex.

## Use

In a DSH conversation, explicitly start a task with:

```text
$dsh-codex Improve the settings UI of this application.
```

The plugin starts planning before the DSH model's next step. After receiving the plan, the existing DSH agent carries it out. It can call `codex_replan` for a consequential blocker, and `codex_finish` after verification. Ordinary requests do not start Codex. A planning failure stops the requested workflow instead of silently bypassing it.

The initial planning hook includes a bounded, heuristic selection of the current session's earlier discussion. For requests depending on earlier decisions, include the essential details in the invoked message as well. Attachments must be described in text.

## Configuration

DSH exposes the bundle's schema in its plugin settings. Options are the Codex model, independent planning and replanning reasoning efforts, replan limit (default 5), timeout in seconds (default 600), session resumption, and paths to prompt overrides. The default reasoning effort is `high`; an empty model uses the existing Codex default. Use values supported by your installed Codex version. Replanning needs session resumption enabled.

The packaged [planning instructions](prompts/plan.md) and [replanning instructions](prompts/replan.md) can be customized without rebuilding by setting the respective prompt override paths to editable Markdown files outside the installed package. Overrides outside the package survive reinstalls.

## Isolation and lifecycle

The planner requests Codex's read-only sandbox and noninteractive approval policy in the current workspace. On this Windows host, Codex reported that its sandbox needs an update; the plugin refuses to launch a planner until it is ready. A separate minimal model-only call succeeded, but did not verify the sandbox. Configuration can change between the safety preflight and CLI startup, so the preflight does not guarantee isolation. The plugin uses the official CLI's machine-readable events and resumes the exact thread created for the active task; it never uses a global "last session". Calls to a task are serialized, repeated blockers and the replan limit are guarded, and cancellation or timeout terminates plugin-owned processes. The plugin does not delete Codex history.

The plugin collects bounded working-tree metadata and paths, rather than file contents or diffs, without resetting or stashing changes. Codex can inspect the workspace directly under its configured read-only sandbox. The plugin keeps task state in memory: after a DSH restart or plugin reload an interrupted workflow cannot currently be resumed automatically.

## Troubleshooting

- **Codex not found or authentication failed:** check `codex --version` and `codex login status` in the environment launching DSH.
- **Configuration cannot be isolated:** the plugin reports the safety check failure. Check Codex CLI compatibility and effective MCP/provider configuration before retrying.
- **Model or reasoning effort rejected:** select a value supported by the installed Codex CLI and model.
- **Timeout, cancellation, or replan limit:** the existing working tree remains in place. Resolve the reported issue before starting a new explicit task.
- **Plugin unavailable:** verify the chosen DSH profile, package installation, service availability, and whether DSH needs a restart.

## Compatibility limitations

DSH's built-in explicit skill gesture in 0.2.2-rc.5 is `/name`; this bundle implements the requested `$dsh-codex` gesture with its own pre-step hook. Actual model behavior after plan delivery depends on the configured DSH model following the skill instructions. DSH 0.3.0 and later have not been tested. Codex CLI support varies by version; unsupported safety options are errors rather than an unsafe fallback. Optional final Codex review is not implemented.

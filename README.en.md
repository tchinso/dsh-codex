# dsh-codex

[한국어](README.md) | English

An opt-in DeepSeek Harness (DSH) bundle that delegates planning and most technical decisions to the locally authenticated Codex CLI. DSH implements and verifies the work following Codex’s instructions.

## Contents

- [Prerequisites](#prerequisites)
- [Install](#install)
- [Model configuration](#model-configuration)
- [Update and uninstall](#update-and-uninstall)
- [Build locally](#build-locally)
- [Use](#use)
- [Configuration](#configuration)
- [Isolation and lifecycle](#isolation-and-lifecycle)
- [Troubleshooting](#troubleshooting)
- [Compatibility limitations](#compatibility-limitations)

## Prerequisites

- Windows 11, Node.js 24.9 or later, pnpm (or the package manager provided by DSH), and a DSH installation. The integration targets DSH 0.2.2-rc.5. Newer releases may change plugin APIs.
- A signed-in Codex account. No separate API key is needed for an existing Codex account.
- A DSH profile with the tools, skills, agents and working-directory services enabled. DSH's package manager requires pnpm, or the package manager provided by the DSH desktop application.

The planner uses the official Codex CLI. Only when its executable is missing does the plugin look for an existing npm installation; if none is found, it uses npm or pnpm to install the official `@openai/codex` in a user-specific directory and retries once. Automatic installation requires network access. Authentication and sandbox errors do not trigger installation, and no model calls are used to check installation.

If you are not already signed in, run `codex login` when `codex` is on PATH. If the plugin installed the CLI into its user-specific directory, sign in from PowerShell with:

```powershell
node "$env:LOCALAPPDATA\dsh-codex\codex-cli\node_modules\@openai\codex\bin\codex.js" login
```

Codex must support the CLI options used by this bundle. The plugin fails closed when it cannot establish the required sandbox configuration. The plugin ignores the user-level Codex configuration for execution, allowing user-only MCP entries to remain in place. On Windows it validates and preserves the selected `windows.sandbox` setting. It refuses all project configuration layers and non-user MCP entries, including disabled ones, and a non-default model provider because their external capabilities cannot be constrained by the filesystem sandbox.

## Install

Install from the GitHub repository in PowerShell. Access to the repository is required:

```powershell
dsh plugin --profile web add github:tchinso/dsh-codex --config.auto-install-peers=true
```

Alternatively, use the HTTPS Git URL:

```powershell
dsh plugin --profile web add git+https://github.com/tchinso/dsh-codex.git --config.auto-install-peers=true
```

Replace `web` with your DSH profile name and restart that profile. Use the DSH command shipped with Desktop to manage its `desktop` profile. This installs the plugin into DSH, not Codex.

## Model configuration

For the Desktop profile, add or edit `config` in the existing `dsh-codex` entry in `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`. Keep the other entries intact.

```yaml
- id: dsh-codex
  name: 'dsh-codex'
  config:
    model: gpt-6.2-sol  # Example; omit or leave empty to use the Codex default
    planningEffort: high
    replanningEffort: high
    maxReplans: 15
    timeoutSeconds: 1500
    resume: true
```

The plugin's `model` setting takes precedence over the Codex default. Choose a model available in your Codex installation and restart DSH after making changes.

`planningEffort` and `replanningEffort` accept `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, and `persistent`; the default is `high`. Values are passed directly to Codex and support depends on the installed Codex CLI version and selected model. `timeoutSeconds` also applies to `persistent`.

When `codex_plan` or `codex_replan` returns pending, call `codex_wait` in a loop inside one `run_code` call until it completes. Each wait lasts at most 30 seconds; set the `run_code` timeout to 600000ms or the host's maximum. A started operation continues if `run_code` times out; run the wait loop again to retrieve the result. The configured `timeoutSeconds` still limits the Codex operation. Call `codex_cancel` to cancel a running operation; starting a new explicit task also cancels the previous operation. Stopping the DSH run alone may leave Codex running in the background; call `codex_cancel` to stop it.

DSH may issue a repeated-tool reminder during a normal `codex_wait` or immediately after it completes. The plugin guides the agent to use the latest result: keep waiting if pending, or follow the completed plan. Reminders for other repeated tools still apply.

## Update and uninstall

To update to a new GitHub commit, replace `<full-commit-SHA>` with its full commit SHA, then restart the profile:

```powershell
dsh plugin --profile web add 'github:tchinso/dsh-codex#<full-commit-SHA>' --config.auto-install-peers=true
```

To uninstall, run the following command and restart the profile:

```powershell
dsh plugin --profile web remove dsh-codex
```

## Build locally

From this directory in PowerShell:

```powershell
npm install
npm run build
npm test
npm pack
dsh plugin --profile web add "file:$((Resolve-Path .\dsh-codex-0.7.2.tgz).Path)" --config.auto-install-peers=true
```

Replace `web` with your DSH profile name. `dsh plugin` forwards the package operation to pnpm and enables the bundle in that profile. Restart DSH if its plugin changes are not applied live. For the `desktop` profile, use the DSH command shipped with the Desktop installation; the npm CLI cannot manage that profile.

To update the local package, rebuild and pack it, then reinstall it:

```powershell
npm run build
npm pack
dsh plugin --profile web add "file:$((Resolve-Path .\dsh-codex-0.7.2.tgz).Path)" --config.auto-install-peers=true
```

The `dsh plugin` commands update the selected DSH profile; the build commands run in the checkout. No package is published. The plugin is not installed into Codex.

## Use

In a DSH conversation, type `/` and select `dsh-codex` from the skill suggestions, or type it directly:

```text
/dsh-codex Improve the settings UI of this application.
```

The existing `$dsh-codex` invocation also works:

```text
$dsh-codex Improve the settings UI of this application.
```

The DSH agent calls `codex_plan` before implementation. Codex investigates in a read-only workspace and decides the implementation approach and technical choices. DSH writes and verifies the code by following its instructions, and asks Codex through `codex_replan` when a decision or direction for the next phase is needed. Calls appear in the tool-call history; DSH calls `codex_finish` after verification. Ordinary requests do not start Codex. A planning failure must stop the workflow.

The planner must report inspecting relevant files. A reported investigation failure or an empty inspected-file list is returned as an error rather than a successful plan. This check relies on the model's report; it does not independently prove that files were read.

When an unexpected situation requires a consequential decision outside the plan, DSH should call `codex_replan` before proceeding. Repeated failures of the same tool produce one reminder to consider replanning, but do not automatically call Codex. DSH asks Codex for decisions beyond mechanical corrections already specified in the plan. Calling either tool at the right time depends on the model following the instructions; the plugin does not enforce ordering by blocking other tools. If no tool call was recorded, do not assume the corresponding Codex call completed.

The initial planning hook includes a bounded, heuristic selection of the current session's earlier discussion. For requests depending on earlier decisions, include the essential details in the invoked message as well. Attachments must be described in text.

### Connection check

Run `/dsh-codex-test` in DSH to check the bridge with a real Codex request. It reports authentication, the configured model and planning and replanning reasoning efforts, and sandbox status. On Windows with the elevated sandbox it also checks the Secondary Logon service. Unavailable results are reported as unknown; when no model is configured, Codex selects its default. This sends a short model request and may consume quota. It finds an existing CLI and uses the same safety checks as normal tasks; it does not install the CLI. The command is available only when DSH has mounted this plugin and its required injected services; it cannot diagnose a plugin that failed to load.

## Configuration

DSH exposes the bundle's schema in its plugin settings. Options are the Codex model, independent planning and replanning reasoning efforts, a replan limit (`maxReplans`, default 15), timeout in seconds (default 1500), session resumption, and paths to prompt overrides. The default reasoning effort is `high`; an empty model uses the existing Codex default. Use values supported by your installed Codex version. Replanning needs session resumption enabled.

The packaged [planning instructions](prompts/plan.md) and [replanning instructions](prompts/replan.md) can be customized without rebuilding by setting the respective prompt override paths to editable Markdown files outside the installed package. Overrides outside the package survive reinstalls.

## Isolation and lifecycle

The plugin requests Codex's read-only sandbox, with a noninteractive approval policy in the current workspace. On this Windows host, Codex reported that its sandbox needs an update; the plugin refuses to launch Codex until it is ready. A separate minimal model-only call succeeded, but did not verify the sandbox. Configuration can change between the safety preflight and CLI startup, so the preflight does not guarantee isolation. The plugin uses the official CLI's machine-readable events and resumes the exact thread created for the active task; it never uses a global "last session". Calls to a task are serialized, repeated blockers and the replan limit are guarded, and `codex_cancel` or the Codex timeout terminates plugin-owned processes. The plugin does not delete Codex history.

The plugin collects bounded working-tree metadata and paths, rather than file contents or diffs, without resetting or stashing changes. Codex can inspect the workspace directly under its configured read-only sandbox. The plugin keeps task state in memory: after a DSH restart or plugin reload an interrupted workflow cannot currently be resumed automatically.

## Troubleshooting

- **Codex installation or authentication failed:** check the installation error and npm or pnpm availability, then use the login command above.
- **CLI installation keeps waiting:** an interrupted process can leave `%LOCALAPPDATA%\dsh-codex\codex-cli\.dsh-codex-install.lock`. Remove the lock only after confirming that no installation is running, then retry.
- **Secondary Logon is disabled:** in an administrator PowerShell, run `Set-Service -Name seclogon -StartupType Manual` and `Start-Service -Name seclogon`, then retry. This changes a Windows-wide service setting; contact your administrator on managed computers. Other sandbox errors may still occur after the service is enabled.
- **Configuration cannot be isolated:** the plugin reports the safety check failure. Check Codex CLI compatibility and effective MCP/provider configuration before retrying.
- **Model or reasoning effort rejected:** select a value supported by the installed Codex CLI and model.
- **Timeout, cancellation, or replan limit:** the existing working tree remains in place. Resolve the reported issue before starting a new explicit task.
- **Plugin unavailable:** verify the chosen DSH profile, package installation, service availability, and whether DSH needs a restart.

## Compatibility limitations

DSH's built-in explicit skill gesture in 0.2.2-rc.5 is `/name`; this bundle supports `/dsh-codex` and `$dsh-codex`. The timing of planning and replanning depends on the configured DSH model following the instructions. Plugin registration was checked in an isolated DSH 0.3.0-rc.2 profile, but the complete workflow with a real model has not been verified. Codex CLI support varies by version; unsupported safety options are errors rather than an unsafe fallback. Optional final Codex review is not implemented.


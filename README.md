# pi-subagent-dispatch

A [pi](https://pi.dev) extension that lets the orchestrator delegate tasks to specialized subagents.

Each subagent is a markdown file defining a focused role (a researcher that reads docs, a test author that writes failing tests, a quality auditor that runs linters, and so on). The orchestrator delegates through a single `dispatch_subagent` tool; each dispatch runs as its own sub-conversation against a configurable target model (local Gemma via LM Studio, or any frontier provider pi-ai supports). Every dispatch is recorded as JSONL telemetry for cost analysis and behavior comparison.

## Why this exists

Pi is intentionally minimal: four core tools (read, write, edit, bash) and no built-in subagent support. This extension adds subagent dispatch as a tool while leaving pi's surface unchanged. It is useful when:

- You want to offload read-heavy work (code search, spec review, quality audits) to a cheaper local model.
- You want stronger reasoning routed to a specific role (a frontier model for failure analysis, for example).
- You want to enforce role-specific discipline (TDD, file scopes, output formats) at the system-prompt level.
- You want per-task telemetry for cost analysis or behavior comparison across agents.

## How it works

```
                   ┌────────────────────────┐
                   │      pi orchestrator    │
                   │  (your agent under     │
                   │   test, any provider)  │
                   └───────────┬────────────┘
                               │ dispatch_subagent(name, task)
                               ▼
                   ┌────────────────────────┐
                   │   this extension       │
                   │   - loads subagents    │
                   │   - runs sub-loops     │
                   │   - records telemetry  │
                   └─────┬─────────────┬────┘
                         │             │
            ┌────────────▼──┐    ┌─────▼──────────┐
            │ LM Studio     │    │ Frontier       │
            │ (Gemma local) │    │ (Anthropic,    │
            │               │    │  OpenAI, etc.) │
            └───────────────┘    └────────────────┘
```

The orchestrator does not see which model executed a subagent. That mapping is set by configuration (the subagent's `recommended_model` field), not by the orchestrator's choice. This matters for benchmarking: it keeps the configuration variable fixed across orchestrators.

## Setup

### 1. Install pi

```bash
curl -fsSL https://pi.dev/install.sh | sh
# or
npm install -g @mariozechner/pi-coding-agent
```

### 2. Install LM Studio (optional, for local Gemma subagents)

Download LM Studio, load a Gemma model, and start the local server. Default endpoint is `http://localhost:1234/v1`. If you do not need a local worker, set every subagent's `recommended_model` to `frontier` and skip this step.

### 3. Install this extension

```bash
git clone https://github.com/zachery-metiva/pi-extension-subagents.git
cd pi-extension-subagents
npm install
```

### 4. Link into pi's extension directory

Pi auto-discovers extensions in `~/.pi/agent/extensions/` (global) and `.pi/extensions/` (project-local).

```bash
# project-local (recommended for a single experiment)
mkdir -p .pi/extensions
ln -s "$(pwd)" .pi/extensions/pi-subagent-dispatch

# or global
mkdir -p ~/.pi/agent/extensions
ln -s "$(pwd)" ~/.pi/agent/extensions/pi-subagent-dispatch
```

### 5. Create a `subagents/` directory in your project root

See [Subagent definitions](#subagent-definitions) below.

### 6. Run pi

```bash
PI_SUBAGENT_RUN_ID=my-experiment-001 pi
```

The orchestrator now has `dispatch_subagent` available. Telemetry accumulates at `./telemetry/<RUN_ID>.jsonl` (configurable).

## Subagent definitions

Each subagent is a markdown file with YAML frontmatter. Example `subagents/researcher.md`:

```markdown
---
name: researcher
role: Read source material and return structured summaries.
trigger: Use when the orchestrator needs to understand a file or spec section without loading it into the main context.
tools: [read, grep, ls]
recommended_model: gemma-local
modifies_files: false
file_scope: []
---

# Researcher

You are the researcher. Read source material and return a brief that
answers the orchestrator's specific question. You never edit files.

## Output format

Return three sections: Answer, Citations, Gaps.

## Rules

- Read only. Cite specific files and line ranges.
- Keep answers under 400 words.
- Use grep to locate before reading whole files.
```

### Frontmatter fields

| Field | Type | Description |
|---|---|---|
| `name` | string | Identifier the orchestrator uses to dispatch. Must be unique in the directory. |
| `role` | string | One-line description of what the subagent does. Shown in the dispatch tool description. |
| `trigger` | string | When the orchestrator should use this subagent. Shown in the dispatch tool description. |
| `tools` | list[string] | Subset of `read`, `grep`, `ls`, `write`, `bash`. Only listed tools are available inside the subagent's loop. |
| `recommended_model` | `gemma-local` or `frontier` | Which configured target model executes this subagent. |
| `modifies_files` | bool | Whether the subagent may write files. |
| `file_scope` | list[string] | Glob patterns the subagent is allowed to write to. Enforced when `write` is in `tools`. |

The body below the frontmatter is the subagent's system prompt.

## Configuration

All configuration is via environment variables.

### Directory and run identification

| Variable | Default | Purpose |
|---|---|---|
| `PI_SUBAGENT_DIR` | `./subagents` | Where the subagent `.md` files live. |
| `PI_SUBAGENT_TELEMETRY_DIR` | `./telemetry` | Where JSONL telemetry is written. |
| `PI_SUBAGENT_RUN_ID` | ISO timestamp | Distinguishes runs in telemetry filenames. |
| `PI_SUBAGENT_MAX_ITERATIONS` | `25` | Cap on tool-call iterations per dispatch. |

### Local Gemma (LM Studio)

| Variable | Default | Purpose |
|---|---|---|
| `LM_STUDIO_URL` | `http://localhost:1234/v1` | LM Studio's OpenAI-compatible endpoint. |
| `LM_STUDIO_API_KEY` | `lm-studio` | Placeholder; LM Studio does not validate it. |
| `GEMMA_MODEL` | `google/gemma-2-27b-it` | Model ID as exposed by LM Studio. |
| `GEMMA_CONTEXT_WINDOW` | `8192` | Context window for the loaded model. |

### Frontier provider

| Variable | Default | Purpose |
|---|---|---|
| `FRONTIER_PROVIDER` | `anthropic` | Provider for `recommended_model: frontier` subagents. |
| `FRONTIER_MODEL` | `claude-opus-4-7` | Model ID for frontier subagents. |

## Telemetry schema

One JSONL line per dispatch:

| Field | Description |
|---|---|
| `timestamp` | ISO 8601 UTC of dispatch start. |
| `run_id` | Value of `PI_SUBAGENT_RUN_ID` for this run. |
| `subagent` | Subagent name. |
| `task_preview` | First 200 chars of the task the orchestrator sent. |
| `target_provider` | Provider that actually executed (`lm-studio` or the frontier provider). |
| `target_model` | Model ID that actually executed. |
| `wall_clock_ms` | Total dispatch wall-clock time. |
| `tokens_in` / `tokens_out` | Summed across all iterations of the sub-loop. |
| `tool_iterations` | Number of complete-and-tool-execute cycles. |
| `files_read` | Distinct file paths the subagent read. |
| `files_written` | Distinct file paths the subagent wrote. |
| `bash_commands` | Every bash command the subagent ran, in order. |
| `success` | Whether the subagent produced a final text response. |
| `error` | Error message if `success` is false. |

## Development

```bash
npm install
npm run typecheck
```

There is no build step. Pi loads the `.ts` file directly via jiti.

## Known limitations

- **Minimal tool implementations.** The subagent's `read`, `grep`, `ls`, `write`, `bash` are minimal Node implementations rather than pi's built-in tools. Pi's own tools are richer (smarter truncation, hash-anchored edits). If you want subagents to share pi's tool implementations, replace `makeTools()` to look them up from pi's tool registry.
- **File-scope glob matcher.** The included matcher handles `*`, `**`, and `?` only. Replace with `picomatch` or `minimatch` if you need richer patterns.
- **API surface assumptions.** Uses the documented `@mariozechner/pi-ai` public API as of the version pinned in `package.json`. If you upgrade pi-ai and the API has shifted, the breakage will be in `runSubagent` (the `complete` call, the response shape) and in the provider registration.
- **Ripgrep required.** The `grep` tool shells out to `rg`. Install with your package manager if it is not on PATH.
- **No subagent file watching.** Subagent definitions are loaded once at startup. Edits during a session require restarting pi.

## Provenance

This extension was originally built for an AI coding agent benchmark that needed to compare orchestrators with and without subagent delegation. The benchmark-specific harness lives separately; this repo is the extension on its own. The design (single dispatch tool, configuration-driven target model, JSONL telemetry, role-specific subagent definitions) is general-purpose.

## License

MIT. See [LICENSE](./LICENSE).

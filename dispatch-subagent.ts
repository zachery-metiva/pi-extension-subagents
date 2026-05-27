/**
 * dispatch-subagent.ts
 *
 * Pi extension that exposes a `dispatch_subagent` tool to the orchestrator.
 *
 * Behavior:
 *   - On startup: registers LM Studio as an OpenAI-compatible provider and loads
 *     subagent definitions from disk (markdown files with YAML frontmatter).
 *   - On dispatch: runs a sub-conversation with the chosen subagent's system
 *     prompt against either local Gemma (via LM Studio) or a configured frontier
 *     model, providing a minimal tool surface (read, grep, ls, write, bash) that
 *     respects the subagent's `tools` list and `file_scope`.
 *   - Per dispatch: records one JSONL line with model, tokens, wall-clock, files
 *     touched, and bash commands executed.
 *
 * Place this file in `~/.pi/agent/extensions/pi-subagent-dispatch/` (global) or
 * `.pi/extensions/pi-subagent-dispatch/` (project-local). Pi auto-discovers it.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  Type,
  getModel,
  complete,
  type Context,
  type Tool,
  type AssistantMessage,
} from "@mariozechner/pi-ai";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

// ============================================================================
// Configuration (read once at startup)
// ============================================================================

const SUBAGENTS_DIR =
  process.env.PI_SUBAGENT_DIR ?? path.join(process.cwd(), "subagents");
const TELEMETRY_DIR =
  process.env.PI_SUBAGENT_TELEMETRY_DIR ?? path.join(process.cwd(), "telemetry");
const RUN_ID =
  process.env.PI_SUBAGENT_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, "-");

const LM_STUDIO_URL = process.env.LM_STUDIO_URL ?? "http://localhost:1234/v1";
const LM_STUDIO_API_KEY = process.env.LM_STUDIO_API_KEY ?? "lm-studio";
const GEMMA_MODEL_ID = process.env.GEMMA_MODEL ?? "google/gemma-2-27b-it";
const GEMMA_CONTEXT_WINDOW = Number(process.env.GEMMA_CONTEXT_WINDOW ?? "8192");

const FRONTIER_PROVIDER = process.env.FRONTIER_PROVIDER ?? "anthropic";
const FRONTIER_MODEL_ID = process.env.FRONTIER_MODEL ?? "claude-opus-4-7";

const MAX_TOOL_ITERATIONS = Number(
  process.env.PI_SUBAGENT_MAX_ITERATIONS ?? "25",
);

const LOG_PREFIX = "[pi-subagent-dispatch]";

// ============================================================================
// Types
// ============================================================================

interface Subagent {
  name: string;
  role: string;
  trigger: string;
  tools: string[];
  recommendedModel: "gemma-local" | "frontier";
  modifiesFiles: boolean;
  fileScope: string[];
  systemPrompt: string;
}

interface ToolContext {
  filesRead: Set<string>;
  filesWritten: Set<string>;
  bashCommands: string[];
  subagent: Subagent;
}

interface SubagentTool {
  definition: Tool;
  execute: (args: Record<string, unknown>) => Promise<string>;
}

interface TelemetryEntry {
  timestamp: string;
  run_id: string;
  subagent: string;
  task_preview: string;
  target_provider: string;
  target_model: string;
  wall_clock_ms: number;
  tokens_in: number;
  tokens_out: number;
  tool_iterations: number;
  files_read: string[];
  files_written: string[];
  bash_commands: string[];
  success: boolean;
  error?: string;
}

// ============================================================================
// Subagent loading
// ============================================================================

const FRONTMATTER_RE = /^---\n([\s\S]+?)\n---\n([\s\S]+)$/;

async function loadSubagent(filePath: string): Promise<Subagent> {
  const content = await fs.readFile(filePath, "utf-8");
  const m = content.match(FRONTMATTER_RE);
  if (!m) throw new Error(`Invalid frontmatter in ${filePath}`);
  const meta = parseYaml(m[1]) as Record<string, unknown>;
  if (typeof meta.name !== "string") {
    throw new Error(`Missing or invalid 'name' in ${filePath}`);
  }
  return {
    name: meta.name,
    role: String(meta.role ?? ""),
    trigger: String(meta.trigger ?? ""),
    tools: Array.isArray(meta.tools) ? meta.tools.map(String) : [],
    recommendedModel:
      meta.recommended_model === "frontier" ? "frontier" : "gemma-local",
    modifiesFiles: meta.modifies_files === true,
    fileScope: Array.isArray(meta.file_scope) ? meta.file_scope.map(String) : [],
    systemPrompt: m[2].trim(),
  };
}

async function loadAllSubagents(): Promise<Map<string, Subagent>> {
  const out = new Map<string, Subagent>();
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(SUBAGENTS_DIR, { withFileTypes: true });
  } catch (err) {
    throw new Error(
      `Could not read subagents directory ${SUBAGENTS_DIR}. Set PI_SUBAGENT_DIR or run pi from a directory that has a 'subagents/' folder. ${(err as Error).message}`,
    );
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    if (entry.name.toLowerCase() === "readme.md") continue;
    const sub = await loadSubagent(path.join(SUBAGENTS_DIR, entry.name));
    out.set(sub.name, sub);
  }
  return out;
}

// ============================================================================
// File-scope enforcement (minimal glob matcher)
// ============================================================================

function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^$()|[\]\\]/g, "\\$&");
  const pattern = escaped
    .replace(/\*\*/g, "::DOUBLESTAR::")
    .replace(/\*/g, "[^/]*")
    .replace(/::DOUBLESTAR::/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${pattern}$`);
}

function pathInScope(filePath: string, scope: string[]): boolean {
  if (scope.length === 0) return true;
  const normalized = path
    .relative(process.cwd(), path.resolve(filePath))
    .replace(/\\/g, "/");
  return scope.some((glob) => globToRegex(glob).test(normalized));
}

// ============================================================================
// Runtime tool surface offered to the subagent
// ============================================================================

function makeTools(ctx: ToolContext): SubagentTool[] {
  const allowed = new Set(ctx.subagent.tools);
  const tools: SubagentTool[] = [];

  if (allowed.has("read")) {
    tools.push({
      definition: {
        name: "read",
        description:
          "Read a text file from disk. Returns up to 50k chars; longer files are truncated.",
        parameters: Type.Object({
          path: Type.String({ description: "Absolute or repo-relative path." }),
        }),
      },
      execute: async (args) => {
        const p = String(args.path);
        ctx.filesRead.add(p);
        const content = await fs.readFile(p, "utf-8");
        return content.length > 50_000
          ? content.slice(0, 50_000) + "\n... [truncated]"
          : content;
      },
    });
  }

  if (allowed.has("grep")) {
    tools.push({
      definition: {
        name: "grep",
        description: "Search the codebase using ripgrep (must be installed).",
        parameters: Type.Object({
          pattern: Type.String(),
          path: Type.Optional(
            Type.String({ description: "Directory to search; defaults to cwd." }),
          ),
        }),
      },
      execute: async (args) => {
        const pattern = String(args.pattern);
        const searchPath = args.path ? String(args.path) : ".";
        try {
          const out = execSync(
            `rg --line-number --max-count 200 -- ${JSON.stringify(pattern)} ${JSON.stringify(searchPath)}`,
            { encoding: "utf-8", maxBuffer: 5_000_000 },
          );
          return out || "(no matches)";
        } catch (err) {
          const e = err as { status?: number; message: string };
          if (e.status === 1) return "(no matches)";
          return `Error: ${e.message}`;
        }
      },
    });
  }

  if (allowed.has("ls")) {
    tools.push({
      definition: {
        name: "ls",
        description: "List the contents of a directory.",
        parameters: Type.Object({ path: Type.String() }),
      },
      execute: async (args) => {
        const p = String(args.path);
        const entries = await fs.readdir(p, { withFileTypes: true });
        return entries
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .join("\n");
      },
    });
  }

  if (allowed.has("write")) {
    tools.push({
      definition: {
        name: "write",
        description:
          "Create or overwrite a file. Path must fall within the subagent's file_scope; writes outside scope are refused.",
        parameters: Type.Object({
          path: Type.String(),
          content: Type.String(),
        }),
      },
      execute: async (args) => {
        const p = String(args.path);
        const content = String(args.content);
        if (!pathInScope(p, ctx.subagent.fileScope)) {
          return `Error: path ${p} is outside the subagent's file_scope (${ctx.subagent.fileScope.join(", ") || "(none configured)"}). Refusing to write.`;
        }
        await fs.mkdir(path.dirname(p), { recursive: true });
        await fs.writeFile(p, content, "utf-8");
        ctx.filesWritten.add(p);
        return `Wrote ${p} (${content.length} bytes).`;
      },
    });
  }

  if (allowed.has("bash")) {
    tools.push({
      definition: {
        name: "bash",
        description: "Run a shell command and return combined stdout/stderr.",
        parameters: Type.Object({
          command: Type.String(),
          timeout_ms: Type.Optional(Type.Number({ default: 30_000 })),
        }),
      },
      execute: async (args) => {
        const command = String(args.command);
        const timeout = Number(args.timeout_ms ?? 30_000);
        ctx.bashCommands.push(command);
        try {
          const out = execSync(command, {
            encoding: "utf-8",
            timeout,
            maxBuffer: 10_000_000,
          });
          return out.length > 20_000
            ? out.slice(0, 20_000) + "\n... [truncated]"
            : out;
        } catch (err) {
          const e = err as { status?: number; stdout?: Buffer; stderr?: Buffer };
          const stdout = e.stdout?.toString() ?? "";
          const stderr = e.stderr?.toString() ?? "";
          return `Exit code: ${e.status ?? "unknown"}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
        }
      },
    });
  }

  return tools;
}

// ============================================================================
// Telemetry (JSONL append-only)
// ============================================================================

async function writeTelemetry(entry: TelemetryEntry): Promise<void> {
  await fs.mkdir(TELEMETRY_DIR, { recursive: true });
  const file = path.join(TELEMETRY_DIR, `${RUN_ID}.jsonl`);
  await fs.appendFile(file, JSON.stringify(entry) + "\n", "utf-8");
}

// ============================================================================
// Sub-conversation loop
// ============================================================================

interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

async function runSubagent(subagent: Subagent, task: string): Promise<string> {
  const startedAt = Date.now();
  const ctx: ToolContext = {
    filesRead: new Set(),
    filesWritten: new Set(),
    bashCommands: [],
    subagent,
  };
  const subagentTools = makeTools(ctx);
  const toolDefs = subagentTools.map((t) => t.definition);
  const executors = new Map(
    subagentTools.map((t) => [t.definition.name, t.execute] as const),
  );

  const isGemma = subagent.recommendedModel === "gemma-local";
  const provider = isGemma ? "lm-studio" : FRONTIER_PROVIDER;
  const modelId = isGemma ? GEMMA_MODEL_ID : FRONTIER_MODEL_ID;
  // pi-ai's getModel uses strict KnownProvider typing. Cast through never
  // because providers can be registered dynamically (LM Studio above, and
  // FRONTIER_PROVIDER from env) and may not be in the static type.
  const model = getModel(provider as never, modelId as never);

  const context: Context = {
    systemPrompt: subagent.systemPrompt,
    messages: [{ role: "user", content: task, timestamp: Date.now() } as never],
  };

  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let iterations = 0;
  let finalText = "";
  let success = false;
  let lastError: string | undefined;

  try {
    while (iterations < MAX_TOOL_ITERATIONS) {
      iterations++;
      const response: AssistantMessage = await complete(model, context, {
        tools: toolDefs,
      } as never);

      const usage = (response as { usage?: { inputTokens?: number; outputTokens?: number } }).usage;
      totalTokensIn += usage?.inputTokens ?? 0;
      totalTokensOut += usage?.outputTokens ?? 0;

      // Append assistant message to context for the next iteration.
      context.messages.push(response as never);

      const blocks = (response.content ?? []) as ContentBlock[];
      const toolCalls = blocks.filter((b) => b.type === "toolCall");

      if (toolCalls.length === 0) {
        finalText = blocks
          .filter((b) => b.type === "text")
          .map((b) => b.text ?? "")
          .join("\n")
          .trim();
        success = true;
        break;
      }

      for (const call of toolCalls) {
        const exec = call.name ? executors.get(call.name) : undefined;
        let result: string;
        if (!exec) {
          result = `Error: unknown tool "${call.name ?? "(missing name)"}"`;
        } else {
          try {
            result = await exec(call.arguments ?? {});
          } catch (err) {
            result = `Tool error: ${(err as Error).message}`;
          }
        }
        context.messages.push({
          role: "tool",
          toolCallId: call.id ?? "",
          content: result,
          timestamp: Date.now(),
        } as never);
      }
    }

    if (!success && iterations >= MAX_TOOL_ITERATIONS) {
      lastError = `Subagent exceeded ${MAX_TOOL_ITERATIONS} tool iterations without producing a final response.`;
    }
  } catch (err) {
    lastError = (err as Error).message ?? String(err);
  }

  const wallClockMs = Date.now() - startedAt;

  await writeTelemetry({
    timestamp: new Date().toISOString(),
    run_id: RUN_ID,
    subagent: subagent.name,
    task_preview: task.slice(0, 200),
    target_provider: provider,
    target_model: modelId,
    wall_clock_ms: wallClockMs,
    tokens_in: totalTokensIn,
    tokens_out: totalTokensOut,
    tool_iterations: iterations,
    files_read: [...ctx.filesRead],
    files_written: [...ctx.filesWritten],
    bash_commands: ctx.bashCommands,
    success,
    error: lastError,
  });

  return success
    ? finalText
    : `Subagent ${subagent.name} did not produce a final response. ${lastError ?? ""}`;
}

// ============================================================================
// Extension entry point
// ============================================================================

export default async function (pi: ExtensionAPI): Promise<void> {
  // Register LM Studio as an OpenAI-compatible provider for Gemma subagents.
  pi.registerProvider("lm-studio", {
    baseUrl: LM_STUDIO_URL,
    apiKey: LM_STUDIO_API_KEY,
    api: "openai-completions",
    models: [
      {
        id: GEMMA_MODEL_ID,
        name: "Gemma (local via LM Studio)",
        contextWindow: GEMMA_CONTEXT_WINDOW,
        maxOutputTokens: 4096,
      },
    ],
  } as never);

  const subagents = await loadAllSubagents();

  if (subagents.size === 0) {
    console.warn(`${LOG_PREFIX} No subagents found in ${SUBAGENTS_DIR}.`);
    return;
  }

  const subagentList = [...subagents.values()]
    .map((s) => `- **${s.name}**: ${s.role}\n  Trigger: ${s.trigger}`)
    .join("\n");

  pi.registerTool({
    name: "dispatch_subagent",
    label: "Dispatch Subagent",
    description: `Delegate a focused task to a specialized subagent. Each subagent has narrow tools and a strict output format. The subagent returns its response; you retain control of the conversation and decide what to do next.

Available subagents:

${subagentList}

Pick the subagent whose trigger matches your need. Describe the task as completely and concretely as possible. Subagents do not see your conversation history.`,
    schema: Type.Object({
      name: Type.Union(
        [...subagents.keys()].map((n) => Type.Literal(n)),
        { description: "The subagent name to dispatch to." },
      ),
      task: Type.String({
        description:
          "Concrete task description. Include all context the subagent needs; it cannot see your conversation.",
      }),
    }),
    execute: async (args: unknown) => {
      const { name, task } = args as { name: string; task: string };
      const subagent = subagents.get(name);
      if (!subagent) {
        return {
          error: `Unknown subagent "${name}". Available: ${[...subagents.keys()].join(", ")}`,
        };
      }
      try {
        return await runSubagent(subagent, task);
      } catch (err) {
        return { error: `Dispatch failed: ${(err as Error).message}` };
      }
    },
  } as never);

  console.log(
    `${LOG_PREFIX} Registered ${subagents.size} subagents: ${[...subagents.keys()].join(", ")}`,
  );
  console.log(
    `${LOG_PREFIX} Telemetry: ${path.join(TELEMETRY_DIR, `${RUN_ID}.jsonl`)}`,
  );
}

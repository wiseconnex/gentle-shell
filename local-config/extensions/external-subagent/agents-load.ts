/**
 * Dependency-free agent loader for the runtime selector: parses agent .md
 * frontmatter without pi-coding-agent imports so /gentle:agent-runtime works
 * regardless of module resolution context. Mirrors index.ts loadAgents.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentDef } from "./types.ts";
import { agentRoutingOverride } from "./selector.ts";

const skipped: string[] = [];

export function getLoadSkips(): string[] {
  return [...skipped];
}

function scalar(raw: string | undefined): string | undefined {
  const v = (raw ?? "").trim();
  if (!v) return undefined;
  if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) {
    return v.slice(1, -1);
  }
  return v;
}

export function loadAgentsDir(dir: string): AgentDef[] {
  if (!fs.existsSync(dir)) return [];
  const out: AgentDef[] = [];
  skipped.length = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".md")) continue;
    const filePath = path.join(dir, name);
    const raw = fs.readFileSync(filePath, "utf8");
    const m = /^---\r?\n([\s\S]*?)\r?\n---/m.exec(raw);
    if (!m) { skipped.push(name); continue; }
    const fm: Record<string, string> = {};
    for (const line of m[1].split("\n")) {
      const kv = /^([\w-]+):\s*(.*)$/.exec(line);
      if (kv) fm[kv[1]] = kv[2];
    }
    const body = raw.slice(raw.indexOf("\n---", 4) + 4).trim();
    const routing = agentRoutingOverride(scalar(fm.name) ?? name.replace(/\.md$/, ""));
    out.push({
      name: scalar(fm.name) ?? name.replace(/\.md$/, ""),
      description: scalar(fm.description) ?? "",
      runtime: fm.runtime === "external" ? "external" : "pi",
      launcher: scalar(fm.launcher),
      model: scalar(fm.model) ?? routing?.model,
      effort: scalar(fm.effort) ?? routing?.effort,
      sandbox: fm.sandbox === "workspace" ? "workspace" : fm.sandbox === "workspace-direct" ? "workspace-direct" : "read-only",
      fallbacks: scalar(fm.fallbacks)
        ? (scalar(fm.fallbacks) as string).split(",").map((s) => s.trim()).filter(Boolean)
        : undefined,
      timeoutSeconds: fm.timeout ? Number(fm.timeout) : undefined,
      dispatchMode: fm.dispatch === "oneshot" ? "oneshot" : "mission",
      systemPrompt: body,
      filePath,
    });
  }
  return out;
}

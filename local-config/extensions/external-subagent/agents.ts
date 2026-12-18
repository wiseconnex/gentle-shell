/**
 * Agent discovery for external-subagent: reads .md definitions from the user
 * agents dir (~/.pi/agent/agents by default). Independent from Pi's native
 * discovery so frontmatter extension fields (runtime/launcher/...) never
 * interfere with the built-in subagent path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function getExternalAgentDir(cwd?: string): string {
  // 1) Explicit override for testing and per-project agents.
  const override = process.env.PI_EXTERNAL_AGENTS_DIR;
  if (override && fs.existsSync(override)) return override;

  // 2) Project-local agents dir when it exists under the working directory.
  if (cwd) {
    let current = path.resolve(cwd);
    while (true) {
      const candidate = path.join(current, ".pi", "agents");
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  // 3) User agents dir.
  const piAgentDir = process.env.PI_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  return path.join(piAgentDir, "agents");
}

export function listAgentFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => path.join(dir, f));
}

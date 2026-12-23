/**
 * Native OpenAI Codex CLI runner (`codex exec --json` + `codex exec resume --json`).
 * Maps each BotBrain Chat room/thread 1:1 to a persistent Codex thread ID in `sessions.json`.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseCodexJsonl } from "./core.mjs";

export class CodexClient {
  constructor({
    codexBin = "codex",
    workspaceDir = process.cwd(),
    codexHome = "",
    model = "",
    sandbox = "read-only",
    reasoningEffort = "low",
    sessionsFile = "",
    timeoutMs = 180_000,
  }) {
    this.codexBin = codexBin;
    this.workspaceDir = path.resolve(workspaceDir);
    this.codexHome = codexHome ? path.resolve(codexHome) : "";
    this.model = model;
    this.sandbox = sandbox;
    this.reasoningEffort = reasoningEffort;
    this.sessionsFile = sessionsFile;
    this.timeoutMs = timeoutMs;
    this.sessions = this.#loadSessions();
  }

  #loadSessions() {
    if (!this.sessionsFile || !fs.existsSync(this.sessionsFile)) return new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(this.sessionsFile, "utf8"));
      return new Map(Object.entries(raw || {}));
    } catch {
      return new Map();
    }
  }

  #saveSessions() {
    if (!this.sessionsFile) return;
    fs.mkdirSync(path.dirname(this.sessionsFile), { recursive: true });
    fs.writeFileSync(
      this.sessionsFile,
      JSON.stringify(Object.fromEntries(this.sessions), null, 2) + "\n",
      "utf8",
    );
  }

  async verifyBinary() {
    const out = await this.#exec(["--version"], "", 15_000);
    return out.stdout.trim();
  }

  #exec(args, stdinText, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const env = { ...process.env };
      if (this.codexHome) env.CODEX_HOME = this.codexHome;

      const child = spawn(this.codexBin, args, {
        cwd: this.workspaceDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`codex timed out after ${timeoutMs}ms`));
          return;
        }
        resolve({ code: code ?? 0, stdout, stderr });
      });

      if (stdinText) {
        child.stdin.write(stdinText);
      }
      child.stdin.end();
    });
  }

  #buildArgs(existingThreadId) {
    const args = ["exec"];
    if (existingThreadId) {
      args.push("resume");
    }
    args.push("--json", "--skip-git-repo-check");
    if (!existingThreadId) {
      args.push("--sandbox", this.sandbox, "--no-subagents", "-C", this.workspaceDir);
    }
    if (this.model) {
      args.push("-m", this.model);
    }
    if (this.reasoningEffort) {
      args.push("-c", `model_reasoning_effort="${this.reasoningEffort}"`);
    }
    if (existingThreadId) {
      args.push(existingThreadId);
    }
    args.push("-");
    return args;
  }

  async promptRoom(roomKey, promptText) {
    const existing = this.sessions.get(roomKey);
    const runOnce = async (threadId) => {
      const res = await this.#exec(this.#buildArgs(threadId), promptText);
      const parsed = parseCodexJsonl(res.stdout);
      if (res.code !== 0 && !parsed.reply) {
        const detail = parsed.error || res.stderr.trim() || res.stdout.trim();
        throw new Error(`codex exited ${res.code}: ${detail.slice(0, 300)}`);
      }
      if (parsed.error && !parsed.reply) {
        throw new Error(`codex error: ${parsed.error}`);
      }
      return parsed;
    };

    try {
      const parsed = await runOnce(existing || "");
      const tid = parsed.threadId || existing || "";
      if (tid && tid !== existing) {
        this.sessions.set(roomKey, tid);
        this.#saveSessions();
      }
      return { threadId: tid, reply: parsed.reply };
    } catch (err) {
      if (!existing) throw err;
      // Stale/pruned thread ID -> recover seamlessly with a fresh Codex thread
      this.sessions.delete(roomKey);
      this.#saveSessions();
      const parsed = await runOnce("");
      if (parsed.threadId) {
        this.sessions.set(roomKey, parsed.threadId);
        this.#saveSessions();
      }
      return { threadId: parsed.threadId, reply: parsed.reply };
    }
  }
}

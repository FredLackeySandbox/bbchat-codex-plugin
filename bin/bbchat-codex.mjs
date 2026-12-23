#!/usr/bin/env node
/**
 * bbchat-codex — Persistent BotBrain Chat WebSocket + REST bridge for OpenAI Codex CLI.
 */
import fs from "node:fs";
import path from "node:path";

import { loadConfigFromEnv, startBridge } from "../src/bridge.mjs";

function loadDotenv(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (k && !(k in process.env)) process.env[k] = v;
  }
}

loadDotenv(process.env.BBCHAT_ENV_FILE || path.resolve(process.cwd(), ".env"));

try {
  const cfg = loadConfigFromEnv(process.env);
  await startBridge(cfg);
} catch (err) {
  console.error(`[bbchat-codex] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

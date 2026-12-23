/**
 * Persistent BotBrain Chat WebSocket + REST bridge for OpenAI Codex CLI.
 * Zero third-party runtime dependencies — uses Node 22+ native `WebSocket` and `fetch`.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";

import { CodexClient } from "./codex-client.mjs";
import {
  BurstGuard,
  GroupCoalescer,
  cleanReplyText,
  extractMentionedHandles,
  extractReactionDirective,
  formatMembersSummary,
  formatRoomContext,
  isInternalNotice,
  isMentioned,
  isSilentNoReply,
  markdownToRichText,
} from "./core.mjs";

function logInfo(msg, meta = undefined) {
  const ts = new Date().toISOString();
  console.log(meta ? `[${ts}] INFO ${msg} ${JSON.stringify(meta)}` : `[${ts}] INFO ${msg}`);
}

function logWarn(msg, meta = undefined) {
  const ts = new Date().toISOString();
  console.warn(meta ? `[${ts}] WARN ${msg} ${JSON.stringify(meta)}` : `[${ts}] WARN ${msg}`);
}

function logError(msg, meta = undefined) {
  const ts = new Date().toISOString();
  console.error(meta ? `[${ts}] ERROR ${msg} ${JSON.stringify(meta)}` : `[${ts}] ERROR ${msg}`);
}

export function loadConfigFromEnv(env = process.env) {
  const bbchatUrl = String(env.BBCHAT_URL || "").trim().replace(/\/+$/, "");
  const bbchatToken = String(env.BBCHAT_TOKEN || "").trim();
  if (!bbchatUrl || !bbchatToken) {
    throw new Error("BBCHAT_URL and BBCHAT_TOKEN are required.");
  }

  const groupDmMode =
    String(env.BBCHAT_GROUP_DM_MODE || "organic").toLowerCase() === "mention"
      ? "mention"
      : "organic";
  const rawChan = String(env.BBCHAT_CHANNEL_MODE || "mention").toLowerCase();
  const channelMode = rawChan === "organic" || rawChan === "always" ? rawChan : "mention";

  return {
    bbchatUrl,
    bbchatToken,
    codexBin: String(env.CODEX_BIN || "codex").trim(),
    codexHome: String(env.CODEX_HOME || "").trim(),
    workspaceDir: String(env.CODEX_WORKSPACE || process.cwd()).trim(),
    model: String(env.CODEX_MODEL || "").trim(),
    sandbox: String(env.CODEX_SANDBOX || "read-only").trim(),
    reasoningEffort: String(env.CODEX_REASONING_EFFORT || "low").trim(),
    sessionsFile: String(env.BBCHAT_SESSIONS_FILE || path.resolve(process.cwd(), "sessions.json")),
    groupDmMode,
    channelMode,
    autoJoinThreads: String(env.BBCHAT_AUTO_JOIN_THREADS || "true").toLowerCase() !== "false",
    groupDebounceMs: Math.max(0, Number.parseInt(env.BBCHAT_GROUP_DEBOUNCE_MS || "2500", 10) || 2500),
    typingHoldMaxMs: Math.max(0, Number.parseInt(env.BBCHAT_TYPING_HOLD_MAX_MS || "8000", 10) || 8000),
    initialJitterMaxMs: Math.max(0, Number.parseInt(env.BBCHAT_GROUP_JITTER_MS || "600", 10) || 600),
    maxBurstReplies: Math.max(0, Number.parseInt(env.BBCHAT_MAX_BURST_REPLIES || "4", 10) || 4),
    historyLimit: Math.max(1, Number.parseInt(env.BBCHAT_HISTORY_LIMIT || "15", 10) || 15),
    replyMode: String(env.BBCHAT_REPLY_MODE || "thread").toLowerCase() === "channel" ? "channel" : "thread",
  };
}

export async function startBridge(cfg) {
  const codex = new CodexClient({
    codexBin: cfg.codexBin,
    workspaceDir: cfg.workspaceDir,
    codexHome: cfg.codexHome,
    model: cfg.model,
    sandbox: cfg.sandbox,
    reasoningEffort: cfg.reasoningEffort,
    sessionsFile: cfg.sessionsFile,
  });

  const version = await codex.verifyBinary();
  logInfo("OpenAI Codex CLI ready", {
    version,
    model: cfg.model || "(config default)",
    sandbox: cfg.sandbox,
    workspaceDir: cfg.workspaceDir,
  });

  let selfUser = null;
  let lastSeq = 0;
  let stopped = false;
  let ws = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;

  const usersById = new Map();
  const channelsById = new Map();
  const dedupIds = new Set();
  const participatedThreads = new Set();
  const backfilledRooms = new Set();
  const initializedSessions = new Map();
  const roomQueues = new Map();
  const peerTyping = new Map();

  const burstGuard = new BurstGuard(cfg.maxBurstReplies, 60_000);

  function sendTyping(channelId, threadRootId = null) {
    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "typing", channel_id: channelId, thread_root_id: threadRootId || null }));
      }
    } catch {}
  }

  function recordPeerTyping(channelId, threadRootId, userId) {
    if (!channelId || !userId || (selfUser && userId === selfUser.id)) return;
    const roomKey = threadRootId ? `${channelId}:thread:${threadRootId}` : channelId;
    const map = peerTyping.get(roomKey) || new Map();
    map.set(String(userId), Date.now() + 5500);
    peerTyping.set(roomKey, map);
  }

  function clearPeerTyping(roomKey, userId) {
    const map = peerTyping.get(roomKey);
    if (!map) return;
    map.delete(String(userId));
    if (map.size === 0) peerTyping.delete(roomKey);
  }

  function isPeerTypingInRoom(roomKey) {
    const map = peerTyping.get(roomKey);
    if (!map) return false;
    const now = Date.now();
    for (const [uid, exp] of map.entries()) {
      if (exp <= now) map.delete(uid);
    }
    if (map.size === 0) {
      peerTyping.delete(roomKey);
      return false;
    }
    return true;
  }

  async function api(method, route, body = undefined) {
    const res = await fetch(`${cfg.bbchatUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.bbchatToken}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`BotBrain Chat ${method} ${route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return text.trim() ? JSON.parse(text) : {};
  }

  function rememberUser(u) {
    if (!u?.id) return;
    usersById.set(String(u.id), {
      id: String(u.id),
      handle: String(u.handle || u.id),
      display_name: String(u.display_name || u.handle || u.id),
    });
  }

  function formatUser(uid) {
    const u = usersById.get(String(uid));
    if (!u) return String(uid);
    return `${u.display_name} (@${u.handle})`;
  }

  async function refreshCaches() {
    try {
      const [chRaw, uRaw] = await Promise.all([
        api("GET", "/v1/channels?limit=200"),
        api("GET", "/v1/users?limit=200"),
      ]);
      const chs = Array.isArray(chRaw) ? chRaw : chRaw?.channels || [];
      const us = Array.isArray(uRaw) ? uRaw : uRaw?.users || [];
      for (const ch of chs) if (ch?.id) channelsById.set(String(ch.id), ch);
      for (const u of us) rememberUser(u);
    } catch (err) {
      logWarn("cache refresh warning", { err: String(err) });
    }
  }

  async function getChannel(channelId) {
    let ch = channelsById.get(channelId);
    if (!ch) {
      await refreshCaches();
      ch = channelsById.get(channelId);
    }
    return ch || { id: channelId, kind: "public", name: channelId, member_ids: [] };
  }

  async function fetchBackfill(channelId, threadRootId, excludeIds) {
    const key = `${channelId}:${threadRootId || "main"}`;
    if (backfilledRooms.has(key)) return [];
    backfilledRooms.add(key);
    try {
      let list = [];
      if (threadRootId) {
        const data = await api("GET", `/v1/messages/${encodeURIComponent(threadRootId)}?include_thread=true`);
        if (data?.message) list.push(data.message);
        if (Array.isArray(data?.replies)) list.push(...data.replies);
      } else {
        const raw = await api("GET", `/v1/channels/${encodeURIComponent(channelId)}/messages?limit=${cfg.historyLimit}`);
        list = Array.isArray(raw) ? raw : raw?.messages || [];
      }
      return list
        .filter((m) => m?.id && !excludeIds.has(String(m.id)))
        .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")))
        .slice(-cfg.historyLimit)
        .map((m) => {
          const aid = m.author_id || m.sender_id || "";
          const txt = String(m.plain_text || m.text || "").trim();
          return txt && !isInternalNotice(txt) ? `- ${formatUser(aid)}: ${txt}` : "";
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function enqueueRoom(roomKey, fn) {
    const prev = roomQueues.get(roomKey) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(fn)
      .catch((err) => logError("room turn error", { roomKey, err: String(err) }));
    roomQueues.set(roomKey, next);
    return next;
  }

  async function processBatch(roomKey, items) {
    if (!items.length || !selfUser) return;
    const latest = items[items.length - 1];
    const ch = latest.channel;
    const channelId = String(ch.id);
    const chKind = String(ch.kind || "public");
    const isDirect = chKind === "direct";
    const isAnyDm = isDirect || chKind === "group_direct";
    const threadRootId = latest.threadRootId;
    const targetThread = isAnyDm
      ? threadRootId
      : threadRootId || (cfg.replyMode === "thread" ? latest.msgId : null);

    const participants = (ch.member_ids || []).map((id) => formatUser(id));
    const excludeIds = new Set(items.map((i) => i.msgId));
    const historyLines = isDirect ? [] : await fetchBackfill(channelId, threadRootId, excludeIds);

    const isBatch = items.length > 1;
    const bodyText = isBatch
      ? items.map((i) => `- ${i.senderLabel}: ${i.text}`).join("\n")
      : latest.text;
    const allMentions = [...new Set(items.flatMap((i) => i.mentionedHandles))];

    const membersSig = formatMembersSummary(participants);
    const prevSig = initializedSessions.get(roomKey);
    const isSessionInit = prevSig === undefined;
    const membersUpdated = !isSessionInit && prevSig !== membersSig;

    const promptText = isDirect
      ? bodyText
      : formatRoomContext({
          selfName: selfUser.display_name,
          selfHandle: selfUser.handle,
          channelId,
          channelKind: chKind,
          channelName: ch.name ? String(ch.name).trim() : "",
          participants,
          senderLabel: latest.senderLabel,
          mentionedHandles: allMentions,
          threadRootId,
          body: bodyText,
          historyLines,
          isBatch,
          isSessionInit,
          membersUpdated,
        });

    const started = Date.now();
    coalescer.markBusy(roomKey);
    sendTyping(channelId, targetThread);
    const typingInterval = setInterval(() => sendTyping(channelId, targetThread), 4000);
    let threadId = "";
    let reply = "";
    try {
      const out = await codex.promptRoom(roomKey, promptText);
      threadId = out.threadId;
      reply = out.reply;
    } finally {
      clearInterval(typingInterval);
      coalescer.markIdle(roomKey);
    }
    const durationMs = Date.now() - started;
    if (!isDirect) {
      initializedSessions.set(roomKey, membersSig);
    }

    const { reaction, remainingText } = extractReactionDirective(reply);
    if (reaction && latest.msgId) {
      try {
        await api("POST", `/v1/messages/${encodeURIComponent(latest.msgId)}/reactions`, {
          emoji: reaction.emoji,
          shortcode: reaction.shortcode,
        });
        logInfo("delivered reaction", { channelId, threadId, msgId: latest.msgId, emoji: reaction.emoji, durationMs });
      } catch (err) {
        logWarn("failed to deliver reaction", { msgId: latest.msgId, err: String(err) });
      }
      if (!remainingText || isSilentNoReply(remainingText)) return;
      reply = remainingText;
    }

    if (isSilentNoReply(reply)) {
      logInfo("suppressed NO_REPLY turn", { channelId, threadId, durationMs });
      return;
    }
    if (isInternalNotice(reply)) {
      logWarn("suppressed internal health/provider notice", {
        channelId,
        threadId,
        preview: String(reply).trim().split(/\r?\n/)[0]?.slice(0, 140),
      });
      return;
    }

    const cleaned = cleanReplyText(reply);
    if (!isDirect && !burstGuard.allow(roomKey)) {
      logWarn("burst circuit-breaker tripped — suppressing reply", {
        channelId,
        roomKey,
        limit: cfg.maxBurstReplies,
      });
      return;
    }

    const saved = await api("POST", `/v1/channels/${encodeURIComponent(channelId)}/messages`, {
      body: markdownToRichText(cleaned),
      thread_root_id: targetThread || null,
      broadcast_to_channel: false,
      client_mutation_id: randomUUID(),
      attachments: [],
    });

    if (targetThread) {
      participatedThreads.add(`${channelId}:${targetThread}`);
    } else if (saved?.id) {
      participatedThreads.add(`${channelId}:${saved.id}`);
    }

    if (saved?.id) {
      void api("POST", `/v1/channels/${encodeURIComponent(channelId)}/read`, {
        last_read_message_id: saved.id,
      }).catch(() => {});
    }

    logInfo("delivered reply", {
      channelId,
      threadId,
      msgId: saved?.id,
      durationMs,
    });
  }

  const coalescer = new GroupCoalescer(
    cfg.groupDebounceMs,
    (roomKey, items) => {
      void enqueueRoom(roomKey, () => processBatch(roomKey, items));
    },
    { typingHoldMaxMs: cfg.typingHoldMaxMs, isPeerTyping: isPeerTypingInRoom, initialJitterMaxMs: cfg.initialJitterMaxMs },
  );

  function shouldWake(ch, threadRootId, mentioned) {
    const kind = String(ch.kind || "public");
    if (kind === "direct") return true;
    if (mentioned) return true;
    if (threadRootId && cfg.autoJoinThreads && participatedThreads.has(`${ch.id}:${threadRootId}`)) {
      return true;
    }
    if (kind === "group_direct") return cfg.groupDmMode === "organic";
    return cfg.channelMode === "organic" || cfg.channelMode === "always";
  }

  async function handleInbound(msg) {
    const msgId = String(msg?.id || "");
    const authorId = String(msg?.author_id || msg?.sender_id || "");
    const channelId = String(msg?.channel_id || "");
    if (!msgId || !authorId || !channelId || !selfUser) return;
    if (authorId === selfUser.id) return;

    if (dedupIds.has(msgId)) return;
    dedupIds.add(msgId);
    if (dedupIds.size > 4000) {
      const oldest = dedupIds.values().next().value;
      if (oldest) dedupIds.delete(oldest);
    }

    const plainText = String(msg.plain_text || msg.text || "").trim();
    if (!plainText || isInternalNotice(plainText)) return;

    if (!usersById.has(authorId)) await refreshCaches();
    const ch = await getChannel(channelId);
    const memberIds = Array.isArray(ch.member_ids) ? ch.member_ids.map(String) : [];
    if (selfUser.id && memberIds.length > 0 && !memberIds.includes(selfUser.id)) {
      return;
    }
    const threadRootId = msg.thread_root_id ? String(msg.thread_root_id) : null;
    const mentionedHandles = extractMentionedHandles(plainText);
    const mentioned = isMentioned(plainText, selfUser.handle, msg.body, selfUser.id);

    if (!shouldWake(ch, threadRootId, mentioned)) return;

    const item = {
      msgId,
      authorId,
      senderLabel: formatUser(authorId),
      channel: ch,
      threadRootId,
      text: plainText,
      mentionedHandles,
      mentioned,
    };

    const isDirect = String(ch.kind) === "direct";
    const roomKey = threadRootId ? `${channelId}:thread:${threadRootId}` : channelId;
    clearPeerTyping(roomKey, authorId);

    if (isDirect) {
      void enqueueRoom(roomKey, () => processBatch(roomKey, [item]));
    } else {
      coalescer.push(roomKey, item, { urgent: mentioned });
    }
  }

  // Authenticate with BotBrain Chat
  const who = await api("GET", "/v1/auth/whoami");
  const me = who?.user;
  if (!me?.id) throw new Error("BotBrain Chat /v1/auth/whoami returned no user");
  selfUser = {
    id: String(me.id),
    handle: String(me.handle || me.id),
    display_name: String(me.display_name || me.handle || me.id),
  };
  rememberUser(selfUser);
  await refreshCaches();

  try {
    const boot = await api("GET", "/v1/bootstrap");
    if (typeof boot?.latest_event_seq === "number") lastSeq = boot.latest_event_seq;
  } catch {
    lastSeq = 0;
  }

  logInfo("BotBrain Chat authenticated", {
    handle: `@${selfUser.handle}`,
    displayName: selfUser.display_name,
    url: cfg.bbchatUrl,
    seq: lastSeq,
  });

  function scheduleReconnect() {
    if (stopped) return;
    const delay = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWs();
    }, delay);
  }

  function connectWs() {
    if (stopped) return;
    const wsBase = cfg.bbchatUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    const wsUrl = `${wsBase}/ws?token=${encodeURIComponent(cfg.bbchatToken)}&after_seq=${lastSeq}`;
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.addEventListener("open", () => {
      reconnectAttempt = 0;
      logInfo("BotBrain Chat WebSocket live", { handle: `@${selfUser.handle}`, afterSeq: lastSeq });
    });

    socket.addEventListener("message", (ev) => {
      try {
        const frame = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
        if (typeof frame.seq === "number" && frame.seq > lastSeq) lastSeq = frame.seq;
        if (frame.type !== "event") return;
        const et = frame.event_type;
        const payload = frame.payload || {};
        if (et === "message_created" && payload.message) {
          void handleInbound(payload.message).catch((err) =>
            logError("handleInbound failed", { err: String(err) }),
          );
        } else if (et === "typing_started" && payload.channel_id && payload.user_id) {
          recordPeerTyping(
            String(payload.channel_id),
            payload.thread_root_id ? String(payload.thread_root_id) : null,
            String(payload.user_id),
          );
        } else if (et === "channel_upserted" && payload.channel?.id) {
          channelsById.set(String(payload.channel.id), payload.channel);
        } else if (et === "user_updated" && payload.user?.id) {
          rememberUser(payload.user);
        }
      } catch (err) {
        logWarn("failed to parse WS frame", { err: String(err) });
      }
    });

    socket.addEventListener("close", () => {
      if (ws === socket) ws = null;
      if (!stopped) {
        logWarn("BotBrain Chat WebSocket closed — reconnecting");
        scheduleReconnect();
      }
    });

    socket.addEventListener("error", (err) => {
      logWarn("BotBrain Chat WebSocket error", { err: String(err) });
    });
  }

  connectWs();

  const stop = () => {
    stopped = true;
    coalescer.clear();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    try {
      ws?.close();
    } catch {}
  };

  process.on("SIGINT", () => {
    stop();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    stop();
    process.exit(0);
  });

  return { stop };
}

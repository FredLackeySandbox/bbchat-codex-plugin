import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { CLIENT_ID } from "../src/bridge.mjs";
import {
  BurstGuard,
  GroupCoalescer,
  buildWsHelloFrame,
  cleanReplyText,
  computeStaggerDelayMs,
  createInstallationIdStore,
  extractMentionedHandles,
  formatRoomContext,
  generateInstallationId,
  isDirectMention,
  isInternalNotice,
  isMentioned,
  isSilentNoReply,
  markdownToRichText,
  normalizeInstallationId,
  parseCodexJsonl,
} from "../src/core.mjs";

describe("bbchat-codex core", () => {
  it("suppresses NO_REPLY variants and strips <think> tags", () => {
    assert.equal(isSilentNoReply("NO_REPLY"), true);
    assert.equal(isSilentNoReply("[[NO_REPLY]]"), true);
    assert.equal(isSilentNoReply("  `NO_REPLY`  "), true);
    assert.equal(isSilentNoReply("<think>stay quiet</think>\nNO_REPLY"), true);
    assert.equal(isSilentNoReply("   "), true);
    assert.equal(isSilentNoReply("Hello Alice!"), false);
    assert.equal(cleanReplyText("<think>plan</think>Hello!"), "Hello!");
  });

  it("suppresses compaction, health, and provider error notices without false positives", () => {
    assert.equal(isInternalNotice("Compressing context..."), true);
    assert.equal(isInternalNotice("Compressing context...\n\nContext compacted."), true);
    assert.equal(isInternalNotice("Unable to compact context."), true);
    assert.equal(
      isInternalNotice("⚠️ Error: Cannot reach the model provider at https://api.openai.com.\nDetail"),
      true,
    );
    assert.equal(
      isInternalNotice("The model request failed. Check the provider configuration or service status."),
      true,
    );
    assert.equal(isInternalNotice("Compressing context in HTTP proxies is interesting."), false);
    assert.equal(isInternalNotice("Good morning!"), false);
  });

  it("parses Codex exec --json JSONL streams cleanly", () => {
    const sample = [
      '{"type":"thread.started","thread_id":"01a2a365-cbb6-78c3-b63b-b42f4e150125"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Working...","phase":"commentary"}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Hello from Codex!","phase":"final_answer"}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":5}}',
    ].join("\n");
    const parsed = parseCodexJsonl(sample);
    assert.equal(parsed.threadId, "01a2a365-cbb6-78c3-b63b-b42f4e150125");
    assert.equal(parsed.reply, "Hello from Codex!");
    assert.equal(parsed.error, "");
  });

  it("builds BotBrain RichText AST and distinguishes direct vs broadcast mentions", () => {
    const doc = markdownToRichText("*Bold* `code` _italic_\n- item 1");
    assert.equal(doc.blocks.length, 2);
    assert.deepEqual(extractMentionedHandles("Hey @Tim and @bjarne"), ["tim", "bjarne"]);
    assert.equal(isDirectMention("Ping @tim", "tim"), true);
    assert.equal(isDirectMention("Ping", "tim", { user_id: "u-1" }, "u-1"), true);
    assert.equal(isDirectMention("Ping @here", "tim"), false);
    assert.equal(isDirectMention("Ping @channel", "tim"), false);
    assert.equal(isDirectMention("Ping @everyone", "tim"), false);
    assert.equal(isMentioned("Ping @tim", "tim"), true);
    assert.equal(isMentioned("Ping @here", "tim"), true);
    assert.equal(isMentioned("Ping @bjarne", "tim"), false);
  });

  it("computes stagger delays and renders Read-the-Room roomUpdateLines & activeTypers", () => {
    assert.equal(computeStaggerDelayMs({ isDirect: true, isDirectMention: false }), 0);
    assert.equal(computeStaggerDelayMs({ isDirect: false, isDirectMention: true }), 0);
    assert.equal(
      computeStaggerDelayMs({ isDirect: false, isDirectMention: false, recentlyParticipated: true, random: () => 0 }),
      1200,
    );
    assert.equal(
      computeStaggerDelayMs({ isDirect: false, isDirectMention: false, recentlyParticipated: true, random: () => 1 }),
      3500,
    );
    assert.equal(
      computeStaggerDelayMs({ isDirect: false, isDirectMention: false, recentlyParticipated: false, random: () => 0.5 }),
      6000,
    );

    const updatedCtx = formatRoomContext({
      selfName: "Tim Berners-Lee",
      selfHandle: "tim",
      channelId: "ch-1",
      channelKind: "group_direct",
      senderLabel: "Alice (@alice)",
      body: "Hello everyone!",
      roomUpdateLines: ["- Bjarne Stroustrup (@bjarne): Hello Alice!"],
      activeTypers: ["Dennis Ritchie (@dennis)"],
      isSessionInit: false,
    });
    assert.match(updatedCtx, /\[room activity while you waited\]/);
    assert.match(updatedCtx, /- Bjarne Stroustrup \(@bjarne\): Hello Alice!/);
    assert.match(updatedCtx, /\[etiquette check: if a teammate already covered this, react with \[\[REACT:👍\]\] or output NO_REPLY instead of repeating them\.\]/);
    assert.match(updatedCtx, /\[currently typing: Dennis Ritchie \(@dennis\)\]/);
  });

  it("formats compact session-init + lightweight delta prompts and coalesces bursts", async () => {
    const initCtx = formatRoomContext({
      selfName: "Tim Berners-Lee",
      selfHandle: "tim",
      channelId: "01a2a281-d198-73ac-94c5-63023ea12a16",
      channelKind: "group_direct",
      channelName: "Tim Berners-Lee, Bjarne Stroustrup",
      participants: ["Alice (@alice)", "Tim Berners-Lee (@tim)", "Bjarne Stroustrup (@bjarne)"],
      senderLabel: "Alice (@alice)",
      mentionedHandles: [],
      body: "Hi team!",
      isSessionInit: true,
    });
    assert.equal(
      initCtx,
      "[bbchat session: you=Tim Berners-Lee (@tim) | room=group_dm id=01a2a281-d198-73ac-94c5-63023ea12a16 | members=Alice (@alice), Bjarne Stroustrup (@bjarne), Tim Berners-Lee (@tim)]\nAlice (@alice): Hi team!",
    );

    const deltaCtx = formatRoomContext({
      selfName: "Tim Berners-Lee",
      selfHandle: "tim",
      channelId: "01a2a281-d198-73ac-94c5-63023ea12a16",
      channelKind: "group_direct",
      participants: ["Alice (@alice)", "Tim Berners-Lee (@tim)", "Bjarne Stroustrup (@bjarne)"],
      senderLabel: "Bjarne Stroustrup (@bjarne)",
      body: "Good morning!",
      isSessionInit: false,
      membersUpdated: false,
    });
    assert.equal(deltaCtx, "Bjarne Stroustrup (@bjarne): Good morning!");

    const largeRoom = formatRoomContext({
      selfName: "Tim Berners-Lee",
      selfHandle: "tim",
      channelId: "01a2a281-0000-0000-0000-000000000009",
      channelKind: "public",
      channelName: "general",
      participants: Array.from({ length: 25 }, (_, i) => `User ${i} (@u${i})`),
      senderLabel: "Alice (@alice)",
      mentionedHandles: ["tim"],
      body: "@tim thoughts?",
      isSessionInit: true,
    });
    assert.match(largeRoom, /room=#general id=01a2a281-0000-0000-0000-000000000009 \| members=25 members\]/);
    assert.match(largeRoom, /\[mentions: @tim\]/);

    const batches = [];
    let peerTyping = true;
    const coalescer = new GroupCoalescer(50, (_k, items) => batches.push(items), {
      typingHoldMaxMs: 250,
      typingStepMs: 30,
      isPeerTyping: async () => peerTyping,
    });
    coalescer.push("r1", "m1", { urgent: true, delayMs: 0 });
    assert.equal(batches.length, 1);
    coalescer.push("r2", "m2", { urgent: false, delayMs: 40 });
    coalescer.push("r2", "m3", { urgent: false, delayMs: 40 });
    assert.equal(batches.length, 1);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(batches.length, 1);
    peerTyping = false;
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1], ["m2", "m3"]);
    coalescer.clear();

    const guard = new BurstGuard(2, 10_000);
    assert.equal(guard.allow("r1", 1000), true);
    assert.equal(guard.allow("r1", 2000), true);
    assert.equal(guard.allow("r1", 3000), false);
  });

  it("supports client identification and persistent installation IDs", () => {
    assert.equal(CLIENT_ID, "bbchat-codex/0.1.0");
    assert.equal(normalizeInstallationId(" k7m9p2x4qr "), "K7M9P2X4QR");
    assert.equal(normalizeInstallationId("bad"), null);
    assert.match(generateInstallationId(10), /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$/);
    assert.deepEqual(buildWsHelloFrame(CLIENT_ID, null), { type: "hello", client: "bbchat-codex/0.1.0" });
    assert.deepEqual(buildWsHelloFrame(CLIENT_ID, "k7m9p2x4qr"), {
      type: "hello",
      client: "bbchat-codex/0.1.0",
      installation_id: "K7M9P2X4QR",
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbchat-codex-id-"));
    const idFile = path.join(dir, ".bbchat-installation-id");
    try {
      const store1 = createInstallationIdStore({ filePath: idFile, env: {} });
      assert.equal(store1.get(), null);
      const captured = store1.captureFromResponse(
        new Response("{}", { status: 200, headers: { "X-BBChat-Installation-Id": "a2b3c4d5e6" } }),
        {},
      );
      assert.equal(captured, "A2B3C4D5E6");
      assert.equal(fs.readFileSync(idFile, "utf8").trim(), "A2B3C4D5E6");

      const store2 = createInstallationIdStore({ filePath: idFile, env: {} });
      assert.equal(store2.get(), "A2B3C4D5E6");

      const storeEnv = createInstallationIdStore({
        filePath: idFile,
        env: { BBCHAT_INSTALLATION_ID: "envoverride1" },
      });
      assert.equal(storeEnv.get(), "ENVOVERRIDE1");

      const fallbackFile = path.join(dir, "fallback-id");
      const storeFallback = createInstallationIdStore({ filePath: fallbackFile, env: {} });
      const gen = storeFallback.captureFromResponse(new Response("{}", { status: 200 }), {});
      assert.match(gen || "", /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$/);
      assert.equal(fs.readFileSync(fallbackFile, "utf8").trim(), gen);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

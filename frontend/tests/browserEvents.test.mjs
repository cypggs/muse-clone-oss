import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

// Bundle pure browserEvents TS module in-memory with Vite's existing esbuild (zero extra deps)
const bundled = await build({
  entryPoints: ["./src/lib/browserEvents.ts"],
  bundle: true,
  format: "esm",
  platform: "browser",
  write: false,
});

const code = bundled.outputFiles[0].text;
const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const browserEvents = await import(dataUrl);

const {
  attachTaskToMessages,
  computeCdpModifiers,
  extractHostnameSafe,
  filterVisibleToolCalls,
  reconcileWindowsSnapshotLWW,
  updateInteractionInMessages,
  upsertActivityRecord,
  upsertChronologicalMessage,
  upsertInteractionMapLWW,
  upsertTaskMapLWW,
  upsertWindowListLWW,
} = browserEvents;

test("computeCdpModifiers follows exact Part J CDP bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8)", () => {
  assert.equal(computeCdpModifiers({}), 0);
  assert.equal(computeCdpModifiers({ altKey: true }), 1);
  assert.equal(computeCdpModifiers({ ctrlKey: true }), 2);
  assert.equal(computeCdpModifiers({ metaKey: true }), 4);
  assert.equal(computeCdpModifiers({ shiftKey: true }), 8);
  assert.equal(
    computeCdpModifiers({ ctrlKey: true, shiftKey: true }),
    2 | 8
  );
  assert.equal(
    computeCdpModifiers({
      altKey: true,
      ctrlKey: true,
      metaKey: true,
      shiftKey: true,
    }),
    15
  );
});

test("upsertWindowListLWW & reconcileWindowsSnapshotLWW enforce monotonic version LWW", () => {
  const w1 = {
    id: "win-1",
    version: 3,
    profileName: "default",
    status: "open",
    controller: "user",
    controlEpoch: 2,
    controllerSessionId: "sess-1",
    takeoverAllowed: true,
    currentUrl: "https://weibo.com/home",
    hostname: "weibo.com",
    title: "Weibo",
    tabs: [],
    activeTabId: null,
    activeTaskId: "task-1",
    lastTaskStatus: "paused_takeover",
    createdAt: "2026-12-12T05:00:00Z",
    updatedAt: "2026-12-12T05:01:00Z",
    expiresAt: "2026-12-12T07:00:00Z",
  };

  let list = upsertWindowListLWW([], w1);
  assert.equal(list.length, 1);
  assert.equal(list[0].controller, "user");

  // Stale event (version 2 < 3) must be ignored
  const stale = { ...w1, version: 2, controller: "agent" };
  list = upsertWindowListLWW(list, stale);
  assert.equal(list[0].version, 3);
  assert.equal(list[0].controller, "user");

  // Snapshot reconciliation must also preserve version 3 over stale snapshot version 2
  const reconciled = reconcileWindowsSnapshotLWW(list, [stale]);
  assert.equal(reconciled[0].version, 3);
  assert.equal(reconciled[0].controller, "user");

  // Newer closed update (version 4) removes open window
  list = upsertWindowListLWW(list, { ...w1, version: 4, status: "closed" });
  assert.equal(list.length, 0);
});

test("upsertTaskMapLWW & attachTaskToMessages deduplicate browser_task_created by task.id and enforce version LWW", () => {
  const baseMsg = {
    id: "msg-1",
    chatId: "chat-1",
    role: "assistant",
    content: "Opening browser...",
    createdAt: "2026-12-12T05:00:00Z",
  };

  const taskV1 = {
    id: "task-1",
    version: 1,
    chatId: "chat-1",
    messageId: "msg-1",
    windowId: "win-1",
    source: "chat",
    takeoverAllowed: true,
    title: "Log into Weibo",
    goal: "Check login state",
    status: "running",
    stepLabel: "Opening weibo.com",
    currentUrl: "https://weibo.com",
    hostname: "weibo.com",
    thumbnailVersion: 1,
    createdAt: "2026-12-12T05:00:01Z",
    updatedAt: "2026-12-12T05:00:01Z",
  };

  // Duplicate browser_task_created from both turn SSE and /api/events SSE
  let msgs = attachTaskToMessages([baseMsg], taskV1);
  msgs = attachTaskToMessages(msgs, taskV1);
  assert.equal(msgs[0].browserTasks.length, 1);

  // Newer version updates stepLabel
  const taskV3 = {
    ...taskV1,
    version: 3,
    stepLabel: "Returning to the Weibo home feed",
    thumbnailVersion: 2,
  };
  let map = upsertTaskMapLWW({}, taskV1);
  map = upsertTaskMapLWW(map, taskV3);
  // Stale version 2 arrives out-of-order -> ignored
  map = upsertTaskMapLWW(map, { ...taskV1, version: 2, stepLabel: "Stale step" });
  assert.equal(map["task-1"].version, 3);
  assert.equal(map["task-1"].stepLabel, "Returning to the Weibo home feed");

  msgs = attachTaskToMessages(msgs, taskV3);
  msgs = attachTaskToMessages(msgs, {
    ...taskV1,
    version: 2,
    stepLabel: "Stale step",
  });
  assert.equal(msgs[0].browserTasks.length, 1);
  assert.equal(
    msgs[0].browserTasks[0].stepLabel,
    "Returning to the Weibo home feed"
  );
});

test("chronological interaction messages and LWW updates preserve strict ordering without duplicates", () => {
  const m1 = {
    id: "m-1",
    chatId: "c-1",
    role: "assistant",
    kind: "chat",
    content: "Opening Douban...",
    createdAt: "2026-12-12T05:29:00Z",
  };

  const ixPending = {
    id: "ix-1",
    version: 1,
    taskId: "t-2",
    windowId: "w-2",
    chatId: "c-1",
    messageId: "m-2",
    kind: "login",
    status: "pending",
    title: "Secure Store",
    prompt: "Sign in to accounts.douban.com",
    hostname: "accounts.douban.com",
    origin: "https://accounts.douban.com",
    vaultAvailable: true,
    expiresAt: "2026-12-12T07:29:00Z",
    createdAt: "2026-12-12T05:29:15Z",
  };

  const m2 = {
    id: "m-2",
    chatId: "c-1",
    role: "assistant",
    kind: "browser_interaction",
    content: "",
    browserInteractions: [ixPending],
    createdAt: "2026-12-12T05:29:15Z",
  };

  let stream = upsertChronologicalMessage([m1], m2);
  stream = upsertChronologicalMessage(stream, m2);
  assert.equal(stream.length, 2);
  assert.equal(stream[1].id, "m-2");

  const ixResolved = {
    ...ixPending,
    version: 2,
    status: "resolved",
    answerSummary: "Submitted via Secure Store",
  };

  let ixMap = upsertInteractionMapLWW({}, ixPending);
  ixMap = upsertInteractionMapLWW(ixMap, ixResolved);
  ixMap = upsertInteractionMapLWW(ixMap, ixPending); // stale v1 ignored
  assert.equal(ixMap["ix-1"].status, "resolved");

  stream = updateInteractionInMessages(stream, ixResolved);
  stream = updateInteractionInMessages(stream, ixPending); // stale v1 ignored
  assert.equal(stream[1].browserInteractions[0].status, "resolved");
  assert.equal(
    stream[1].browserInteractions[0].answerSummary,
    "Submitted via Secure Store"
  );
});

test("extractHostnameSafe derives hostname strictly from hostname or origin URL", () => {
  assert.equal(
    extractHostnameSafe("accounts.douban.com", "https://evil.example"),
    "accounts.douban.com"
  );
  assert.equal(
    extractHostnameSafe("", "https://accounts.douban.com/passport/login"),
    "accounts.douban.com"
  );
  assert.equal(extractHostnameSafe(null, null), "about:blank");
});

test("upsertActivityRecord upserts by id, merges browserTaskId/kind, and keeps newest first", () => {
  const olderChatAct = {
    id: "act-chat-1",
    chatId: "chat-1",
    title: "Chat turn",
    summary: "Answered capability question",
    status: "completed",
    source: "chat",
    kind: "chat",
    createdAt: "2026-12-12T14:00:00Z",
  };

  const browserActStart = {
    id: "task-weibo-1",
    chatId: "chat-1",
    title: "Check Weibo top ten trending topics",
    summary: "Starting browser task",
    status: "running",
    source: "chat",
    kind: "browser_task",
    browserTaskId: "task-weibo-1",
    createdAt: "2026-12-12T14:05:00Z",
  };

  let activities = upsertActivityRecord([olderChatAct], browserActStart);
  assert.equal(activities.length, 2);
  assert.equal(activities[0].id, "task-weibo-1");
  assert.equal(activities[0].status, "running");
  assert.equal(activities[1].id, "act-chat-1");

  // Step & completion updates replace by id without duplicating and keep newest first
  const browserActDone = {
    id: "task-weibo-1",
    chatId: "chat-1",
    title: "Check Weibo top ten trending topics",
    summary: "Extracted top 10 trending topics from s.weibo.com",
    status: "completed",
    source: "chat",
    createdAt: "2026-12-12T14:05:00Z",
  };
  activities = upsertActivityRecord(activities, browserActDone);
  assert.equal(activities.length, 2);
  assert.equal(activities[0].id, "task-weibo-1");
  assert.equal(activities[0].status, "completed");
  assert.equal(activities[0].kind, "browser_task");
  assert.equal(activities[0].browserTaskId, "task-weibo-1");
  assert.equal(
    activities[0].summary,
    "Extracted top 10 trending topics from s.weibo.com"
  );
});

test("filterVisibleToolCalls suppresses running/completed browser_task_start when BrowserTaskCard is anchored", () => {
  const calls = [
    {
      id: "tc-1",
      name: "browser_task_start",
      arguments: { url: "https://weibo.com" },
      status: "completed",
    },
    {
      id: "tc-2",
      name: "browser_task_start",
      arguments: { url: "https://weibo.com" },
      status: "running",
    },
    {
      id: "tc-3",
      name: "browser_task_start",
      arguments: { url: "https://example.com" },
      status: "awaiting_approval",
    },
    {
      id: "tc-4",
      name: "browser_task_start",
      arguments: { url: "http://169.254.169.254" },
      status: "error",
    },
    {
      id: "tc-5",
      name: "browser_task_start",
      arguments: { url: "https://denied.example" },
      status: "denied",
    },
    {
      id: "tc-6",
      name: "read_file",
      arguments: { path: "/home/hatch/workspace/uploads/notes.txt" },
      status: "completed",
    },
  ];

  // When no BrowserTaskCard is anchored yet, keep all tool calls visible
  assert.equal(filterVisibleToolCalls(calls, false).length, 6);

  // When BrowserTaskCard(s) are anchored, suppress running/completed browser_task_start only
  const filtered = filterVisibleToolCalls(calls, true);
  assert.deepEqual(
    filtered.map((c) => c.id),
    ["tc-3", "tc-4", "tc-5", "tc-6"]
  );
});

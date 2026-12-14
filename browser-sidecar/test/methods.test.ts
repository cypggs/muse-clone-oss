// Contract tests for sidecar UDS RPC method registration and CDP key mapping.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRpcMethods } from "../src/methods.js";
import {
  editingCommandsForShortcut,
  windowsVirtualKeyCodeFor,
  type BrowserManager,
} from "../src/browser.js";

const EXPECTED_RPC_METHODS = [
  "status",
  "open_window",
  "close_window",
  "set_controller",
  "navigate",
  "observe",
  "click",
  "type",
  "scroll",
  "wait",
  "press_key",
  "tabs",
  "extract_text",
  "screenshot",
  "fill_credentials",
  "fill_otp",
  "subscribe_stream",
  "unsubscribe_stream",
  "dispatch_mouse",
  "dispatch_key",
  "dispatch_paste",
  "read_download",
];

test("createRpcMethods registers every RPC method called by the control plane", async () => {
  const called: Array<{ name: string; params: unknown }> = [];
  const fakeManager = {
    dispatchMouse: async (p: unknown) => {
      called.push({ name: "dispatchMouse", params: p });
      return { ok: true as const };
    },
    dispatchKey: async (p: unknown) => {
      called.push({ name: "dispatchKey", params: p });
      return { ok: true as const };
    },
    dispatchPaste: async (p: unknown) => {
      called.push({ name: "dispatchPaste", params: p });
      return { ok: true as const };
    },
  } as unknown as BrowserManager;

  const methods = createRpcMethods(fakeManager);
  for (const name of EXPECTED_RPC_METHODS) {
    assert.ok(methods.has(name), `missing RPC method registration: ${name}`);
  }

  const fakeCtx = { push: () => undefined, onClose: () => undefined };
  await methods.get("dispatch_mouse")!({ windowId: "w1", actor: "user", epoch: 2, action: "down", x: 100, y: 200 }, fakeCtx);
  await methods.get("dispatch_key")!({ windowId: "w1", actor: "user", epoch: 2, action: "down", key: "Enter" }, fakeCtx);
  await methods.get("dispatch_paste")!({ windowId: "w1", actor: "user", epoch: 2, text: "hi" }, fakeCtx);

  assert.deepEqual(
    called.map((c) => c.name),
    ["dispatchMouse", "dispatchKey", "dispatchPaste"],
  );
});

test("windowsVirtualKeyCodeFor & editingCommandsForShortcut map editing/navigation keys", () => {
  assert.equal(windowsVirtualKeyCodeFor("Backspace", "Backspace"), 8);
  assert.equal(windowsVirtualKeyCodeFor("Tab", "Tab"), 9);
  assert.equal(windowsVirtualKeyCodeFor("Enter", "Enter"), 13);
  assert.equal(windowsVirtualKeyCodeFor("Escape", "Escape"), 27);
  assert.equal(windowsVirtualKeyCodeFor(" ", "Space"), 32);
  assert.equal(windowsVirtualKeyCodeFor("ArrowLeft", "ArrowLeft"), 37);
  assert.equal(windowsVirtualKeyCodeFor("Delete", "Delete"), 46);
  assert.equal(windowsVirtualKeyCodeFor("a", "KeyA"), 65);
  assert.equal(windowsVirtualKeyCodeFor("9", "Digit9"), 57);
  assert.deepEqual(editingCommandsForShortcut("a"), ["selectAll"]);
  assert.deepEqual(editingCommandsForShortcut("Z"), ["undo"]);
  assert.equal(editingCommandsForShortcut("k"), undefined);
});

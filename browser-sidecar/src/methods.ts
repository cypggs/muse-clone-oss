// UDS RPC method registry shared by the sidecar entrypoint and contract tests.
// Every method invoked by the control plane (backend/src/browser*.ts) MUST be
// registered here so an omitted handler can never slip into production.

import type { BrowserManager } from "./browser.js";
import type { RpcMethod } from "./rpc.js";

function wrap(
  fn: (params: Record<string, unknown>) => Promise<unknown> | unknown,
): RpcMethod {
  return async (params) => fn(params);
}

export function createRpcMethods(manager: BrowserManager): Map<string, RpcMethod> {
  return new Map<string, RpcMethod>([
    ["status", wrap(() => manager.status())],
    [
      "open_window",
      wrap((p) => manager.openWindow(p as { windowId: string; profileName?: string; startUrl?: string })),
    ],
    ["close_window", wrap((p) => manager.closeWindow(String((p as { windowId: string }).windowId)))],
    [
      "set_controller",
      wrap((p) =>
        manager.setController(
          p as { windowId: string; controller: "idle" | "agent" | "user"; sessionId?: string | null },
        ),
      ),
    ],
    ["navigate", wrap((p) => manager.navigate(p as never))],
    ["observe", wrap((p) => manager.observe(p as { windowId: string }))],
    ["click", wrap((p) => manager.click(p as never))],
    ["type", wrap((p) => manager.type(p as never))],
    ["scroll", wrap((p) => manager.scroll(p as never))],
    ["wait", wrap((p) => manager.wait(p as { windowId: string; ms?: number; selector?: string }))],
    ["press_key", wrap((p) => manager.pressKey(p as never))],
    ["tabs", wrap((p) => manager.tabsAction(p as never))],
    ["extract_text", wrap((p) => manager.extractText(p as { windowId: string; selector?: string; maxChars?: number }))],
    ["screenshot", wrap((p) => manager.screenshot(p as { windowId: string; quality?: number }))],
    ["fill_credentials", wrap((p) => manager.fillCredentials(p as never))],
    ["fill_otp", wrap((p) => manager.fillOtp(p as never))],
    [
      "subscribe_stream",
      (params, ctx) => manager.subscribeStream(params as never, ctx),
    ],
    ["unsubscribe_stream", (params, ctx) => manager.unsubscribeStream(params as never, ctx)],
    ["dispatch_mouse", wrap((p) => manager.dispatchMouse(p as never))],
    ["dispatch_key", wrap((p) => manager.dispatchKey(p as never))],
    ["dispatch_paste", wrap((p) => manager.dispatchPaste(p as never))],
    [
      "read_download",
      wrap((p) => manager.readDownload(p as { downloadId: string; maxBytes?: number })),
    ],
  ]);
}

// Container healthcheck: dial the UDS and require a successful status RPC.
import net from "node:net";

const sock = process.env.HATCH_BROWSER_SOCK ?? "/run/hatch/browser/browser.sock";
const socket = net.createConnection(sock);
const timer = setTimeout(() => {
  socket.destroy();
  process.exit(1);
}, 4000);

socket.on("connect", () => {
  socket.write(JSON.stringify({ id: "health", method: "status", params: {} }) + "\n");
});
socket.on("data", (chunk) => {
  const line = String(chunk).split("\n")[0] ?? "";
  clearTimeout(timer);
  try {
    const response = JSON.parse(line);
    process.exit(response.ok === true ? 0 : 1);
  } catch {
    process.exit(1);
  }
});
socket.on("error", () => {
  clearTimeout(timer);
  process.exit(1);
});

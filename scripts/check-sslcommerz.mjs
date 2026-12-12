import "dotenv/config";
import net from "node:net";

const defaultBaseUrl = process.env.IS_LIVE === "true"
  ? "https://securepay.sslcommerz.com"
  : "https://sandbox.sslcommerz.com";
const baseUrl = process.env.SSLCOMMERZ_BASE_URL?.trim() || defaultBaseUrl;

let host;
try {
  host = new URL(baseUrl).hostname;
} catch {
  console.log("SSLCommerz TCP 443 unreachable: invalid configured base URL");
  console.log("Hint: try hotspot/VPN.");
  process.exitCode = 1;
}

if (host) {
  const socket = net.createConnection({ host, port: 443 });
  let finished = false;
  const finish = (reachable) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    socket.destroy();
    console.log(`SSLCommerz TCP 443 ${reachable ? "reachable" : "unreachable"}: ${host}`);
    if (!reachable) {
      console.log("Hint: try hotspot/VPN.");
      process.exitCode = 1;
    }
  };
  const timer = setTimeout(() => finish(false), 5000);

  socket.once("connect", () => finish(true));
  socket.once("error", () => finish(false));
}

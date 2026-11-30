// Node smoke test: same wiring as the extension, against a local gateway.
// usage: node test/smoke.mjs [wsUrl]
import { GatewayProtocolClient, GatewayBrowserDeviceAuthLifecycle } from "@openclaw/gateway-client/browser";
import { PROTOCOL_VERSION } from "@openclaw/gateway-protocol/version";
import { webcrypto as crypto } from "node:crypto";
import WSNode from "ws";

const url = process.argv[2] || "ws://127.0.0.1:18789";
const clientId = process.argv[3] || "openclaw-browser-copilot";
const scopes = (process.argv[4] || "operator.sessions.write").split(",");

const b64url = (b) => Buffer.from(b).toString("base64url");

async function makeIdentity() {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  return {
    deviceId: Buffer.from(digest).toString("hex"),
    publicKey: b64url(raw),
    sign: async (payload) =>
      b64url(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(payload))),
  };
}

const mem = new Map();
const tokenStore = {
  async load({ clientId, deviceId, role }) {
    return mem.get(`${clientId}:${deviceId}:${role}`) || null;
  },
  async store({ clientId, deviceId, role, token, scopes }) {
    mem.set(`${clientId}:${deviceId}:${role}`, { token, scopes });
  },
  async clear({ clientId, deviceId, role }) {
    mem.delete(`${clientId}:${deviceId}:${role}`);
  },
};

const identity = await makeIdentity();
console.log("deviceId", identity.deviceId);

const auth = new GatewayBrowserDeviceAuthLifecycle({ loadIdentity: async () => identity, tokenStore });

const CLIENT = {
  id: clientId,
  mode: "ui",
  version: "0.1.0",
  platform: "node-smoke",
  deviceFamily: "node",
};

let plan = null;
const client = new GatewayProtocolClient({
  createSocket: (h) => {
    const ws = new WSNode(url, process.env.PROBE_ORIGIN ? { headers: { Origin: process.env.PROBE_ORIGIN } } : {});
    ws.on("open", () => h.open());
    ws.on("message", (d) => h.message(String(d)));
    ws.on("close", (code, reason) => h.close(code, String(reason || "")));
    ws.on("error", () => h.error(new Error("ws error")));
    return {
      isOpen: () => ws.readyState === 1,
      send: (d) => ws.send(d),
      close: (c, r) => ws.close(c, r),
    };
  },
  createRequestId: () => crypto.randomUUID(),
  buildConnectPlan: async ({ nonce, challengeTs }) => {
    plan = await auth.buildPlan({
      client: CLIENT,
      role: "operator",
      defaultScopes: scopes,
      token: process.env.OPENCLAW_TOKEN || process.env.OPENCLAW_GATEWAY_TOKEN || undefined,
      nonce,
      challengeTs,
    });
    console.log("plan.auth keys:", plan.auth ? Object.keys(plan.auth) : null, "len:", plan.auth?.token ? plan.auth.token.length : 0);
    return plan;
  },
  buildConnectParams: (p) => ({
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: CLIENT,
    role: p.role,
    scopes: p.scopes,
    caps: ["run-tool-bindings", "session-scoped-events"],
    device: p.device,
    auth: p.auth,
  }),
  resolveClose: () => ({ retry: false, notify: true }),
  onConnectHello: (hello, ctx) => void auth.acceptHello(hello, ctx.plan),
  onHello: (hello) => console.log("hello-ok", JSON.stringify(hello.auth)),
  onConnectFailure: (err, ctx) => {
    console.log("connect failure:", err.code, err.message, JSON.stringify(err.details ?? null));
    return { closeCode: 4000, closeReason: "connect-failed", stop: true };
  },
  onConnectError: (err) => console.log("connect error:", err.message),
  onEvent: (e) => console.log("event", e.event),
  handshake: { mode: "require-challenge", timeoutMs: 8000 },
  reconnect: { initialMs: 500, multiplier: 1.6, maxMs: 2000 },
  requestTimeoutMs: 20000,
});

client.start();

const ok = await new Promise((resolve) => {
  const t = setTimeout(() => resolve(false), 15000);
  const iv = setInterval(() => {
    if (client.connected) {
      clearInterval(iv);
      clearTimeout(t);
      resolve(true);
    }
  }, 100);
});

if (!ok) {
  console.log("RESULT: not connected (expected on first run: pairing required)");
  client.stop();
  process.exit(0);
}

console.log("connected, scopes:", plan?.scopes);
const created = await client.request("sessions.create", {
  agentId: "main",
  key: `smoke-${Date.now()}`,
  message: "rispondi solo: ok",
});
console.log("created:", JSON.stringify(created).slice(0, 400));
client.stop();
process.exit(0);

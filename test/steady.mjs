// Two-phase check of the shipped flow:
//   1) bootstrap with the gateway token  -> device token issued, stored
//   2) reconnect with the device token only -> sessions.create works
// usage: STATE=/tmp/send-state.json node test/steady.mjs [wsUrl]
import { GatewayProtocolClient, GatewayBrowserDeviceAuthLifecycle } from "@openclaw/gateway-client/browser";
import { PROTOCOL_VERSION } from "@openclaw/gateway-protocol/version";
import { webcrypto as crypto } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import WSNode from "ws";

const url = process.argv[2] || "ws://127.0.0.1:18789";
const STATE = process.env.STATE || "/tmp/send-state.json";
const CLIENT = { id: "openclaw-linux", mode: "ui", version: "0.1.0", platform: "node", deviceFamily: "node" };
const ROLE = "operator";

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { tokens: {} };
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2));

const b64 = (b) => Buffer.from(b).toString("base64url");

async function identity() {
  if (state.jwk) {
    const privateKey = await crypto.subtle.importKey("jwk", state.jwk, "Ed25519", false, ["sign"]);
    const raw = Buffer.from(state.jwk.x, "base64url");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
    return {
      deviceId: Buffer.from(digest).toString("hex"),
      publicKey: b64(raw),
      sign: async (p) => b64(await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(p))),
    };
  }
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  state.jwk = jwk;
  save();
  return {
    deviceId: Buffer.from(digest).toString("hex"),
    publicKey: b64(raw),
    sign: async (p) => b64(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(p))),
  };
}

const ident = await identity();
const key = `${CLIENT.id}:${ident.deviceId}:${ROLE}`;
const bootstrap = process.env.OPENCLAW_GATEWAY_TOKEN;
if (!state.tokens[key] && !bootstrap) {
  console.log("no device token and no bootstrap token: run once with OPENCLAW_GATEWAY_TOKEN");
  process.exit(1);
}
console.log("mode:", state.tokens[key] ? "device-token-only" : "bootstrap-token");

const tokenStore = {
  async load() {
    return state.tokens[key] || null;
  },
  async store({ token, scopes }) {
    state.tokens[key] = { token, scopes };
    save();
  },
  async clear() {
    delete state.tokens[key];
    save();
  },
};

const auth = new GatewayBrowserDeviceAuthLifecycle({ loadIdentity: async () => ident, tokenStore });

let plan = null;
const client = new GatewayProtocolClient({
  createSocket: (h) => {
    const ws = new WSNode(url);
    ws.on("open", () => h.open());
    ws.on("message", (d) => h.message(String(d)));
    ws.on("close", (c, r) => h.close(c, String(r || "")));
    ws.on("error", () => h.error(new Error("ws error")));
    return { isOpen: () => ws.readyState === 1, send: (d) => ws.send(d), close: (c, r) => ws.close(c, r) };
  },
  createRequestId: () => crypto.randomUUID(),
  buildConnectPlan: async ({ nonce, challengeTs }) => {
    plan = await auth.buildPlan({
      client: CLIENT,
      role: ROLE,
      defaultScopes: ["operator.write"],
      token: bootstrap || undefined,
      nonce,
      challengeTs,
    });
    return plan;
  },
  buildConnectParams: (p) => ({
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: CLIENT,
    role: p.role,
    scopes: p.scopes,
    device: p.device,
    auth: p.auth,
  }),
  onConnectHello: (hello, ctx) => void auth.acceptHello(hello, ctx.plan),
  onHello: (hello) => console.log("hello scopes:", hello.auth?.scopes, "newDeviceToken:", Boolean(hello.auth?.deviceToken)),
  onConnectFailure: (err) => {
    console.log("connect failure:", err.code, err.message);
    return { closeCode: 4000, closeReason: "fail", stop: true };
  },
  resolveClose: () => ({ retry: false, notify: false }),
  onEvent: () => {},
  handshake: { mode: "require-challenge", timeoutMs: 8000 },
  reconnect: { initialMs: 500, multiplier: 1.6, maxMs: 2000 },
  requestTimeoutMs: 20000,
});

client.start();
const ok = await new Promise((res) => {
  const t = setTimeout(() => res(false), 12000);
  const iv = setInterval(() => {
    if (client.connected) {
      clearInterval(iv);
      clearTimeout(t);
      res(true);
    }
  }, 100);
});
if (!ok) {
  client.stop();
  process.exit(1);
}

const created = await client.request("sessions.create", {
  agentId: "main",
  key: `steady-${Date.now()}`,
  message: "rispondi solo: ok",
});
console.log("created:", created?.key);
client.stop();
process.exit(0);

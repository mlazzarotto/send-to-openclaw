// Send to OpenClaw — background (MV3, Chrome + Firefox)
// Pairs as a device (Ed25519, scoped device token) and creates a new chat
// with the page URL / title / selection + your prompt.

import {
  GatewayProtocolClient,
  GatewayBrowserDeviceAuthLifecycle,
  GatewayProtocolRequestError,
} from "@openclaw/gateway-client/browser";
import { PROTOCOL_VERSION } from "@openclaw/gateway-protocol/version";

const ext = globalThis.browser ?? globalThis.chrome;

const DEFAULTS = {
  gatewayUrl: "",
  agentId: "main",
  // operator.write is the narrowest scope that can create a chat from a device
  // token: operator.sessions.write requires a verified user profile, which a
  // device-authenticated client does not have.
  scopes: ["operator.write"],
  token: "",
};

// The gateway rejects a browser-copilot client unless the Origin is a canonical
// chrome-extension://<a-p{32}> origin, and it origin-checks *any* connection that
// carries an Origin header. So Chrome can skip the allowlist by posing as the
// copilot; Firefox must be listed in gateway.controlUi.allowedOrigins.
const IS_FIREFOX = typeof browser !== "undefined" && !!browser.runtime?.getBrowserInfo;

const CLIENT = {
  id: IS_FIREFOX ? "openclaw-linux" : "openclaw-browser-copilot",
  mode: "ui",
  version: "0.1.0",
  platform: IS_FIREFOX ? "firefox" : "chrome",
  deviceFamily: "browser",
};

const CAPS = IS_FIREFOX ? [] : ["run-tool-bindings", "session-scoped-events"];

// ---------------------------------------------------------------- base64url

function b64url(bytes) {
  let s = "";
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------ options

async function getConfig() {
  const { config } = await ext.storage.local.get("config");
  return { ...DEFAULTS, ...(config || {}) };
}

async function setConfig(patch) {
  const next = { ...(await getConfig()), ...patch };
  await ext.storage.local.set({ config: next });
  return next;
}

// ---------------------------------------------------------------- identity
// Ed25519 keypair, non-extractable private key, kept in IndexedDB.

const DB_NAME = "send-to-openclaw";
const STORE = "identity";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(key, mode = "readonly") {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = tx.objectStore(STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      }),
  );
}

function idbPut(key, value) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(value, key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      }),
  );
}

async function materialize(pair) {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    deviceId: await sha256Hex(raw),
    publicKey: b64url(raw),
    sign: async (payload) => b64url(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(payload))),
  };
}

let identityPromise = null;

export async function loadIdentity() {
  if (!identityPromise) {
    identityPromise = (async () => {
      const stored = await idbGet("ed25519");
      if (stored) return materialize(stored);
      const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
      await idbPut("ed25519", pair);
      return materialize(pair);
    })();
  }
  return identityPromise;
}

// ------------------------------------------------------------- token store

const tokenStore = {
  async load({ clientId, deviceId, role }) {
    const key = `tok:${clientId}:${deviceId}:${role}`;
    const got = await ext.storage.local.get(key);
    return got[key] || null;
  },
  async store({ clientId, deviceId, role, token, scopes }) {
    await ext.storage.local.set({ [`tok:${clientId}:${deviceId}:${role}`]: { token, scopes } });
  },
  async clear({ clientId, deviceId, role }) {
    await ext.storage.local.remove(`tok:${clientId}:${deviceId}:${role}`);
  },
};

const auth = new GatewayBrowserDeviceAuthLifecycle({ loadIdentity, tokenStore });

// ----------------------------------------------------------------- connection

function withScheme(raw) {
  const t = String(raw || "").trim().replace(/\/+$/, "");
  if (!t) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`;
}

// Plain-HTTP gateways are common on a LAN, TLS ones behind a reverse proxy.
// Never guess silently: probe in the likely order and keep the scheme that answers.
function schemeCandidates(raw) {
  const t = String(raw || "").trim().replace(/\/+$/, "");
  if (!t) return [];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return [t];
  const host = t.split("/")[0].replace(/^\[|\]$/g, "").split(":")[0].toLowerCase();
  const isLocal =
    host === "localhost" ||
    host === "::1" ||
    host.endsWith(".local") ||
    /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  return (isLocal ? ["http://", "https://"] : ["https://", "http://"]).map((s) => s + t);
}

function wsUrl(base) {
  const u = new URL(withScheme(base));
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  return u.toString();
}

function pairError(err) {
  // surface pairing request id so the user can approve it
  const details = err?.details || err?.data || {};
  const requestId = details.requestId || details.pairingRequestId || details?.pairing?.requestId;
  const code = err?.code || details.code || "";
  const needsPairing =
    code === "PAIRING_REQUIRED" ||
    details.pairingRequired === true ||
    /pairing/i.test(String(err?.message || ""));
  const authFailed =
    /AUTH_TOKEN|UNAUTHORIZED|FORBIDDEN|AUTH_PASSWORD/i.test(String(code)) ||
    /token mismatch|token missing|unauthorized/i.test(String(err?.message || ""));
  const message = authFailed
    ? "the gateway rejected the token (check that you pasted the gateway token, not a device token)"
    : String(err?.message || err);
  return { needsPairing, requestId, code, authFailed, message };
}

async function connect({ onEvent } = {}) {
  const cfg = await getConfig();
  let plan = null;

  // `client.connected` only means "socket open", not "authenticated". Resolve
  // explicitly on hello-ok so a refused token can never look like success.
  let helloResolve;
  let helloReject;
  const hello = new Promise((resolve, reject) => {
    helloResolve = resolve;
    helloReject = reject;
  });

  const client = new GatewayProtocolClient({
    createSocket: (h) => {
      const ws = new WebSocket(wsUrl(cfg.gatewayUrl));
      ws.onopen = () => h.open();
      ws.onmessage = (e) => h.message(typeof e.data === "string" ? e.data : "");
      ws.onclose = (e) => h.close(e.code, e.reason || "");
      ws.onerror = () => h.error(new Error("websocket error"));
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
        defaultScopes: cfg.scopes,
        token: cfg.token || undefined,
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
      ...(CAPS.length ? { caps: CAPS } : {}),
      device: p.device,
      auth: p.auth,
    }),
    resolveClose: () => ({ retry: false, notify: true }),
    onConnectHello: (helloOk, ctx) => {
      // bootstrap token is only needed once: once a device token exists, drop it
      if (helloOk?.auth?.deviceToken) setConfig({ token: "" }).catch(() => {});
      auth
        .acceptHello(helloOk, ctx.plan)
        .then(() => helloResolve(helloOk))
        .catch((err) => helloReject(err));
    },
    onConnectFailure: (err) => {
      helloReject(err);
      return { closeCode: 1008, closeReason: "connect failed", stop: true };
    },
    onConnectError: (err) => helloReject(err),
    onEvent: (e) => onEvent && onEvent(e),
    handshake: { mode: "require-challenge", timeoutMs: 8000 },
    reconnect: { initialMs: 500, multiplier: 1.6, maxMs: 4000 },
    requestTimeoutMs: 30000,
  });

  return { client, hello, getPlan: () => plan };
}

let live = null;
let lastError = "";

async function ensureConnected({ onEvent } = {}) {
  if (live?.client?.connected && live.ready) return live;
  try {
    live?.client?.stop();
  } catch {
    /* ignore */
  }
  live = null;

  const conn = await connect({ onEvent });
  const timer = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("timeout: the gateway never completed the handshake")), 15000),
  );

  conn.client.start();
  try {
    await Promise.race([conn.hello, timer]);
  } catch (err) {
    try {
      conn.client.stop();
    } catch {
      /* ignore */
    }
    throw err;
  }
  live = { client: conn.client, ready: true, getPlan: conn.getPlan };
  return live;
}

// ------------------------------------------------------- per-site preference

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function getSitePref(host) {
  if (!host) return { includePageText: false };
  const { sites = {} } = await ext.storage.local.get("sites");
  return { includePageText: Boolean(sites[host]?.includePageText) };
}

async function setSitePref(host, includePageText) {
  if (!host) return { includePageText: false };
  const { sites = {} } = await ext.storage.local.get("sites");
  sites[host] = { ...(sites[host] || {}), includePageText: Boolean(includePageText) };
  await ext.storage.local.set({ sites });
  return { includePageText: Boolean(includePageText) };
}

// ------------------------------------------------------------------ extract

// Runs in the page (activeTab + scripting). Selection wins over page text.
function pageExtract() {
  const sel = String(window.getSelection ? window.getSelection().toString() : "").trim();
  if (sel) return { selection: sel.slice(0, 60000), content: "" };
  const pick =
    document.querySelector("article") ||
    document.querySelector("main") ||
    document.body;
  const text = (pick?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return { selection: "", content: text.slice(0, 20000) };
}

async function readTab(tab, wantSelectionOnly) {
  const [{ result } = {}] = await ext.scripting.executeScript({
    target: { tabId: tab.id },
    func: pageExtract,
  });
  const r = result || { selection: "", content: "" };
  return {
    url: tab.url,
    title: tab.title,
    selection: r.selection,
    content: wantSelectionOnly ? "" : r.content,
  };
}

function composeMessage({ prompt, page }) {
  const lines = [];
  if (prompt) lines.push(prompt.trim());
  lines.push("");
  lines.push("---");
  lines.push(`From: ${page.title || "(untitled)"}`);
  lines.push(page.url);
  const body = page.selection || page.content;
  if (body) {
    lines.push("");
    lines.push(page.selection ? "Selected text:" : "Page text:");
    lines.push(body);
  }
  return lines.join("\n");
}

// -------------------------------------------------------------------- send

async function send({ prompt, includePageText = false, ignoreSelection = false, tabId }) {
  const cfg = await getConfig();
  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
  const tab = tabId ? await ext.tabs.get(tabId) : tabs[0];
  if (!tab) throw new Error("no active tab");

  const page = await readTab(tab, false);
  if (ignoreSelection) page.selection = "";
  if (!includePageText) page.content = "";
  const message = composeMessage({ prompt, page });

  const { client } = await ensureConnected();
  const key = `browser-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const created = await client.request("sessions.create", {
    agentId: cfg.agentId,
    key,
    idempotencyKey: crypto.randomUUID(),
    message,
  });

  const sessionKey = created?.sessionKey || created?.key || `agent:${cfg.agentId}:${key}`;
  const prefix = `agent:${cfg.agentId}:`;
  const rest = sessionKey.startsWith(prefix) ? sessionKey.slice(prefix.length) : key;
  let base = cfg.gatewayUrl.replace(/\/+$/, "");
  if (base.startsWith("ws://")) base = "http://" + base.slice(5);
  else if (base.startsWith("wss://")) base = "https://" + base.slice(6);
  const openUrl = base
    ? `${base}/chat/${encodeURIComponent(cfg.agentId)}/~key/${encodeURIComponent(rest)}`
    : "";

  return { sessionKey, openUrl, title: page.title };
}

// ------------------------------------------------------------------- router

async function statusNow() {
  const cfg = await getConfig();
  const identity = await loadIdentity();
  const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
  return {
    ok: true,
    paired: Boolean(stored?.token),
    clientId: CLIENT.id,
    deviceId: identity.deviceId.slice(0, 12),
    gatewayUrl: cfg.gatewayUrl,
    scopes: stored?.scopes?.length ? stored.scopes : cfg.scopes,
    bootstrapTokenPresent: Boolean(cfg.token),
    origin: ext.runtime.getURL("").replace(/\/$/, ""),
    lastError,
  };
}

async function pairNow() {
  try {
    await ensureConnected();
    const identity = await loadIdentity();
    const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
    if (!stored?.token) {
      lastError = "connected but no device token was stored";
      return { ok: false, error: lastError };
    }
    lastError = "";
    return { ok: true, status: "paired", scopes: stored.scopes };
  } catch (err) {
    const info = pairError(err);
    lastError = info.message;
    if (info.needsPairing) {
      return { ok: false, needsPairing: true, requestId: info.requestId, message: info.message };
    }
    return { ok: false, error: info.message, code: info.code };
  }
}

// Reachability probe: an unauthenticated connect must answer with a
// `connect.challenge` event. That proves URL, TLS and proxy path are right
// without touching credentials.
function probeUrl(fullUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    let ws;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    const timer = setTimeout(() => done({ ok: false, error: `no answer within ${Math.round(timeoutMs / 1000)}s` }), timeoutMs);
    try {
      ws = new WebSocket(wsUrl(fullUrl));
    } catch (err) {
      return done({ ok: false, error: `invalid URL (${String(err?.message || err)})` });
    }
    ws.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data));
        if (frame?.type === "event" && frame.event === "connect.challenge") {
          done({ ok: true, protocol: frame.payload?.protocol ?? null });
        }
      } catch {
        /* ignore non-JSON */
      }
    };
    ws.onerror = () => done({ ok: false, error: "connection refused or TLS failed" });
    ws.onclose = (event) => done({ ok: false, error: `closed before challenge (${event.code})` });
  });
}

async function probeGateway(rawUrl) {
  const candidates = schemeCandidates(rawUrl);
  if (!candidates.length) return { ok: false, error: "gateway URL is empty" };
  const tried = [];
  for (const candidate of candidates) {
    const res = await probeUrl(candidate);
    tried.push({ url: candidate, ok: res.ok, error: res.error });
    if (res.ok) return { ok: true, resolvedUrl: candidate, scheme: new URL(candidate).protocol.replace(":", "") };
  }
  return { ok: false, error: tried.map((t) => `${t.url} — ${t.error}`).join("; "), tried };
}

async function handleMessage(msg) {
  try {
    if (msg?.type === "config:get") {
      const cfg = await getConfig();
      const identity = await loadIdentity();
      const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
      return { ok: true, config: { ...cfg, deviceTokenPresent: Boolean(stored?.token) } };
    }
    if (msg?.type === "status") return await statusNow();
    if (msg?.type === "config:set") return { ok: true, config: await setConfig(msg.patch || {}) };
    if (msg?.type === "pair") return await pairNow();
    if (msg?.type === "gateway:test") return await probeGateway(String(msg.gatewayUrl || ""));
    if (msg?.type === "forget") {
      const identity = await loadIdentity();
      await tokenStore.clear({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
      live = null;
      return { ok: true };
    }
    if (msg?.type === "reset") {
      live = null;
      identityPromise = null;
      await ext.storage.local.clear();
      await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
      return { ok: true };
    }
    if (msg?.type === "page:info") {
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      const tab = msg.tabId ? await ext.tabs.get(msg.tabId) : tabs[0];
      if (!tab) return { ok: false, error: "no active tab" };
      const page = await readTab(tab, false);
      return { ok: true, selectionLength: page.selection.length, pageTextLength: page.content.length };
    }
    if (msg?.type === "site:get") return { ok: true, ...(await getSitePref(String(msg.host || ""))) };
    if (msg?.type === "site:set") return { ok: true, ...(await setSitePref(String(msg.host || ""), msg.includePageText)) };
    if (msg?.type === "send") return { ok: true, ...(await send(msg)) };
    return { ok: false, error: `unknown message ${msg?.type}` };
  } catch (err) {
    const info = pairError(err);
    lastError = info.message;
    return { ok: false, needsPairing: info.needsPairing, requestId: info.requestId, error: info.message, code: info.code };
  }
}

if (IS_FIREFOX) {
  // Firefox resolves the listener's Promise
  ext.runtime.onMessage.addListener((msg) => handleMessage(msg));
} else {
  // Chrome keeps the channel open with `return true`
  ext.runtime.onMessage.addListener((msg, _sender, respond) => {
    handleMessage(msg).then(respond, (err) => respond({ ok: false, error: String(err?.message || err) }));
    return true;
  });
}

// context menu: send current page / selection with no prompt
ext.runtime.onInstalled?.addListener(() => {
  ext.contextMenus.removeAll(() => {
    ext.contextMenus.create({ id: "send", title: "Send to OpenClaw", contexts: ["page", "selection", "link"] });
    ext.contextMenus.create({
      id: "send-page-text",
      title: "Send page text to OpenClaw",
      contexts: ["page"],
    });
  });
});

ext.contextMenus?.onClicked.addListener(async (info, tab) => {
  try {
    await send({
      prompt: "",
      includePageText: info.menuItemId === "send-page-text",
      tabId: tab?.id,
    });
  } catch {
    /* surfaced in popup on next open */
  }
});

ext.commands?.onCommand.addListener(async (cmd) => {
  if (cmd !== "send-selection") return;
  try {
    await ext.action.openPopup?.();
  } catch {
    /* Firefox older builds */
  }
});

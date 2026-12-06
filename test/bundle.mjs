// Runs the *built* background bundle with browser shims, against a real gateway.
// usage: node test/bundle.mjs <wrong|right|device>
// Minimal in-memory IndexedDB: enough for the identity store the extension uses.
function makeRequest() {
  return { onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null, result: null };
}
const stores = new Map();
globalThis.indexedDB = {
  open(name, version) {
    const req = makeRequest();
    setTimeout(() => {
      const db = {
        objectStoreNames: { contains: (n) => stores.has(n) },
        createObjectStore: (n) => (stores.set(n, new Map()), {}),
        transaction: (n) => {
          if (!stores.has(n)) stores.set(n, new Map());
          const data = stores.get(n);
          const tx = { oncomplete: null, onerror: null };
          tx.objectStore = () => ({
            get: (k) => {
              const r = makeRequest();
              setTimeout(() => {
                r.result = data.get(k);
                r.onsuccess?.();
              }, 0);
              return r;
            },
            put: (v, k) => {
              data.set(k, v);
              return makeRequest();
            },
            delete: (k) => {
              data.delete(k);
              return makeRequest();
            },
          });
          setTimeout(() => tx.oncomplete?.(), 0);
          return tx;
        },
        close() {},
      };
      req.result = db;
      req.onupgradeneeded?.();
      req.onsuccess?.();
    }, 0);
    return req;
  },
  deleteDatabase(name) {
    const req = makeRequest();
    stores.clear();
    setTimeout(() => req.onsuccess?.(), 0);
    return req;
  },
};

import WSNode from "ws";

// the ws package speaks the same event surface our bundle uses
const DebugWS = class extends WSNode {
  constructor(url, opts) {
    super(url, opts);
    console.log("[ws] connect", url);
    this.on("open", () => console.log("[ws] open"));
    this.on("close", (c, r) => console.log("[ws] close", c, String(r)));
    this.on("error", (e) => console.log("[ws] error", e?.message));
  }
};
globalThis.WebSocket = DebugWS;

const mode = process.argv[2] || "right";        // wrong | right
const payloadMode = process.argv[3] || "selection"; // selection | none
const includePageText = process.argv[4] === "text";

const mem = new Map();
const storage = {
  async get(key) {
    if (typeof key === "string") return mem.has(key) ? { [key]: mem.get(key) } : {};
    const out = {};
    for (const k of key || []) if (mem.has(k)) out[k] = mem.get(k);
    return out;
  },
  async set(obj) {
    for (const [k, v] of Object.entries(obj)) mem.set(k, v);
  },
  async remove(key) {
    for (const k of [].concat(key)) mem.delete(k);
  },
  async clear() {
    mem.clear();
  },
};

let handler = null;
globalThis.browser = {
  runtime: {
    getURL: () => "moz-extension://d27b196f-9863-4008-80bf-15f77374db2f/",
    getBrowserInfo: async () => ({ name: "Firefox" }),
    onMessage: { addListener: (fn) => (handler = fn) },
    onInstalled: { addListener: () => {} },
  },
  storage: { local: storage },
  tabs: { query: async () => [{ id: 1, url: "https://example.com/article", title: "Example" }], get: async () => ({ id: 1, url: "https://example.com/article", title: "Example" }) },
  contextMenus: { removeAll: (cb) => cb?.(), create: () => {}, onClicked: { addListener: () => {} } },
  commands: { onCommand: { addListener: () => {} } },
  scripting: {
    executeScript: async () =>
      payloadMode === "selection"
        ? [{ result: { selection: "SELECTED-TEXT-MARKER", content: "" } }]
        : [{ result: { selection: "", content: "PAGE-TEXT-MARKER body" } }],
  },
  action: {},
};

await import("../dist/firefox/background.js");
if (!handler) throw new Error("no message handler registered");

const call = (msg) => handler(msg);

const TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN;
const wrong = "0".repeat(64);

await call({ type: "config:set", patch: { gatewayUrl: "ws://127.0.0.1:18789", token: mode === "wrong" ? wrong : TOKEN } });

const started = Date.now();
const pair = await call({ type: "pair" });
console.log("pair:", JSON.stringify(pair), `${Date.now() - started}ms`);

const st = await call({ type: "status" });
console.log("status:", JSON.stringify(st));

if (pair.ok) {
  const res = await call({
    type: "send",
    prompt: "PROMPT-MARKER",
    includePageText,
    ignoreSelection: false,
    tabId: 1,
  });
  console.log("send:", JSON.stringify(res).slice(0, 300));
}

process.exit(0);

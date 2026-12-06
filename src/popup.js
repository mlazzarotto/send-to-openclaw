const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let tab = null;
let host = "";
let state = { selectionLength: 0, pageTextLength: 0, ignoreSelection: false, pageText: false };

function setStatus(text, isError) {
  const el = $("status");
  el.textContent = text || "";
  el.classList.toggle("err", Boolean(isError));
}

function setSentStatus(openUrl) {
  const el = $("status");
  el.textContent = "";
  el.classList.remove("err");
  if (!openUrl) return setStatus("Sent");
  const link = document.createElement("a");
  link.href = openUrl;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = "Sent - open chat";
  link.className = "sent-link";
  el.append(link);
}

function showPair(requestId) {
  $("pair").hidden = !requestId;
  if (requestId) $("reqid").textContent = requestId;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function humanSize(chars) {
  return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : String(chars);
}

function chip({ label, selected = false, trailing = null, onClick }) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "chip" + (selected ? " selected" : "");
  const text = document.createElement("span");
  text.className = "label";
  text.textContent = label;
  el.append(text);
  if (trailing) {
    const x = document.createElement("span");
    x.className = "trailing";
    x.textContent = trailing;
    x.setAttribute("role", "button");
    el.append(x);
  }
  el.addEventListener("click", onClick);
  return el;
}

function renderChips() {
  const wrap = $("chips");
  wrap.textContent = "";

  const hasSelection = state.selectionLength > 0 && !state.ignoreSelection;
  if (hasSelection) {
    wrap.append(
      chip({
        label: `Selection - ${humanSize(state.selectionLength)}`,
        selected: true,
        trailing: "×",
        onClick: async () => {
          state.ignoreSelection = true;
          await persistSite();
          renderChips();
        },
      }),
    );
  }

  if (state.pageText) {
    wrap.append(
      chip({
        label: `Page text${state.pageTextLength ? " - " + humanSize(state.pageTextLength) : ""}`,
        selected: true,
        trailing: "×",
        onClick: async () => {
          state.pageText = false;
          await persistSite();
          renderChips();
        },
      }),
    );
  } else {
    wrap.append(
      chip({
        label: "+ Page text",
        onClick: async () => {
          state.pageText = true;
          await persistSite();
          renderChips();
        },
      }),
    );
  }

  const note = $("chipNote");
  if (state.pageText && host) {
    note.hidden = false;
    note.textContent = `Page text stays on for this site (${host})`;
  } else if (state.ignoreSelection && state.selectionLength > 0) {
    note.hidden = false;
    note.textContent = "Selection ignored - sending URL and title only";
  } else {
    note.hidden = true;
    note.textContent = "";
  }
}

async function persistSite() {
  if (!host) return;
  await ext.runtime.sendMessage({ type: "site:set", host, includePageText: state.pageText });
}

async function loadPageInfo() {
  const info = await ext.runtime.sendMessage({ type: "page:info", tabId: tab?.id });
  if (info?.ok) {
    state.selectionLength = info.selectionLength || 0;
    state.pageTextLength = info.pageTextLength || 0;
  }
}

async function init() {
  const [active] = await ext.tabs.query({ active: true, currentWindow: true });
  tab = active;
  const url = active?.url || "";
  host = hostOf(url);
  $("page").textContent = active?.title || url || "—";
  $("page").title = url;

  const st = await ext.runtime.sendMessage({ type: "status" });
  const ready = Boolean(st?.ok && st?.gatewayUrl && st?.paired);
  $("setup").hidden = ready;
  $("send").disabled = !ready;
  if (!ready) {
    setStatus(st?.gatewayUrl ? `Pairing needed (${st?.clientId || "?"})` : "Gateway not configured", true);
  } else {
    setStatus("");
  }

  const pref = await ext.runtime.sendMessage({ type: "site:get", host });
  state.pageText = Boolean(pref?.includePageText);

  await loadPageInfo();
  renderChips();
}

async function recheck() {
  setStatus("Checking…");
  const res = await ext.runtime.sendMessage({ type: "pair" });
  if (res?.ok) {
    await init();
  } else if (res?.needsPairing) {
    setStatus("Approval required", true);
    showPair(res.requestId || "(no id returned)");
  } else {
    setStatus(res?.error || "Not connected", true);
  }
}

$("opts").addEventListener("click", () => ext.runtime.openOptionsPage());
$("openSetup").addEventListener("click", () => ext.runtime.openOptionsPage());
$("recheck").addEventListener("click", recheck);

$("send").addEventListener("click", async () => {
  const btn = $("send");
  btn.disabled = true;
  setStatus("Sending…");
  showPair(null);
  try {
    const res = await ext.runtime.sendMessage({
      type: "send",
      prompt: $("prompt").value,
      includePageText: state.pageText,
      ignoreSelection: state.ignoreSelection,
      tabId: tab?.id,
    });
    if (res?.ok) {
      setSentStatus(res.openUrl);
      $("prompt").value = "";
    } else if (res?.needsPairing) {
      setStatus("Approval required", true);
      showPair(res.requestId || "(no id returned)");
    } else if (/origin not allowed/i.test(String(res?.error))) {
      setStatus("Blocked by origin policy - see settings, step 3", true);
    } else {
      setStatus(res?.error || "Unknown error", true);
    }
  } catch (err) {
    setStatus(String(err?.message || err), true);
  } finally {
    btn.disabled = false;
  }
});

$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("reqid").textContent);
    setStatus("id copied");
  } catch {
    setStatus("copy it manually", true);
  }
});

init();

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let tab = null;

function setStatus(text, isError) {
  const el = $("status");
  el.textContent = text || "";
  el.classList.toggle("err", Boolean(isError));
}

function showPair(requestId) {
  $("pair").hidden = !requestId;
  if (requestId) $("reqid").textContent = requestId;
}

async function init() {
  const [active] = await ext.tabs.query({ active: true, currentWindow: true });
  tab = active;
  const url = active?.url || "";
  $("page").textContent = active?.title || url || "—";
  $("page").title = url;

  const st = await ext.runtime.sendMessage({ type: "status" });
  const ready = Boolean(st?.ok && st?.gatewayUrl && st?.paired);
  $("setup").hidden = ready;
  $("send").disabled = !ready;
  if (!ready) {
    setStatus(st?.gatewayUrl ? `Pairing needed (${st?.clientId || "?"})` : "Gateway not configured", true);
  } else {
    setStatus("Ready");
  }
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
      selectionOnly: $("sel").checked,
      tabId: tab?.id,
    });
    if (res?.ok) {
      setStatus(`Sent${res.sessionKey ? " · " + res.sessionKey : ""}`);
      $("prompt").value = "";
    } else if (res?.needsPairing) {
      setStatus("Approval required", true);
      showPair(res.requestId || "(no id returned)");
    } else if (/origin not allowed/i.test(String(res?.error))) {
      setStatus("Blocked by origin policy — see settings, step 3", true);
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

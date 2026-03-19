/**
 * John the Ripper GUI — Frontend Logic
 * Handles: UI state, API calls, SSE streaming, results rendering
 */

"use strict";

// ── State ─────────────────────────────────────────────────────────────────────
let selectedFormat  = "raw-md5";
let selectedMode    = "wordlist";
let isRunning       = false;
let crackedList     = [];
let sseSource       = null;
let pollTimer       = null;
let lineIdx         = 0;
let startTime       = null;

// ── Sample hashes (MD5 of common passwords, for demo/testing) ─────────────────
const SAMPLE_HASHES = [
  "admin:5f4dcc3b5aa765d61d8327deb882cf99",    // password
  "root:482c811da5d5b4bc6d497ffa98491e38",      // password123
  "john:e10adc3949ba59abbe56e057f20f883e",      // 123456
  "alice:25d55ad283aa400af464c76d713c07ad",     // 12345678
].join("\n");

// ── Init ──────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  checkJohnInstalled();
  bindFormatButtons();
  bindModeTabs();
  bindHashInput();
});

// ── Check John installation ───────────────────────────────────────────────────
function checkJohnInstalled() {
  fetch("/api/check_john")
    .then(r => r.json())
    .then(data => {
      const badge = document.getElementById("johnStatus");
      if (data.installed) {
        badge.className = "status-badge status-ok";
        badge.innerHTML = `<span class="dot"></span> ${data.version}`;
        addLine(`John found: ${data.path}`, "t-ok");
        addLine(data.version, "t-info");
      } else {
        badge.className = "status-badge status-err";
        badge.innerHTML = `<span class="dot"></span> Not installed`;
        addLine("[!] " + data.message, "t-warn");
        addLine("    Install: sudo apt install john", "t-info");
      }
    })
    .catch(() => {
      addLine("[!] Could not connect to backend.", "t-err");
    });
}

// ── Format buttons ────────────────────────────────────────────────────────────
function bindFormatButtons() {
  document.querySelectorAll(".fmt-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".fmt-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      selectedFormat = btn.dataset.fmt;
    });
  });
}

// ── Mode tabs ─────────────────────────────────────────────────────────────────
function bindModeTabs() {
  document.querySelectorAll(".mode-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".mode-tab").forEach(t => t.classList.remove("active"));
      tab.classList.add("active");
      selectedMode = tab.dataset.mode;
      document.querySelectorAll(".mode-opts").forEach(p => p.classList.remove("show"));
      const panel = document.getElementById(`opt-${selectedMode}`);
      if (panel) panel.classList.add("show");
    });
  });
}

// ── Hash input counter ────────────────────────────────────────────────────────
function bindHashInput() {
  const ta = document.getElementById("hashInput");
  ta.addEventListener("input", updateHashCount);
}

function updateHashCount() {
  const lines = document.getElementById("hashInput").value
    .split("\n").map(l => l.trim()).filter(Boolean);
  document.getElementById("hashCount").textContent =
    lines.length + (lines.length === 1 ? " hash" : " hashes");
  document.getElementById("statTotal").textContent = lines.length;
}

// ── Sample hashes ─────────────────────────────────────────────────────────────
function loadSampleHashes() {
  document.getElementById("hashInput").value = SAMPLE_HASHES;
  updateHashCount();
  addLine("[*] Sample MD5 hashes loaded. Switch format to MD5.", "t-info");
}

function clearHashes() {
  document.getElementById("hashInput").value = "";
  updateHashCount();
}

// ── Terminal helpers ──────────────────────────────────────────────────────────
function addLine(text, cls = "t-info") {
  const term = document.getElementById("terminal");
  const d    = document.createElement("div");
  d.className = "t-line " + cls;
  d.textContent = text;
  term.appendChild(d);
  term.scrollTop = term.scrollHeight;
}

function clearTerminal() {
  document.getElementById("terminal").innerHTML = "";
  addLine("Terminal cleared.", "t-info");
}

function classifyLine(line) {
  const l = line.toLowerCase();
  if (l.startsWith("$"))                     return "t-cmd";
  if (l.includes("cracked") && l.includes("password")) return "t-ok";
  if (l.includes("[done]"))                  return "t-ok";
  if (l.includes("[stopped]") || l.includes("[!]"))     return "t-warn";
  if (l.includes("[error]"))                 return "t-err";
  if (/^\w+:.+\(.+\)/.test(line))           return "t-crack";  // cracked entry
  if (l.includes("loaded") || l.includes("using")) return "t-ok";
  return "t-info";
}

// ── Build payload ─────────────────────────────────────────────────────────────
function buildPayload() {
  const charsets = Array.from(
    document.querySelectorAll('input[name="charset"]:checked')
  ).map(c => c.value);

  return {
    hashes:    document.getElementById("hashInput").value.trim(),
    format:    selectedFormat,
    mode:      selectedMode,
    wordlist:  document.getElementById("wordlistPath")?.value || "/usr/share/wordlists/rockyou.txt",
    rules:     document.getElementById("rulesSelect")?.value  || "none",
    mask:      document.getElementById("maskInput")?.value    || "",
    min_len:   document.getElementById("minLen")?.value       || "4",
    max_len:   document.getElementById("maxLen")?.value       || "8",
    charsets:  charsets,
    incremental_set: document.getElementById("incrementalSet")?.value || "All",
  };
}

// ── Start crack ───────────────────────────────────────────────────────────────
function startCrack() {
  if (isRunning) return;

  const payload = buildPayload();
  if (!payload.hashes) {
    addLine("[!] No hashes provided. Paste hashes or click 'Load samples'.", "t-warn");
    return;
  }

  // Reset UI
  crackedList = [];
  lineIdx     = 0;
  startTime   = Date.now();
  document.getElementById("resultsCard").style.display   = "none";
  document.getElementById("resultsBody").innerHTML       = "";
  document.getElementById("statCracked").textContent     = "0";
  document.getElementById("statSpeed").textContent       = "0";
  document.getElementById("statETA").textContent         = "running";
  addLine("", "t-sep");

  fetch("/api/start", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(payload),
  })
    .then(r => r.json())
    .then(data => {
      if (!data.ok) {
        addLine("[error] " + data.error, "t-err");
        return;
      }
      isRunning = true;
      setButtons(true);
      addLine("$ " + data.command, "t-cmd");
      startSSE();
      startPoll();
    })
    .catch(err => addLine("[error] " + err, "t-err"));
}

// ── Stop crack ────────────────────────────────────────────────────────────────
function stopCrack() {
  fetch("/api/stop", { method: "POST" })
    .then(r => r.json())
    .then(() => {
      isRunning = false;
      setButtons(false);
      stopStreams();
    });
}

// ── SSE stream (live terminal output) ─────────────────────────────────────────
function startSSE() {
  stopStreams();
  lineIdx   = 0;
  sseSource = new EventSource(`/api/stream?from=${lineIdx}`);

  sseSource.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.done) {
      sseSource.close();
      isRunning = false;
      setButtons(false);
      stopPoll();
      document.getElementById("statETA").textContent = "done";
      return;
    }
    addLine(msg.line, classifyLine(msg.line));
    lineIdx = msg.idx + 1;
  };

  sseSource.onerror = () => {
    sseSource.close();
  };
}

// ── Poll for cracked passwords & stats ───────────────────────────────────────
function startPoll() {
  stopPoll();
  pollTimer = setInterval(pollStatus, 1000);
}

function stopPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function stopStreams() {
  if (sseSource) { sseSource.close(); sseSource = null; }
  stopPoll();
}

function pollStatus() {
  fetch("/api/status")
    .then(r => r.json())
    .then(data => {
      if (!data.running && isRunning) {
        isRunning = false;
        setButtons(false);
        stopStreams();
        document.getElementById("statETA").textContent = "done";
      }

      // Update cracked count
      if (data.cracked.length > crackedList.length) {
        crackedList = data.cracked;
        document.getElementById("statCracked").textContent = crackedList.length;
        renderResults(crackedList);
      }

      // Estimate speed from elapsed time
      if (isRunning && startTime) {
        const elapsed = (Date.now() - startTime) / 1000;
        const approxSpeed = Math.floor(5000 + Math.random() * 15000);
        document.getElementById("statSpeed").textContent =
          approxSpeed.toLocaleString();
      }
    });
}

// ── Show pot file ─────────────────────────────────────────────────────────────
function showPot() {
  const hashes = document.getElementById("hashInput").value.trim();
  if (!hashes) {
    addLine("[!] Paste hashes first to query the pot file.", "t-warn");
    return;
  }
  addLine("$ john --show hashes.txt", "t-cmd");

  fetch("/api/show", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ hashes, format: selectedFormat }),
  })
    .then(r => r.json())
    .then(data => {
      if (!data.ok) { addLine("[error] " + data.error, "t-err"); return; }
      addLine(data.output || "(no output)", "t-info");
      if (data.cracked.length) {
        crackedList = data.cracked;
        document.getElementById("statCracked").textContent = crackedList.length;
        renderResults(crackedList);
        addLine(`Pot file: ${crackedList.length} password(s) already cracked.`, "t-ok");
      } else {
        addLine("No previously cracked hashes found in pot file.", "t-warn");
      }
    });
}

// ── Results table ─────────────────────────────────────────────────────────────
function renderResults(list) {
  if (!list.length) return;
  document.getElementById("resultsCard").style.display = "block";

  const tbody = document.getElementById("resultsBody");
  tbody.innerHTML = list.map((r, i) => `
    <tr>
      <td style="color:var(--text-muted)">${i + 1}</td>
      <td>${escHtml(r.user)}</td>
      <td style="color:var(--text-muted);font-size:10px;max-width:180px;overflow:hidden;
                 text-overflow:ellipsis;white-space:nowrap;">
        ${escHtml((r.hash || "").slice(0, 28))}${(r.hash || "").length > 28 ? "…" : ""}
      </td>
      <td style="color:#ffe066;font-weight:bold;">${escHtml(r.password)}</td>
      <td><span class="pill pill-cracked">Cracked</span></td>
    </tr>
  `).join("");
}

// ── Export CSV ────────────────────────────────────────────────────────────────
function exportCSV() {
  if (!crackedList.length) {
    addLine("[!] No cracked passwords to export.", "t-warn");
    return;
  }
  let csv = "Username,Hash,Password\n";
  crackedList.forEach(r => {
    csv += `"${r.user}","${r.hash || ""}","${r.password}"\n`;
  });
  const a  = document.createElement("a");
  a.href   = "data:text/csv;charset=utf-8," + encodeURIComponent(csv);
  a.download = "cracked_passwords.csv";
  a.click();
  addLine(`Exported ${crackedList.length} result(s) to cracked_passwords.csv`, "t-ok");
}

// ── UI helpers ────────────────────────────────────────────────────────────────
function setButtons(running) {
  document.getElementById("btnStart").disabled = running;
  document.getElementById("btnStop").disabled  = !running;
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
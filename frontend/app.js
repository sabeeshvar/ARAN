/**
 * ARAN Control-Room & Sensor History Frontend Controller
 * - Polls /api/health, /api/latest, /api/readings, /api/alerts, /api/model-info, /api/system-info
 * - Supports Demo Mode (/api/demo), 5-second offline detection, live SVG trend chart,
 *   multi-view console navigation, Web Audio buzzer with user-gesture unlock, and /history.
 */
"use strict";

const API = "/api";
const isHistoryPage = document.body.dataset.page === "history";
const NODE_OFFLINE_SEC = 5;
const CLOUD_OFFLINE_SEC = 10;
const CLOUD_DEVICE_STORAGE_KEY = "aran-cloud-device";
const THRESHOLDS = { soil: 70, rain: 50, tilt: 5, turb: 60 };
const chartColors = { soil: "#58a77b", rain: "#72a8cf", turb: "#998ac1" };

// Shared application state
let historyChart = null;
let alertMuted = localStorage.getItem("aran-alert-muted") === "true";
let demoMode = false;
let cloudMode = false;
let cloudClient = null;
let cloudChannel = null;
let cloudLatestRows = [];
let selectedCloudDevice = localStorage.getItem(CLOUD_DEVICE_STORAGE_KEY) || null;
let cloudLatestReading = null;
let cloudReadings = [];
let cloudAlerts = [];
let cloudOnline = false;
let demoStep = 0;
let demoHistory = [];
let demoAlerts = [];
let previousDangerKey = null;
let modelInfoCache = null;
let systemInfoCache = null;
let latestReadingCache = null;
let recentReadingsCache = [];
let alertsCache = [];
let activeView = "overview";
let lampTestTimer = null;
let isLampTesting = false;
let bootPulseUntil = 0;
let wiresLive = false;
let wireAnimationHandle = null;
let sharedAudioCtx = null;
let audioUnlocked = false;
let runtimeApiKey = "";

/* ==========================================================================
   UTILITY HELPERS
   ========================================================================== */

function localTime(value) {
  return new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatClock(value) {
  return new Date(value).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(Number(seconds))) return "--";
  const s = Math.max(0, Math.floor(Number(seconds)));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return "--";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

async function fetchJSON(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Request failed (${response.status}): ${detail}`);
  }
  return response.json();
}

/* ==========================================================================
   THEME & AUDIO MANAGEMENT
   ========================================================================== */

function applyTheme() {
  const theme = localStorage.getItem("aran-theme") || "light";
  document.documentElement.dataset.theme = theme;
  const crBtn = document.getElementById("theme-toggle-cr");
  if (crBtn) crBtn.textContent = theme === "dark" ? "☾" : "☀";
  const histBtn = document.getElementById("theme-toggle");
  if (histBtn) histBtn.textContent = theme === "dark" ? "☀" : "☾";
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("aran-theme", next);
  applyTheme();
  if (historyChart) {
    const dark = next === "dark";
    historyChart.options.scales.x.ticks.color = dark ? "#b6c4bc" : "#56615b";
    historyChart.options.scales.y.ticks.color = dark ? "#b6c4bc" : "#56615b";
    historyChart.options.scales.x.grid.color = dark ? "#324038" : "#dce3dc";
    historyChart.options.scales.y.grid.color = dark ? "#324038" : "#dce3dc";
    historyChart.update("none");
  }
}

function setupAudioUnlock() {
  const unlock = () => {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === "suspended") {
      sharedAudioCtx.resume().catch(() => {});
    }
    audioUnlocked = true;
    const stateEl = document.getElementById("sys-audio-state");
    if (stateEl) stateEl.textContent = "AUDIO READY";
  };
  document.addEventListener("pointerdown", unlock, { once: true });
  document.addEventListener("keydown", unlock, { once: true });
}

function playAlertTone() {
  if (alertMuted || !audioUnlocked || !sharedAudioCtx) return;
  try {
    if (sharedAudioCtx.state === "suspended") return;
    const now = sharedAudioCtx.currentTime;
    const oscillator = sharedAudioCtx.createOscillator();
    const gain = sharedAudioCtx.createGain();
    oscillator.type = "square";
    oscillator.frequency.setValueAtTime(820, now);
    oscillator.frequency.setValueAtTime(620, now + 0.14);
    gain.gain.setValueAtTime(0.055, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
    oscillator.connect(gain);
    gain.connect(sharedAudioCtx.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.36);
  } catch (error) {
    console.warn("Alert buzzer playback skipped:", error);
  }
}

/* ==========================================================================
   GAUGES, BARS, AND STATUS INDICATORS
   ========================================================================== */

function setTag(id, text, variant) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.className = `cr-tag cr-tag-${variant}`;
}

function setMiniGauge(name, value, max, unit, stateMode) {
  const card = document.getElementById(`gauge-card-${name}`);
  const valEl = document.getElementById(`gauge-${name}-val`);
  const needleEl = document.getElementById(`needle-${name}`);
  if (!valEl || !needleEl) return;

  if (card) card.classList.toggle("is-offline", stateMode === "offline");

  if (stateMode === "waiting" || value === null || value === undefined) {
    valEl.textContent = "NO DATA";
    needleEl.setAttribute("transform", "rotate(-120 55 50)");
    return;
  }

  const ratio = Math.min(1, Math.max(0, Number(value) / max));
  const angle = -120 + ratio * 240;
  const formatted = name === "tilt" ? Number(value).toFixed(1) : Number(value).toFixed(1);
  valEl.textContent = `${formatted}${unit}`;
  needleEl.setAttribute("transform", `rotate(${angle.toFixed(1)} 55 50)`);
}

function setLedBar(containerId, countLit, mode) {
  const bar = document.getElementById(containerId);
  if (!bar) return;
  const segments = bar.querySelectorAll("span");
  segments.forEach((seg, idx) => {
    seg.className = "";
    if (idx < countLit) {
      if (mode === "signal") {
        seg.classList.add(idx < 4 ? "lit-red" : idx < 8 ? "lit-amber" : "lit-green");
      } else {
        seg.classList.add(idx >= 9 ? "lit-amber" : "lit-green");
      }
    }
  });
}

function setRiskGauge(reading, nodeState) {
  const panel = document.getElementById("panel-risk");
  const badge = document.getElementById("risk-badge");
  const confText = document.getElementById("risk-conf-text");
  const needle = document.getElementById("risk-needle");
  const devTag = document.getElementById("risk-device-tag");
  if (!badge || !confText || !needle) return;

  panel?.classList.remove("danger-blink");

  if (nodeState === "waiting" || !reading) {
    badge.textContent = "WAITING";
    badge.className = "cr-risk-pill state-waiting";
    confText.textContent = "NO DATA";
    needle.setAttribute("transform", "rotate(-85 110 116)");
    if (devTag) devTag.textContent = "NO DATA";
    return;
  }

  if (nodeState === "offline") {
    badge.textContent = "NODE OFFLINE";
    badge.className = "cr-risk-pill state-offline";
    confText.textContent = "STALE >5s";
    needle.setAttribute("transform", "rotate(-85 110 116)");
    if (devTag) devTag.textContent = reading.device_id;
    return;
  }

  const label = String(reading.risk_label || "NORMAL").toUpperCase();
  const angle = label === "DANGER" ? 54 : label === "WATCH" ? 0 : -54;
  badge.textContent = label;
  badge.className = `cr-risk-pill state-${label.toLowerCase()}`;
  confText.textContent = `${Math.round(Number(reading.confidence) * 100)}% CONF`;
  needle.setAttribute("transform", `rotate(${angle} 110 116)`);
  if (devTag) devTag.textContent = reading.device_id;
  if (label === "DANGER") panel?.classList.add("danger-blink");
}

function computeSampleRate(readings) {
  if (!Array.isArray(readings) || readings.length < 2) return "--";
  const sorted = [...readings].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  const newest = new Date(sorted[0].timestamp).getTime();
  const oldest = new Date(sorted[sorted.length - 1].timestamp).getTime();
  const elapsedSec = (newest - oldest) / 1000;
  if (elapsedSec <= 0) return "--";
  const hz = (sorted.length - 1) / elapsedSec;
  return `${Math.min(20, Math.max(0.05, hz)).toFixed(1)} Hz`;
}

/* ==========================================================================
   TOPOLOGY DIAGRAM, WIRES, AND LIVE 60-READING TREND CHART
   ========================================================================== */

function renderTopologyNodes(reading, nodeState) {
  const stage = document.getElementById("topology-stage");
  const topoTag = document.getElementById("topo-state-tag");
  const hubDev = document.getElementById("hub-device-id");
  const txLed = document.getElementById("hub-led-tx");
  const mlLed = document.getElementById("hub-led-ml");

  const isOnline = nodeState === "online";
  const isOffline = nodeState === "offline";
  wiresLive = isOnline || Date.now() < bootPulseUntil;
  stage?.classList.toggle("is-live", wiresLive);

  if (nodeState === "waiting" || !reading) {
    if (topoTag) topoTag.textContent = "WAITING FOR LINK";
    if (hubDev) hubDev.textContent = "WAITING";
    txLed?.classList.remove("on");
    mlLed?.classList.remove("on");
    ["tilt", "soil", "rain", "turb"].forEach((key) => {
      const card = document.getElementById(`node-${key}`);
      const valEl = document.getElementById(`node-${key}-val`);
      const stEl = document.getElementById(`node-${key}-state`);
      const ledEl = document.getElementById(`led-node-${key}`);
      card?.classList.remove("is-offline");
      if (valEl) {
        valEl.textContent = "NO DATA";
        valEl.classList.add("is-waiting");
      }
      if (stEl) stEl.textContent = "WAITING";
      if (ledEl) ledEl.classList.remove("on", "alert-hot");
    });
    return;
  }

  if (topoTag) {
    topoTag.textContent = isOnline ? `ONLINE · ${reading.device_id}` : `NODE OFFLINE · ${reading.device_id}`;
  }
  if (hubDev) hubDev.textContent = reading.device_id;
  txLed?.classList.toggle("on", isOnline);
  mlLed?.classList.toggle("on", isOnline);

  const items = [
    ["tilt", `${Number(reading.tilt).toFixed(1)}°`, reading.tilt >= THRESHOLDS.tilt],
    ["soil", `${Number(reading.soil).toFixed(1)}%`, reading.soil >= THRESHOLDS.soil],
    ["rain", `${Number(reading.rain).toFixed(1)}%`, reading.rain >= THRESHOLDS.rain],
    ["turb", `${Number(reading.turb).toFixed(1)}%`, reading.turb >= THRESHOLDS.turb],
  ];
  items.forEach(([key, text, hot]) => {
    const card = document.getElementById(`node-${key}`);
    const valEl = document.getElementById(`node-${key}-val`);
    const stEl = document.getElementById(`node-${key}-state`);
    const ledEl = document.getElementById(`led-node-${key}`);
    card?.classList.toggle("is-offline", isOffline);
    if (valEl) {
      valEl.textContent = text;
      valEl.classList.remove("is-waiting");
    }
    if (stEl) stEl.textContent = isOffline ? "OFFLINE" : hot ? "HIGH" : "NOMINAL";
    if (ledEl) {
      ledEl.classList.toggle("on", isOnline || isLampTesting);
      ledEl.classList.toggle("alert-hot", (isOnline && hot) || isLampTesting);
    }
  });
}

function renderTrendChart(readings) {
  const gridGroup = document.getElementById("trend-grid");
  const threshGroup = document.getElementById("trend-thresholds");
  const pathsGroup = document.getElementById("trend-paths");
  const emptyMsg = document.getElementById("trend-empty-msg");
  if (!gridGroup || !threshGroup || !pathsGroup) return;

  const W = 640;
  const H = 132;
  const padL = 28;
  const padR = 34;
  const padT = 8;
  const padB = 10;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const yFor = (val) => padT + plotH * (1 - Math.min(100, Math.max(0, val)) / 100);

  // Grid lines (0, 25, 50, 75, 100)
  gridGroup.innerHTML = [0, 25, 50, 75, 100].map((v) => {
    const y = yFor(v).toFixed(1);
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(110,95,70,0.22)" stroke-width="1"/>
      <text x="${padL - 4}" y="${Number(y) + 3}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="9.5" fill="#4f4639">${v}</text>
    `;
  }).join("");

  // Threshold dashed lines at 70 (soil), 60 (turb), 50 (rain), 5 (tilt)
  const thresholdDefs = [
    { val: 70, color: "#268f5c", label: "70" },
    { val: 60, color: "#764fb0", label: "60" },
    { val: 50, color: "#2573b3", label: "50" },
    { val: 5, color: "#d4761c", label: "5°" },
  ];
  threshGroup.innerHTML = thresholdDefs.map(({ val, color, label }) => {
    const y = yFor(val).toFixed(1);
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${color}" stroke-width="1.2" stroke-dasharray="4 3" opacity="0.8"/>
      <text x="${W - padR + 4}" y="${Number(y) + 3}" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="700" fill="${color}">${label}</text>
    `;
  }).join("");

  if (!Array.isArray(readings) || readings.length === 0) {
    pathsGroup.innerHTML = "";
    if (emptyMsg) emptyMsg.classList.remove("hidden");
    return;
  }

  if (emptyMsg) emptyMsg.classList.add("hidden");
  const ordered = [...readings]
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
    .slice(-60);

  const count = ordered.length;
  const xFor = (idx) =>
    count === 1 ? padL + plotW : padL + (idx / (count - 1)) * plotW;

  const series = [
    { key: "soil", color: "#268f5c" },
    { key: "rain", color: "#2573b3" },
    { key: "turb", color: "#764fb0" },
    { key: "tilt", color: "#d4761c" },
  ];

  pathsGroup.innerHTML = series.map(({ key, color }) => {
    const pts = ordered
      .map((item, idx) => `${xFor(idx).toFixed(1)},${yFor(Number(item[key])).toFixed(1)}`)
      .join(" ");
    return `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts}"/>`;
  }).join("");
}

/* ==========================================================================
   METERS & TERMINAL (NO FAKE NUMBERS — "--" WHEN NOT SENT BY ESP32)
   ========================================================================== */

function renderMetersAndTerminal(reading, serverOnline, nodeState, latencyMs) {
  const rssiValEl = document.getElementById("rssi-meter-val");
  const netValEl = document.getElementById("net-meter-val");
  const rssiBar = document.getElementById("rssi-segments");
  const netBar = document.getElementById("net-segments");
  const termDot = document.getElementById("term-dot");

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };

  // Fields not sent by ESP32 always show "--" (never fabricated)
  setText("term-cpu", "--");
  setText("term-adc", "--");
  setText("term-i2c", "--");
  setText("term-uart", "--");

  if (!serverOnline) {
    if (rssiValEl) rssiValEl.textContent = "--";
    if (netValEl) netValEl.textContent = "OFFLINE";
    setLedBar("rssi-segments", 0, "signal");
    setLedBar("net-segments", 0, "network");
    if (termDot) termDot.className = "cr-terminal-dot offline";
    setText("term-ram", "--");
    setText("term-uptime", "--");
    setText("term-rssi", "--");
    setText("term-packet", "OFFLINE");
    return;
  }

  // Real API latency meter
  if (typeof latencyMs === "number") {
    if (netValEl) netValEl.textContent = `${latencyMs} ms`;
    const netLit = Math.max(2, Math.min(12, Math.round(12 - latencyMs / 45)));
    setLedBar("net-segments", netLit, "network");
    netBar?.setAttribute("aria-valuenow", String(netLit));
  } else {
    if (netValEl) netValEl.textContent = "--";
    setLedBar("net-segments", 0, "network");
  }

  if (!reading) {
    if (rssiValEl) rssiValEl.textContent = "--";
    setLedBar("rssi-segments", 0, "signal");
    if (termDot) termDot.className = "cr-terminal-dot";
    setText("term-ram", "--");
    setText("term-uptime", "--");
    setText("term-rssi", "--");
    setText("term-packet", "WAITING");
    return;
  }

  const isOnline = nodeState === "online";
  if (termDot) termDot.className = `cr-terminal-dot ${isOnline ? "online" : "offline"}`;

  // Real optional ESP32 fields: show "--" if ESP32 did not send them
  const ramText =
    reading.free_heap !== null && reading.free_heap !== undefined
      ? `${(Number(reading.free_heap) / 1024).toFixed(1)} KB`
      : "--";
  const uptimeText =
    reading.uptime_s !== null && reading.uptime_s !== undefined
      ? formatDuration(reading.uptime_s)
      : "--";
  const hasRssi = reading.rssi !== null && reading.rssi !== undefined;
  const rssiText = hasRssi ? `${reading.rssi} dBm` : "--";

  setText("term-ram", ramText);
  setText("term-uptime", uptimeText);
  setText("term-rssi", rssiText);
  setText("term-packet", formatClock(reading.timestamp));

  if (rssiValEl) rssiValEl.textContent = rssiText;
  if (hasRssi && isOnline) {
    // Map -100 dBm .. -30 dBm -> 1..12 LED bars
    const norm = Math.min(1, Math.max(0, (Number(reading.rssi) + 100) / 70));
    const lit = Math.max(1, Math.round(norm * 12));
    setLedBar("rssi-segments", lit, "signal");
    rssiBar?.setAttribute("aria-valuenow", String(reading.rssi));
  } else {
    setLedBar("rssi-segments", 0, "signal");
  }
}

/* ==========================================================================
   AI ENGINE PANEL & MODEL INFO MODAL
   ========================================================================== */

function renderAIEngine(reading, readings, nodeState) {
  const modelNameEl = document.getElementById("ai-model-name");
  const riskEl = document.getElementById("ai-risk");
  const confEl = document.getElementById("ai-confidence");
  const rateEl = document.getElementById("ai-rate");

  if (modelNameEl) {
    modelNameEl.textContent = modelInfoCache?.model_type || "--";
  }

  const pipeSteps = [1, 2, 3, 4].map((n) => document.getElementById(`pipe-${n}`));
  const probKeys = [
    ["NORMAL", "normal"],
    ["WATCH", "watch"],
    ["DANGER", "danger"],
  ];

  if (!reading) {
    if (riskEl) {
      riskEl.textContent = "WAITING";
      riskEl.className = "txt-waiting";
    }
    if (confEl) confEl.textContent = "--";
    if (rateEl) rateEl.textContent = "--";
    probKeys.forEach(([, cls]) => {
      const bar = document.getElementById(`prob-bar-${cls}`);
      const val = document.getElementById(`prob-val-${cls}`);
      if (bar) bar.style.width = "0%";
      if (val) val.textContent = "--";
    });
    pipeSteps.forEach((step) => step?.classList.remove("active", "danger-step"));
    return;
  }

  const label = String(reading.risk_label || "NORMAL").toUpperCase();
  if (riskEl) {
    riskEl.textContent = nodeState === "offline" ? "OFFLINE" : label;
    riskEl.className = nodeState === "offline" ? "txt-waiting" : `txt-${label.toLowerCase()}`;
  }
  if (confEl) confEl.textContent = `${(Number(reading.confidence) * 100).toFixed(1)}%`;
  if (rateEl) rateEl.textContent = computeSampleRate(readings);

  const probs = reading.probabilities || null;
  probKeys.forEach(([upper, cls]) => {
    const bar = document.getElementById(`prob-bar-${cls}`);
    const val = document.getElementById(`prob-val-${cls}`);
    if (!probs || typeof probs[upper] !== "number") {
      if (bar) bar.style.width = "0%";
      if (val) val.textContent = "--";
    } else {
      const pct = Math.min(100, Math.max(0, probs[upper] * 100));
      if (bar) bar.style.width = `${pct.toFixed(1)}%`;
      if (val) val.textContent = `${pct.toFixed(1)}%`;
    }
  });

  pipeSteps.forEach((step, idx) => {
    if (!step) return;
    step.classList.toggle("active", nodeState === "online");
    step.classList.toggle("danger-step", nodeState === "online" && idx === 3 && label === "DANGER");
  });
}

function renderConfusionMatrixHTML(info) {
  if (!info || !Array.isArray(info.confusion_matrix)) {
    return "<p>Confusion matrix unavailable.</p>";
  }
  const labels = info.confusion_labels || ["NORMAL", "WATCH", "DANGER"];
  const rowsHtml = info.confusion_matrix
    .map((row, rIdx) => `
      <tr>
        <th>${escapeHTML(labels[rIdx] || rIdx)}</th>
        ${row.map((cell) => `<td>${Number(cell)}</td>`).join("")}
      </tr>`)
    .join("");
  return `
    <div class="cr-table-wrap">
      <table class="cr-table">
        <thead>
          <tr><th>TRUE \\ PRED</th>${labels.map((l) => `<th>${escapeHTML(l)}</th>`).join("")}</tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>`;
}

function renderImportanceBarsHTML(info) {
  if (!info || !info.feature_importance) return "<p>Feature importance unavailable.</p>";
  const entries = Object.entries(info.feature_importance).sort((a, b) => b[1] - a[1]);
  return entries.map(([name, val]) => {
    const pct = Math.min(100, Math.max(0, Number(val) * 100));
    return `
      <div class="cr-prob-row">
        <span class="cr-prob-lbl">${escapeHTML(name.toUpperCase())}</span>
        <div class="cr-feat-track"><span class="fill-normal" style="width:${pct.toFixed(1)}%"></span></div>
        <strong>${pct.toFixed(1)}%</strong>
      </div>`;
  }).join("");
}

function populateModelInfoContainers() {
  const info = modelInfoCache;
  const summaryHtml = info
    ? `
      <div class="cr-kv-item"><span>MODEL TYPE</span><strong>${escapeHTML(info.model_type)}</strong></div>
      <div class="cr-kv-item"><span>TEST ACCURACY</span><strong>${(Number(info.accuracy) * 100).toFixed(1)}%</strong></div>
      <div class="cr-kv-item"><span>TRAIN / TEST ROWS</span><strong>${info.train_rows ?? "--"} / ${info.test_rows ?? "--"}</strong></div>
      <div class="cr-kv-item"><span>DATASET NOTE</span><strong>${escapeHTML(info.dataset_note || "--")}</strong></div>`
    : `<div class="cr-kv-item"><span>MODEL STATUS</span><strong>Unavailable</strong></div>`;

  const modalSum = document.getElementById("modal-model-summary");
  const modalCm = document.getElementById("modal-cm-table");
  const modalImp = document.getElementById("modal-importance-bars");
  if (modalSum) modalSum.innerHTML = summaryHtml;
  if (modalCm) modalCm.innerHTML = renderConfusionMatrixHTML(info);
  if (modalImp) modalImp.innerHTML = renderImportanceBarsHTML(info);

  const viewSum = document.getElementById("ai-view-summary");
  const viewCm = document.getElementById("ai-view-cm");
  const viewImp = document.getElementById("ai-view-importance");
  if (viewSum) viewSum.innerHTML = summaryHtml;
  if (viewCm) viewCm.innerHTML = renderConfusionMatrixHTML(info);
  if (viewImp) viewImp.innerHTML = renderImportanceBarsHTML(info);
}

/* ==========================================================================
   RULE CHECK & WARNING AND ANNUNCIATOR MATRIX
   ========================================================================== */

function renderRulesAndAnnunciator(reading, alerts, nodeState) {
  const unacked = (alerts || []).filter((a) => !a.acknowledged);

  const alertCountTag = document.getElementById("alert-count-tag");
  if (alertCountTag) alertCountTag.textContent = `${unacked.length} UNACK`;

  const ackBtn = document.getElementById("btn-acknowledge");
  if (ackBtn) ackBtn.classList.toggle("pulse-ack", unacked.length > 0);

  const isLiveDanger =
    nodeState === "online" &&
    reading &&
    String(reading.risk_label).toUpperCase() === "DANGER";

  const dangerEventKey = unacked[0]?.id ?? (isLiveDanger ? `live-${reading.id}` : null);
  if (isLiveDanger && dangerEventKey && previousDangerKey !== dangerEventKey) {
    playAlertTone();
    previousDangerKey = dangerEventKey;
  } else if (!isLiveDanger && unacked.length === 0) {
    previousDangerKey = null;
  }

  const ruleSpecs = [
    { key: "soil", hit: reading ? reading.soil >= THRESHOLDS.soil : false, text: reading ? `${Number(reading.soil).toFixed(1)}%` : "NO DATA" },
    { key: "rain", hit: reading ? reading.rain >= THRESHOLDS.rain : false, text: reading ? `${Number(reading.rain).toFixed(1)}%` : "NO DATA" },
    { key: "tilt", hit: reading ? reading.tilt >= THRESHOLDS.tilt : false, text: reading ? `${Number(reading.tilt).toFixed(1)}°` : "NO DATA" },
    { key: "turb", hit: reading ? reading.turb >= THRESHOLDS.turb : false, text: reading ? `${Number(reading.turb).toFixed(1)}%` : "NO DATA" },
  ];

  let activeCount = 0;
  ruleSpecs.forEach(({ key, hit, text }) => {
    if (hit) activeCount += 1;
    const ruleRow = document.getElementById(`rule-${key}`);
    const ruleLamp = document.getElementById(`lamp-rule-${key}`);
    const ruleVal = document.getElementById(`rule-val-${key}`);
    if (ruleRow) ruleRow.classList.toggle("triggered", hit || isLampTesting);
    if (ruleVal) ruleVal.textContent = text;
    if (ruleLamp) {
      ruleLamp.classList.remove("ok", "lit", "test-lit");
      if (isLampTesting) ruleLamp.classList.add("test-lit");
      else if (hit) ruleLamp.classList.add("lit");
      else if (reading) ruleLamp.classList.add("ok");
    }

    const annRow = document.getElementById(`ann-${key}`);
    const annLamp = document.getElementById(`lamp-ann-${key}`);
    const annState = document.getElementById(`ann-state-${key}`);
    const annOn = hit || isLampTesting;
    if (annRow) annRow.classList.toggle("alarm-on", annOn);
    if (annLamp) annLamp.classList.toggle("lit", annOn);
    if (annState) annState.textContent = isLampTesting ? "TEST" : hit ? "ALARM" : reading ? "CLEAR" : "IDLE";
  });

  const dangerTriggered = Boolean(isLiveDanger || unacked.length > 0);
  const annDangerRow = document.getElementById("ann-danger");
  const annDangerLamp = document.getElementById("lamp-ann-danger");
  const annDangerState = document.getElementById("ann-state-danger");
  if (annDangerRow) {
    annDangerRow.classList.toggle("alarm-on", dangerTriggered || isLampTesting);
    annDangerRow.classList.toggle("danger-blink", Boolean(isLiveDanger));
  }
  if (annDangerLamp) annDangerLamp.classList.toggle("lit", dangerTriggered || isLampTesting);
  if (annDangerState) {
    annDangerState.textContent = isLampTesting
      ? "TEST"
      : dangerTriggered
      ? (unacked.length > 0 ? `ALERT (${unacked.length})` : "DANGER")
      : reading
      ? "CLEAR"
      : "WAITING";
  }

  const ruleCountTag = document.getElementById("rules-active-count");
  const ruleActiveNum = document.getElementById("rules-active-num");
  const ruleSummary = document.getElementById("rules-summary-text");
  if (ruleCountTag) ruleCountTag.textContent = reading ? `${activeCount}/4 ACTIVE` : "WAITING · 0/4";
  if (ruleActiveNum) {
    ruleActiveNum.textContent = `${activeCount} / 4 ACTIVE`;
    ruleActiveNum.classList.toggle("has-active", activeCount > 0);
  }
  if (ruleSummary) {
    ruleSummary.textContent = !reading
      ? "AWAITING TELEMETRY"
      : activeCount === 0
      ? "ALL THRESHOLDS NOMINAL"
      : `${activeCount} DANGER SIGN${activeCount > 1 ? "S" : ""} EXCEEDED`;
  }
}

/* ==========================================================================
   SUB-VIEWS RENDERING (SENSOR NODE, COMMUNICATION, AI ENGINE, ALERTS, SYSTEM)
   ========================================================================== */

function renderSubViews(reading, readings, alerts, nodeState) {
  // 1. SENSOR NODE VIEW
  const sensorTbody = document.getElementById("sensor-node-tbody");
  const sensorHw = document.getElementById("sensor-node-hw");
  if (sensorTbody) {
    const specs = [
      ["ADC / I2C", "SOIL MOISTURE", reading ? `${Number(reading.soil).toFixed(2)}%` : "--", "0 – 100%", "≥ 70%", reading ? reading.soil >= 70 : null],
      ["ADC", "RAIN INTENSITY", reading ? `${Number(reading.rain).toFixed(2)}%` : "--", "0 – 100%", "≥ 50%", reading ? reading.rain >= 50 : null],
      ["I2C (MPU6050)", "SLOPE TILT", reading ? `${Number(reading.tilt).toFixed(2)}°` : "--", "0 – 90°", "≥ 5°", reading ? reading.tilt >= 5 : null],
      ["ADC", "TURBIDITY", reading ? `${Number(reading.turb).toFixed(2)}%` : "--", "0 – 100%", "≥ 60%", reading ? reading.turb >= 60 : null],
    ];
    sensorTbody.innerHTML = specs.map(([bus, name, val, range, thresh, exceeded]) => `
      <tr>
        <td>${bus}</td>
        <td><strong>${name}</strong></td>
        <td>${val}</td>
        <td>${range}</td>
        <td>${thresh}</td>
        <td>${exceeded === null ? "WAITING" : exceeded ? "EXCEEDED" : "NORMAL"}</td>
      </tr>`).join("");
  }
  if (sensorHw) {
    sensorHw.innerHTML = `
      <div class="cr-kv-item"><span>DEVICE ID</span><strong>${reading ? escapeHTML(reading.device_id) : "--"}</strong></div>
      <div class="cr-kv-item"><span>NODE STATUS</span><strong>${nodeState.toUpperCase()}</strong></div>
      <div class="cr-kv-item"><span>FREE HEAP (RAM)</span><strong>${reading?.free_heap != null ? `${reading.free_heap} B` : "--"}</strong></div>
      <div class="cr-kv-item"><span>ESP32 UPTIME</span><strong>${reading?.uptime_s != null ? formatDuration(reading.uptime_s) : "--"}</strong></div>
      <div class="cr-kv-item"><span>WI-FI RSSI</span><strong>${reading?.rssi != null ? `${reading.rssi} dBm` : "--"}</strong></div>
      <div class="cr-kv-item"><span>CPU / ADC / I2C / UART</span><strong>--</strong></div>`;
  }

  // 2. COMMUNICATION VIEW
  const commLink = document.getElementById("comm-link-status");
  const commCount = document.getElementById("comm-packet-count");
  const commRssi = document.getElementById("comm-latest-rssi");
  const commLast = document.getElementById("comm-last-packet");
  const commJson = document.getElementById("comm-raw-json");
  if (commLink) commLink.textContent = nodeState.toUpperCase();
  if (commCount) commCount.textContent = demoMode ? String(demoHistory.length) : String(systemInfoCache?.reading_count ?? readings.length);
  if (commRssi) commRssi.textContent = reading?.rssi != null ? `${reading.rssi} dBm` : "--";
  if (commLast) commLast.textContent = reading ? localTime(reading.timestamp) : "WAITING";
  if (commJson) commJson.textContent = reading ? JSON.stringify(reading, null, 2) : "Waiting for packet…";

  const rssiSvg = document.getElementById("rssi-chart-svg");
  const rssiEmpty = document.getElementById("rssi-empty-msg");
  if (rssiSvg) {
    const withRssi = [...(readings || [])]
      .filter((r) => r.rssi !== null && r.rssi !== undefined)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
      .slice(-60);
    if (!withRssi.length) {
      rssiSvg.innerHTML = "";
      rssiEmpty?.classList.remove("hidden");
    } else {
      rssiEmpty?.classList.add("hidden");
      const W = 640;
      const H = 160;
      const padL = 36;
      const padR = 16;
      const padT = 12;
      const padB = 14;
      const yFor = (dbm) => padT + (H - padT - padB) * (1 - Math.min(1, Math.max(0, (dbm + 100) / 70)));
      const xFor = (i) => withRssi.length === 1 ? W - padR : padL + (i / (withRssi.length - 1)) * (W - padL - padR);
      const grid = [-30, -50, -70, -90].map((v) => {
        const y = yFor(v).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(110,95,70,0.22)"/><text x="${padL - 4}" y="${Number(y) + 3}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#4f4639">${v}</text>`;
      }).join("");
      const pts = withRssi.map((r, i) => `${xFor(i).toFixed(1)},${yFor(r.rssi).toFixed(1)}`).join(" ");
      rssiSvg.innerHTML = `${grid}<polyline fill="none" stroke="#2573b3" stroke-width="2.2" points="${pts}"/>`;
    }
  }

  // 3. AI ENGINE VIEW (Prediction History)
  const aiTbody = document.getElementById("ai-history-tbody");
  if (aiTbody) {
    if (!readings.length) {
      aiTbody.innerHTML = '<tr><td colspan="6">No predictions recorded yet.</td></tr>';
    } else {
      aiTbody.innerHTML = readings.slice(0, 20).map((r) => {
        const p = r.probabilities;
        const pTxt = p
          ? `${Math.round(p.NORMAL * 100)}% / ${Math.round(p.WATCH * 100)}% / ${Math.round(p.DANGER * 100)}%`
          : "--";
        return `
          <tr>
            <td>${localTime(r.timestamp)}</td>
            <td>${escapeHTML(r.device_id)}</td>
            <td>${Number(r.soil).toFixed(1)}% / ${Number(r.rain).toFixed(1)}% / ${Number(r.tilt).toFixed(1)}° / ${Number(r.turb).toFixed(1)}%</td>
            <td><strong>${escapeHTML(r.risk_label)}</strong></td>
            <td>${(Number(r.confidence) * 100).toFixed(1)}%</td>
            <td>${pTxt}</td>
          </tr>`;
      }).join("");
    }
  }

  // 4. ALERTS VIEW
  const alertsTbody = document.getElementById("alerts-view-tbody");
  if (alertsTbody) {
    if (!alerts.length) {
      alertsTbody.innerHTML = '<tr><td colspan="9">No alerts recorded.</td></tr>';
    } else {
      alertsTbody.innerHTML = alerts.map((a) => `
        <tr>
          <td>${localTime(a.timestamp)}</td>
          <td>${a.device_id ? escapeHTML(a.device_id) : "--"}</td>
          <td><strong>${escapeHTML(a.risk_label)}</strong></td>
          <td>${a.soil != null ? `${Number(a.soil).toFixed(1)}%` : "--"}</td>
          <td>${a.rain != null ? `${Number(a.rain).toFixed(1)}%` : "--"}</td>
          <td>${a.tilt != null ? `${Number(a.tilt).toFixed(1)}°` : "--"}</td>
          <td>${a.turb != null ? `${Number(a.turb).toFixed(1)}%` : "--"}</td>
          <td>${a.acknowledged ? "ACKNOWLEDGED" : "UNACKNOWLEDGED"}</td>
          <td>${a.acknowledged ? "--" : `<button type="button" class="cr-mini-btn" data-ack-id="${a.id}">ACK</button>`}</td>
        </tr>`).join("");
    }
  }

  // 5. SYSTEM VIEW
  const sysGrid = document.getElementById("system-info-grid");
  if (sysGrid) {
    const s = systemInfoCache;
    sysGrid.innerHTML = `
      <div class="cr-kv-item"><span>API HEALTH</span><strong>${s ? escapeHTML(s.status.toUpperCase()) : "OFFLINE"}</strong></div>
      <div class="cr-kv-item"><span>DATABASE SIZE</span><strong>${s ? formatBytes(s.db_size_bytes) : "--"}</strong></div>
      <div class="cr-kv-item"><span>STORED READINGS</span><strong>${s ? s.reading_count : "--"}</strong></div>
      <div class="cr-kv-item"><span>STORED ALERTS</span><strong>${s ? `${s.alert_count} (${s.unacked_alert_count} unack)` : "--"}</strong></div>
      <div class="cr-kv-item"><span>MODEL ARTIFACT</span><strong>${s ? escapeHTML(s.model_path) : "--"}</strong></div>
      <div class="cr-kv-item"><span>LOG LEVEL</span><strong>${s ? escapeHTML(s.log_level) : "--"}</strong></div>`;
  }
}

/* ==========================================================================
   DYNAMIC CURVED WIRES & DOT ANIMATION
   ========================================================================== */

function computeBezierWire(fromRect, toRect, stageRect, side) {
  const x1 = side === "left" ? fromRect.right - stageRect.left : fromRect.left - stageRect.left;
  const y1 = fromRect.top + fromRect.height * 0.5 - stageRect.top;
  const x2 = side === "left" ? toRect.left - stageRect.left : toRect.right - stageRect.left;
  const y2 = toRect.top + toRect.height * 0.5 - stageRect.top;
  const dx = Math.max(32, Math.abs(x2 - x1) * 0.55);
  const c1x = side === "left" ? x1 + dx : x1 - dx;
  const c2x = side === "left" ? x2 - dx : x2 + dx;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${y1.toFixed(1)}, ${c2x.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

function drawTopologyWires() {
  const stage = document.getElementById("topology-stage");
  const svg = document.getElementById("wires-svg");
  const hub = document.getElementById("esp-hub");
  if (!stage || !svg || !hub) return;

  const stageRect = stage.getBoundingClientRect();
  const hubRect = hub.getBoundingClientRect();
  if (!stageRect.width || !stageRect.height) return;

  svg.setAttribute("viewBox", `0 0 ${stageRect.width} ${stageRect.height}`);
  const mappings = [
    ["tilt", "node-tilt", "left", 0.34],
    ["soil", "node-soil", "left", 0.66],
    ["rain", "node-rain", "right", 0.34],
    ["turb", "node-turb", "right", 0.66],
  ];

  mappings.forEach(([key, cardId, side, hubYRatio]) => {
    const card = document.getElementById(cardId);
    const fg = document.getElementById(`wire-${key}`);
    const bg = document.getElementById(`wire-${key}-bg`);
    if (!card || !fg || !bg) return;

    const cardRect = card.getBoundingClientRect();
    const targetHubSlice = {
      left: hubRect.left,
      right: hubRect.right,
      top: hubRect.top + hubRect.height * hubYRatio - 1,
      height: 2,
    };
    const d = computeBezierWire(cardRect, targetHubSlice, stageRect, side);
    fg.setAttribute("d", d);
    bg.setAttribute("d", d);
  });
}

function startWireDotAnimation() {
  if (wireAnimationHandle) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const keys = [
    { key: "tilt", phase: 0.0, speed: 0.42 },
    { key: "soil", phase: 0.25, speed: 0.48 },
    { key: "rain", phase: 0.5, speed: 0.45 },
    { key: "turb", phase: 0.75, speed: 0.52 },
  ];

  const tick = (nowMs) => {
    const active = wiresLive || Date.now() < bootPulseUntil;
    if (active && activeView === "overview") {
      const tSec = nowMs / 1000;
      keys.forEach(({ key, phase, speed }) => {
        const path = document.getElementById(`wire-${key}`);
        const dot = document.getElementById(`dot-${key}`);
        if (!path || !dot) return;
        const total = path.getTotalLength();
        if (total > 0) {
          const progress = (tSec * speed + phase) % 1;
          const pt = path.getPointAtLength(progress * total);
          dot.setAttribute("cx", pt.x.toFixed(1));
          dot.setAttribute("cy", pt.y.toFixed(1));
        }
      });
    }
    wireAnimationHandle = window.requestAnimationFrame(tick);
  };
  wireAnimationHandle = window.requestAnimationFrame(tick);
}

/* ==========================================================================
   MAIN POLLING LOOP (REAL API OR DEMO MODE)
   ========================================================================== */

function updateDemoBadges() {
  document.querySelectorAll("[data-demo-badge]").forEach((el) => {
    el.classList.toggle("hidden", !demoMode);
  });
}

function updateCloudBadges() {
  document.querySelectorAll("[data-cloud-badge]").forEach((el) => {
    el.classList.toggle("hidden", !cloudMode);
    el.classList.toggle("cloud-offline", cloudMode && !cloudOnline);
    el.textContent = cloudOnline ? "Cloud: connected" : "Cloud: offline";
  });
  const devSelect = document.getElementById("cloud-device-select");
  if (devSelect) devSelect.classList.toggle("hidden", !cloudMode);
}

function chooseDefaultCloudDevice(rows) {
  const sorted = [...rows].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  if (selectedCloudDevice && sorted.some((r) => r.device_id === selectedCloudDevice)) {
    return selectedCloudDevice;
  }
  const preferred = sorted.find(
    (r) =>
      String(r.device_id).startsWith("ARAN") ||
      String(r.device_id).startsWith("ESP32-SIM") ||
      String(r.device_id).startsWith("ESP32-NODE")
  );
  return preferred ? preferred.device_id : sorted[0]?.device_id || null;
}

function syncCloudDeviceDropdown() {
  const select = document.getElementById("cloud-device-select");
  if (!select) return;
  const sorted = [...cloudLatestRows].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  selectedCloudDevice = chooseDefaultCloudDevice(sorted);
  if (selectedCloudDevice) {
    localStorage.setItem(CLOUD_DEVICE_STORAGE_KEY, selectedCloudDevice);
  }
  if (!sorted.length) {
    select.innerHTML = '<option value="">NO DEVICES</option>';
    cloudLatestReading = null;
    return;
  }
  select.innerHTML = sorted
    .map((r) => `<option value="${escapeHTML(r.device_id)}">${escapeHTML(r.device_id)}</option>`)
    .join("");
  if (selectedCloudDevice) select.value = selectedCloudDevice;
  cloudLatestReading = sorted.find((r) => r.device_id === selectedCloudDevice) || sorted[0] || null;
}

async function fetchCloudDeviceHistory(deviceId) {
  if (!cloudClient || !cloudMode) return;
  let readingsQuery = cloudClient.from("readings").select("*").order("ts", { ascending: false }).limit(50);
  let alertsQuery = cloudClient.from("alerts").select("*").order("ts", { ascending: false }).limit(25);
  if (deviceId) {
    readingsQuery = readingsQuery.eq("device_id", deviceId);
    alertsQuery = alertsQuery.eq("device_id", deviceId);
  }
  const [readingsRes, alertsRes] = await Promise.all([readingsQuery, alertsQuery]);
  if (!readingsRes.error) {
    cloudReadings = (readingsRes.data || []).map(normalizeSupabaseRow);
  }
  if (!alertsRes.error) {
    cloudAlerts = (alertsRes.data || []).map(normalizeSupabaseRow);
  }
  renderCloudSnapshot();
}

function normalizeSupabaseRow(row) {
  if (!row) return null;
  const hasProbs =
    row.p_normal !== undefined ||
    row.p_watch !== undefined ||
    row.p_danger !== undefined;
  return {
    ...row,
    timestamp: row.ts || row.timestamp || new Date().toISOString(),
    probabilities: hasProbs
      ? {
          NORMAL: Number(row.p_normal ?? 0),
          WATCH: Number(row.p_watch ?? 0),
          DANGER: Number(row.p_danger ?? 0),
        }
      : row.probabilities || null,
  };
}

function stopCloudListeners() {
  if (cloudClient && cloudChannel) {
    try {
      cloudClient.removeChannel(cloudChannel);
    } catch (_) {
      // Ignore cleanup errors
    }
  }
  cloudChannel = null;
  cloudOnline = false;
  cloudLatestRows = [];
  cloudLatestReading = null;
  cloudReadings = [];
  cloudAlerts = [];
}

function renderCloudSnapshot() {
  if (!cloudMode) return;
  updateCloudBadges();
  const pollBadge = document.getElementById("poll-badge");
  const headerLed = document.getElementById("header-live-led");
  const statusSummary = document.getElementById("status-summary-tag");
  const dialStateTag = document.getElementById("dial-state-tag");

  setTag("tag-power", "ONLINE", "online");
  setTag("tag-server", cloudOnline ? "ONLINE" : "OFFLINE", cloudOnline ? "online" : "offline");
  if (pollBadge) {
    pollBadge.textContent = cloudOnline ? "CLOUD · LIVE" : "CLOUD OFFLINE";
    pollBadge.classList.toggle("offline", !cloudOnline);
  }
  headerLed?.classList.toggle("offline", !cloudOnline);

  let nodeState = "waiting";
  if (cloudLatestReading) {
    const ageSec = (Date.now() - new Date(cloudLatestReading.timestamp).getTime()) / 1000;
    nodeState = ageSec <= CLOUD_OFFLINE_SEC ? "online" : "offline";
  }

  if (nodeState === "waiting") {
    setTag("tag-node", "WAITING", "waiting");
    setTag("tag-wifi", "WAITING", "waiting");
    if (statusSummary) statusSummary.textContent = cloudOnline ? "CLOUD WAITING" : "CLOUD OFFLINE";
    if (dialStateTag) dialStateTag.textContent = "NO DATA";
  } else if (nodeState === "online") {
    setTag("tag-node", "ONLINE", "online");
    setTag("tag-wifi", "ONLINE", "online");
    if (statusSummary) statusSummary.textContent = "CLOUD LINK";
    if (dialStateTag) dialStateTag.textContent = "CLOUD";
  } else {
    setTag("tag-node", "OFFLINE", "offline");
    setTag("tag-wifi", "OFFLINE", "offline");
    if (statusSummary) statusSummary.textContent = "NODE OFFLINE";
    if (dialStateTag) dialStateTag.textContent = "OFFLINE";
  }

  latestReadingCache = cloudLatestReading;
  recentReadingsCache = cloudReadings;
  alertsCache = cloudAlerts;
  applyAllRenderers(cloudLatestReading, cloudReadings, cloudAlerts, cloudOnline, nodeState, null);
}

async function startCloudListeners() {
  stopCloudListeners();
  updateCloudBadges();
  const pollBadge = document.getElementById("poll-badge");
  const statusSummary = document.getElementById("status-summary-tag");
  if (pollBadge) pollBadge.textContent = "CLOUD INIT";
  if (statusSummary) statusSummary.textContent = "CONNECTING";

  try {
    const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } = await import("/static/supabase-config.js");
    if (!cloudMode) return;

    if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY || SUPABASE_PUBLISHABLE_KEY.includes("PASTE_")) {
      cloudOnline = false;
      renderCloudSnapshot();
      return;
    }

    const { createClient } = await import(
      "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/+esm"
    );
    if (!cloudMode) return;

    cloudClient = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

    // Initial fetch of all devices in `latest`, then load readings/alerts for selected device
    const latestRes = await cloudClient
      .from("latest")
      .select("*")
      .order("ts", { ascending: false });

    if (latestRes.error) {
      cloudOnline = false;
      renderCloudSnapshot();
      return;
    }

    cloudLatestRows = (latestRes.data || []).map(normalizeSupabaseRow);
    syncCloudDeviceDropdown();
    cloudOnline = true;
    await fetchCloudDeviceHistory(selectedCloudDevice);

    // Realtime subscriptions on latest and alerts
    cloudChannel = cloudClient
      .channel("aran-cloud-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "latest" },
        (payload) => {
          if (!payload.new) return;
          const next = normalizeSupabaseRow(payload.new);
          const idx = cloudLatestRows.findIndex((r) => r.device_id === next.device_id);
          if (idx >= 0) cloudLatestRows[idx] = next;
          else cloudLatestRows.push(next);
          syncCloudDeviceDropdown();

          if (!selectedCloudDevice || next.device_id === selectedCloudDevice) {
            cloudLatestReading = next;
            cloudReadings = [
              next,
              ...cloudReadings.filter((r) => r.ts !== next.ts || r.device_id !== next.device_id),
            ].slice(0, 50);
          }
          cloudOnline = true;
          renderCloudSnapshot();
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "alerts" },
        (payload) => {
          if (!payload.new) return;
          const alertRow = normalizeSupabaseRow(payload.new);
          if (selectedCloudDevice && alertRow.device_id !== selectedCloudDevice) return;
          const idx = cloudAlerts.findIndex((a) => a.id === alertRow.id);
          if (idx >= 0) {
            cloudAlerts[idx] = alertRow;
          } else {
            cloudAlerts = [alertRow, ...cloudAlerts].slice(0, 25);
          }
          cloudOnline = true;
          renderCloudSnapshot();
        }
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          cloudOnline = true;
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          cloudOnline = false;
        }
        renderCloudSnapshot();
      });
  } catch (error) {
    console.warn("Supabase Cloud Mode unavailable:", error);
    cloudOnline = false;
    renderCloudSnapshot();
  }
}

function getApiKeyHeaders() {
  const inputVal = document.getElementById("alerts-api-key")?.value?.trim() || "";
  const key = runtimeApiKey || inputVal;
  return key ? { "X-API-Key": key } : {};
}

function setRuntimeApiKey(key) {
  runtimeApiKey = String(key || "").trim();
  const inputEl = document.getElementById("alerts-api-key");
  if (inputEl && inputEl.value.trim() !== runtimeApiKey) {
    inputEl.value = runtimeApiKey;
  }
}

async function patchAcknowledgeAlert(alertId) {
  return fetchJSON(`${API}/alerts/${alertId}/acknowledge`, {
    method: "PATCH",
    headers: getApiKeyHeaders(),
  });
}

async function acknowledgeAlerts(ids) {
  if (demoMode) {
    demoAlerts.forEach((a) => {
      if (!ids || ids.includes(a.id)) a.acknowledged = true;
    });
    await refreshControlRoom();
    return;
  }
  const targets = ids
    ? alertsCache.filter((a) => !a.acknowledged && ids.includes(a.id))
    : alertsCache.filter((a) => !a.acknowledged);
  if (!targets.length) return;
  try {
    await Promise.all(targets.map((alert) => patchAcknowledgeAlert(alert.id)));
  } catch (error) {
    if (!String(error.message).includes("401")) {
      console.error("Acknowledge failed:", error);
      return;
    }
    const entered = window.prompt("Enter X-API-Key to acknowledge alerts:");
    if (!entered || !entered.trim()) return;
    setRuntimeApiKey(entered);
    try {
      await Promise.all(targets.map((alert) => patchAcknowledgeAlert(alert.id)));
    } catch (retryError) {
      console.warn("Acknowledge unauthorized or failed:", retryError);
      const testStatusEl = document.getElementById("test-alert-status");
      if (testStatusEl) {
        testStatusEl.textContent = "INVALID X-API-KEY";
        testStatusEl.classList.remove("hidden");
      }
      return;
    }
  }
  previousDangerKey = null;
  await refreshControlRoom();
}

async function refreshControlRoom() {
  if (cloudMode) {
    renderCloudSnapshot();
    return;
  }

  const pollBadge = document.getElementById("poll-badge");
  const headerLed = document.getElementById("header-live-led");
  const statusSummary = document.getElementById("status-summary-tag");
  const dialStateTag = document.getElementById("dial-state-tag");

  const startTime = performance.now();

  try {
    if (demoMode) {
      const [health, demoItem, sysInfo] = await Promise.all([
        fetchJSON(`${API}/health`),
        fetchJSON(`${API}/demo?step=${demoStep++}`),
        fetchJSON(`${API}/system-info`).catch(() => null),
      ]);
      const latencyMs = Math.round(performance.now() - startTime);
      const serverOk = health?.status === "ok";
      systemInfoCache = sysInfo;

      demoHistory.unshift(demoItem);
      if (demoHistory.length > 60) demoHistory.length = 60;
      if (demoItem.risk_label === "DANGER") {
        demoAlerts.unshift({
          id: demoItem.id,
          timestamp: demoItem.timestamp,
          device_id: demoItem.device_id,
          risk_label: "DANGER",
          soil: demoItem.soil,
          rain: demoItem.rain,
          tilt: demoItem.tilt,
          turb: demoItem.turb,
          message: "Demo DANGER condition triggered.",
          acknowledged: false,
        });
        if (demoAlerts.length > 40) demoAlerts.length = 40;
      }

      latestReadingCache = demoItem;
      recentReadingsCache = demoHistory;
      alertsCache = demoAlerts;

      setTag("tag-power", "ONLINE", "online");
      setTag("tag-server", serverOk ? "ONLINE" : "OFFLINE", serverOk ? "online" : "offline");
      setTag("tag-node", "ONLINE", "online");
      setTag("tag-wifi", "ONLINE", "online");
      if (statusSummary) statusSummary.textContent = "DEMO LINK";
      if (dialStateTag) dialStateTag.textContent = "DEMO";
      if (pollBadge) {
        pollBadge.textContent = "DEMO · 1s";
        pollBadge.classList.remove("offline");
      }
      headerLed?.classList.remove("offline");

      applyAllRenderers(demoItem, demoHistory, demoAlerts, serverOk, "online", latencyMs);
      return;
    }

    const [health, latest, readings, alerts, sysInfo] = await Promise.all([
      fetchJSON(`${API}/health`),
      fetchJSON(`${API}/latest`),
      fetchJSON(`${API}/readings?limit=60`),
      fetchJSON(`${API}/alerts?limit=50`),
      fetchJSON(`${API}/system-info`).catch(() => null),
    ]);
    const latencyMs = Math.round(performance.now() - startTime);
    const serverOk = health?.status === "ok";
    systemInfoCache = sysInfo;
    latestReadingCache = latest;
    recentReadingsCache = readings;
    alertsCache = alerts;

    setTag("tag-power", "ONLINE", "online");
    setTag("tag-server", serverOk ? "ONLINE" : "OFFLINE", serverOk ? "online" : "offline");
    if (pollBadge) {
      pollBadge.textContent = serverOk ? "1s POLL · OK" : "SERVER ERR";
      pollBadge.classList.toggle("offline", !serverOk);
    }
    headerLed?.classList.toggle("offline", !serverOk);

    let nodeState = "waiting";
    if (latest) {
      const ageSec = (Date.now() - new Date(latest.timestamp).getTime()) / 1000;
      nodeState = ageSec <= NODE_OFFLINE_SEC ? "online" : "offline";
    }

    if (nodeState === "waiting") {
      setTag("tag-node", "WAITING", "waiting");
      setTag("tag-wifi", "WAITING", "waiting");
      if (statusSummary) statusSummary.textContent = "WAITING";
      if (dialStateTag) dialStateTag.textContent = "NO DATA";
    } else if (nodeState === "online") {
      setTag("tag-node", "ONLINE", "online");
      setTag("tag-wifi", "ONLINE", "online");
      if (statusSummary) statusSummary.textContent = "NOMINAL LINK";
      if (dialStateTag) dialStateTag.textContent = "LIVE";
    } else {
      setTag("tag-node", "OFFLINE", "offline");
      setTag("tag-wifi", "OFFLINE", "offline");
      if (statusSummary) statusSummary.textContent = "NODE OFFLINE";
      if (dialStateTag) dialStateTag.textContent = "OFFLINE";
    }

    applyAllRenderers(latest, readings, alerts, serverOk, nodeState, latencyMs);
  } catch (error) {
    console.error("Control-room polling failed:", error);
    systemInfoCache = null;
    setTag("tag-server", "OFFLINE", "offline");
    setTag("tag-node", "OFFLINE", "offline");
    setTag("tag-wifi", "OFFLINE", "offline");
    if (statusSummary) statusSummary.textContent = "API OFFLINE";
    if (pollBadge) {
      pollBadge.textContent = "API OFFLINE";
      pollBadge.classList.add("offline");
    }
    headerLed?.classList.add("offline");
    applyAllRenderers(null, [], alertsCache, false, "offline", null);
  }
}

function applyAllRenderers(reading, readings, alerts, serverOk, nodeState, latencyMs) {
  setRiskGauge(reading, nodeState);
  setMiniGauge("soil", reading?.soil, 100, "%", nodeState);
  setMiniGauge("rain", reading?.rain, 100, "%", nodeState);
  setMiniGauge("tilt", reading?.tilt, 45, "°", nodeState);
  setMiniGauge("turb", reading?.turb, 100, "%", nodeState);
  renderTopologyNodes(reading, nodeState);
  renderTrendChart(readings);
  renderMetersAndTerminal(reading, serverOk, nodeState, latencyMs);
  renderAIEngine(reading, readings, nodeState);
  renderRulesAndAnnunciator(reading, alerts, nodeState);
  renderSubViews(reading, readings, alerts, nodeState);
}

async function loadModelInfo() {
  try {
    modelInfoCache = await fetchJSON(`${API}/model-info`);
    populateModelInfoContainers();
  } catch (error) {
    console.warn("Could not load /api/model-info:", error);
    populateModelInfoContainers();
  }
}

/* ==========================================================================
   INTERACTIVE CONTROLS, NAVIGATION VIEWS & MODAL
   ========================================================================== */

function switchView(viewName) {
  activeView = viewName;
  document.querySelectorAll(".cr-nav-btn").forEach((btn) => {
    const match = btn.dataset.view === viewName;
    btn.classList.toggle("active", match);
    btn.setAttribute("aria-pressed", String(match));
  });
  document.querySelectorAll(".cr-view").forEach((view) => {
    view.classList.toggle("active", view.id === `view-${viewName}`);
  });
  if (viewName === "overview") {
    window.requestAnimationFrame(drawTopologyWires);
  }
}

function setupControls() {
  // Navigation view switching
  document.querySelectorAll(".cr-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
  document.querySelectorAll("[data-back-overview]").forEach((btn) => {
    btn.addEventListener("click", () => switchView("overview"));
  });

  // Theme toggles
  document.getElementById("theme-toggle-cr")?.addEventListener("click", toggleTheme);
  document.getElementById("sys-theme-btn")?.addEventListener("click", toggleTheme);

  // Demo mode & Cloud mode switches (mutually exclusive)
  const demoToggle = document.getElementById("demo-toggle");
  const cloudToggle = document.getElementById("cloud-toggle");
  const setCloudState = (enabled) => {
    cloudMode = Boolean(enabled);
    if (cloudToggle) cloudToggle.checked = cloudMode;
    if (cloudMode) {
      demoMode = false;
      if (demoToggle) demoToggle.checked = false;
      updateDemoBadges();
      updateCloudBadges();
      startCloudListeners();
    } else {
      stopCloudListeners();
      updateCloudBadges();
      refreshControlRoom();
    }
  };
  const setDemoState = (enabled) => {
    demoMode = Boolean(enabled);
    if (demoToggle) demoToggle.checked = demoMode;
    if (demoMode) {
      if (cloudMode) {
        cloudMode = false;
        if (cloudToggle) cloudToggle.checked = false;
        stopCloudListeners();
        updateCloudBadges();
      }
      demoStep = 0;
      demoHistory = [];
      demoAlerts = [];
    }
    updateDemoBadges();
    refreshControlRoom();
  };
  demoToggle?.addEventListener("change", (e) => setDemoState(e.target.checked));
  cloudToggle?.addEventListener("change", (e) => setCloudState(e.target.checked));
  document.getElementById("cloud-device-select")?.addEventListener("change", async (e) => {
    const chosen = e.target.value || null;
    selectedCloudDevice = chosen;
    if (chosen) localStorage.setItem(CLOUD_DEVICE_STORAGE_KEY, chosen);
    else localStorage.removeItem(CLOUD_DEVICE_STORAGE_KEY);
    cloudLatestReading =
      cloudLatestRows.find((r) => r.device_id === chosen) || cloudLatestRows[0] || null;
    await fetchCloudDeviceHistory(chosen);
  });
  document.getElementById("sys-demo-btn")?.addEventListener("click", () => setDemoState(!demoMode));
  document.getElementById("sys-cloud-btn")?.addEventListener("click", () => setCloudState(!cloudMode));

  // Model Info modal
  const modal = document.getElementById("model-info-modal");
  const openModal = () => {
    populateModelInfoContainers();
    modal?.classList.remove("hidden");
  };
  const closeModal = () => modal?.classList.add("hidden");
  document.getElementById("btn-model-info")?.addEventListener("click", openModal);
  document.getElementById("btn-close-modal")?.addEventListener("click", closeModal);
  modal?.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal?.classList.contains("hidden")) closeModal();
  });

  // ESP32 RST & BOOT buttons
  document.getElementById("btn-rst")?.addEventListener("click", () => {
    const pwr = document.getElementById("hub-led-pwr");
    pwr?.classList.remove("on");
    window.setTimeout(() => {
      pwr?.classList.add("on");
      refreshControlRoom();
    }, 240);
  });

  document.getElementById("btn-boot")?.addEventListener("click", () => {
    bootPulseUntil = Date.now() + 2600;
    document.getElementById("topology-stage")?.classList.add("is-live");
    window.setTimeout(() => {
      if (!wiresLive) document.getElementById("topology-stage")?.classList.remove("is-live");
    }, 2650);
  });

  // LAMP TEST (2 seconds)
  document.getElementById("btn-lamp-test")?.addEventListener("click", () => {
    isLampTesting = true;
    if (lampTestTimer) window.clearTimeout(lampTestTimer);
    document.querySelectorAll(".cr-lamp").forEach((el) => el.classList.add("test-lit", "lit"));
    document.querySelectorAll(".cr-ann-row").forEach((el) => el.classList.add("alarm-on"));
    document.querySelectorAll(".cr-sensor-node .cr-led").forEach((el) => el.classList.add("alert-hot"));
    lampTestTimer = window.setTimeout(() => {
      isLampTesting = false;
      refreshControlRoom();
    }, 2000);
  });

  // MUTE BUZZER (browser sound only)
  const syncMuteBtn = () => {
    const btn = document.getElementById("btn-mute-buzzer");
    if (!btn) return;
    btn.classList.toggle("is-active", alertMuted);
    btn.setAttribute("aria-pressed", String(alertMuted));
    btn.textContent = alertMuted ? "BUZZER MUTED" : "MUTE BUZZER";
  };
  syncMuteBtn();
  const handleMuteToggle = () => {
    alertMuted = !alertMuted;
    localStorage.setItem("aran-alert-muted", String(alertMuted));
    syncMuteBtn();
  };
  document.getElementById("btn-mute-buzzer")?.addEventListener("click", handleMuteToggle);
  document.getElementById("sys-mute-btn")?.addEventListener("click", handleMuteToggle);

  // ACKNOWLEDGE buttons (overview + Alerts view)
  document.getElementById("btn-acknowledge")?.addEventListener("click", () => acknowledgeAlerts(null));
  document.getElementById("btn-view-ack-all")?.addEventListener("click", () => acknowledgeAlerts(null));
  document.getElementById("alerts-view-tbody")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ack-id]");
    if (!btn) return;
    const id = Number(btn.dataset.ackId);
    if (!Number.isNaN(id)) acknowledgeAlerts([id]);
  });

  // Send test alert & Acknowledge key input (in-memory only, never persisted to disk)
  const apiKeyInput = document.getElementById("alerts-api-key");
  const testStatusEl = document.getElementById("test-alert-status");
  if (apiKeyInput) {
    apiKeyInput.value = runtimeApiKey;
    apiKeyInput.addEventListener("input", () => {
      runtimeApiKey = apiKeyInput.value.trim();
    });
  }
  document.getElementById("btn-send-test-alert")?.addEventListener("click", async () => {
    if (testStatusEl) {
      testStatusEl.textContent = "SENDING…";
      testStatusEl.classList.remove("hidden");
    }
    try {
      const res = await fetchJSON(`${API}/telegram/test`, {
        method: "POST",
        headers: getApiKeyHeaders(),
      });
      if (testStatusEl) {
        testStatusEl.textContent = res.status === "sent" ? "SENT TO TELEGRAM" : "SKIPPED / DISABLED";
      }
    } catch (error) {
      if (testStatusEl) {
        const isUnauth = String(error.message).includes("401");
        testStatusEl.textContent = isUnauth ? "ENTER X-API-KEY" : "SEND FAILED";
        if (isUnauth) apiKeyInput?.focus();
      }
    }
  });
}

function startClock() {
  const update = () => {
    const el = document.getElementById("cr-clock");
    if (el) el.textContent = formatClock(Date.now());
  };
  update();
  window.setInterval(update, 1000);
}

/* ==========================================================================
   HISTORY PAGE LOGIC (Preserved for /history)
   ========================================================================== */

function sortOldestFirst(readings) {
  return [...readings].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
}

function makeHistoryChart(canvas, datasets) {
  if (!canvas || typeof Chart === "undefined") return null;
  const dark = document.documentElement.dataset.theme === "dark";
  return new Chart(canvas, {
    type: "line",
    data: {
      labels: [],
      datasets: datasets.map((item) => ({
        label: item.label,
        data: [],
        borderColor: item.color,
        backgroundColor: `${item.color}18`,
        borderWidth: 2,
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0.36,
        fill: false,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { intersect: false, mode: "index" },
      plugins: { legend: { display: false } },
      scales: {
        x: { grid: { display: false }, ticks: { color: dark ? "#b6c4bc" : "#56615b", maxTicksLimit: 8, maxRotation: 0 } },
        y: { min: 0, max: 100, grid: { color: dark ? "#324038" : "#dce3dc" }, border: { display: false }, ticks: { color: dark ? "#b6c4bc" : "#56615b", stepSize: 25, callback: (v) => `${v}%` } },
      },
    },
  });
}

function filterURL() {
  const params = new URLSearchParams();
  const from = document.getElementById("date-from")?.value;
  const to = document.getElementById("date-to")?.value;
  if (from) params.set("from", new Date(`${from}T00:00:00`).toISOString());
  if (to) params.set("to", new Date(`${to}T23:59:59.999`).toISOString());
  const query = params.toString();
  return query ? `?${query}` : "";
}

async function loadHistory() {
  const tbody = document.getElementById("history-rows");
  const label = document.getElementById("connection-label");
  try {
    const query = filterURL();
    const [readings, alerts] = await Promise.all([
      fetchJSON(`${API}/readings?limit=1000${query ? `&${query.slice(1)}` : ""}`),
      fetchJSON(`${API}/alerts?limit=100`),
    ]);
    if (label) label.textContent = "Connected · receiving data";
    document.getElementById("reading-count").textContent = readings.length;
    document.getElementById("table-status").textContent = `Showing ${readings.length} observation${readings.length === 1 ? "" : "s"}`;
    if (readings.length === 0) {
      tbody.innerHTML = '<tr><td class="table-message" colspan="8">No readings found for this date range.</td></tr>';
    } else {
      tbody.innerHTML = readings.map((reading) => `
        <tr>
          <td><strong>${localTime(reading.timestamp)}</strong></td>
          <td>${escapeHTML(reading.device_id)}</td>
          <td>${Number(reading.soil).toFixed(1)}%</td>
          <td>${Number(reading.rain).toFixed(1)}%</td>
          <td>${Number(reading.tilt).toFixed(1)}°</td>
          <td>${Number(reading.turb).toFixed(1)}%</td>
          <td><span class="risk-pill ${reading.risk_label.toLowerCase()}">${escapeHTML(reading.risk_label)}</span></td>
          <td>${Math.round(reading.confidence * 100)}%</td>
        </tr>`).join("");
    }
    const ordered = sortOldestFirst(readings.slice(-100));
    if (historyChart) {
      historyChart.data.labels = ordered.map((item) => formatClock(item.timestamp));
      historyChart.data.datasets[0].data = ordered.map((item) => item.soil);
      historyChart.data.datasets[1].data = ordered.map((item) => item.rain);
      historyChart.data.datasets[2].data = ordered.map((item) => item.turb);
      historyChart.update("none");
    }
    document.getElementById("export-link").href = `/api/export.csv${query}`;
    const alertTarget = document.getElementById("history-alerts");
    if (alertTarget) {
      alertTarget.innerHTML = alerts.length
        ? alerts.slice(0, 6).map((alert) => `
          <div class="alert-item">
            <span class="alert-item-icon">!</span>
            <span class="alert-item-copy"><strong>${escapeHTML(alert.message)}</strong><small>${localTime(alert.timestamp)}</small></span>
            <span class="alert-state">${alert.acknowledged ? "ACKNOWLEDGED" : "NEW"}</span>
          </div>`).join("")
        : '<div class="empty-state"><span>✓</span><strong>All quiet here</strong><small>Risk alerts will appear here.</small></div>';
    }
  } catch (error) {
    if (label) label.textContent = "API connection unavailable";
    tbody.innerHTML = '<tr><td class="table-message" colspan="8">Could not load readings. Check the API connection.</td></tr>';
    console.error("Could not load reading history:", error);
  }
}

/* ==========================================================================
   INITIALIZATION
   ========================================================================== */

function init() {
  applyTheme();

  if (isHistoryPage) {
    document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
    historyChart = makeHistoryChart(document.getElementById("history-chart"), [
      { label: "Soil moisture", color: chartColors.soil },
      { label: "Rain intensity", color: chartColors.rain },
      { label: "Runoff turbidity", color: chartColors.turb },
    ]);
    document.getElementById("apply-filter")?.addEventListener("click", loadHistory);
    document.getElementById("clear-filter")?.addEventListener("click", () => {
      document.getElementById("date-from").value = "";
      document.getElementById("date-to").value = "";
      loadHistory();
    });
    loadHistory();
    return;
  }

  setupAudioUnlock();
  startClock();
  setupControls();
  drawTopologyWires();
  startWireDotAnimation();

  const stage = document.getElementById("topology-stage");
  if (stage && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(drawTopologyWires).observe(stage);
  }
  window.addEventListener("resize", drawTopologyWires);

  loadModelInfo().then(refreshControlRoom);
  window.setInterval(refreshControlRoom, 1000);
}

document.addEventListener("DOMContentLoaded", init);

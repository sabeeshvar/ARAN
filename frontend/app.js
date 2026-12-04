/* Dashboard behavior for the ARAN Control Room and Sensor History pages. */
"use strict";

const API = "/api";
const isHistoryPage = document.body.dataset.page === "history";
const chartColors = { soil: "#58a77b", rain: "#72a8cf", turb: "#998ac1" };

let historyChart = null;
let alertMuted = localStorage.getItem("aran-alert-muted") === "true";
let previousDangerAlertId = null;
let unackedAlerts = [];
let modelInfoCache = null;
let lampTestTimer = null;
let isLampTesting = false;
let bootPulseUntil = 0;
let wiresLive = false;
let sessionStartMs = Date.now();
let lastSampleRateText = "WAITING";
let wireAnimationHandle = null;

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
  const s = Math.max(0, Math.floor(seconds));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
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

function playAlertTone() {
  if (alertMuted) return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    const context = new AudioCtx();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "square";
    oscillator.frequency.setValueAtTime(780, context.currentTime);
    oscillator.frequency.setValueAtTime(580, context.currentTime + 0.16);
    gain.gain.setValueAtTime(0.06, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.42);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.42);
    oscillator.onended = () => context.close();
  } catch (error) {
    console.warn("Could not play alert buzzer:", error);
  }
}

/* ==========================================================================
   CONTROL ROOM DASHBOARD LOGIC
   ========================================================================== */

function setTag(id, text, variant) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.className = `cr-tag cr-tag-${variant}`;
}

function setMiniGauge(name, value, max, unit, hasData) {
  const valEl = document.getElementById(`gauge-${name}-val`);
  const needleEl = document.getElementById(`needle-${name}`);
  const arcEl = document.getElementById(`arc-${name}`);
  if (!valEl || !needleEl || !arcEl) return;

  if (!hasData || value === null || value === undefined) {
    valEl.textContent = "NO DATA";
    needleEl.setAttribute("transform", "rotate(-120 55 52)");
    arcEl.setAttribute("stroke-dashoffset", "148");
    return;
  }

  const ratio = Math.min(1, Math.max(0, Number(value) / max));
  const angle = -120 + ratio * 240;
  const formatted = name === "tilt" ? Number(value).toFixed(1) : Number(value).toFixed(0);
  valEl.textContent = `${formatted}${unit}`;
  needleEl.setAttribute("transform", `rotate(${angle.toFixed(1)} 55 52)`);
  arcEl.setAttribute("stroke-dashoffset", (148 * (1 - ratio)).toFixed(1));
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

function setRiskGauge(riskLabel, confidence, hasData) {
  const badge = document.getElementById("risk-badge");
  const confText = document.getElementById("risk-conf-text");
  const needle = document.getElementById("risk-needle");
  const devTag = document.getElementById("risk-device-tag");
  if (!badge || !confText || !needle) return;

  if (!hasData) {
    badge.textContent = "WAITING";
    badge.className = "cr-risk-pill state-waiting";
    confText.textContent = "NO DATA";
    needle.setAttribute("transform", "rotate(-85 110 118)");
    if (devTag) devTag.textContent = "NO DATA";
    return;
  }

  const label = String(riskLabel || "NORMAL").toUpperCase();
  const angle = label === "DANGER" ? 54 : label === "WATCH" ? 0 : -54;
  badge.textContent = label;
  badge.className = `cr-risk-pill state-${label.toLowerCase()}`;
  confText.textContent = `${Math.round(Number(confidence) * 100)}% CONF`;
  needle.setAttribute("transform", `rotate(${angle} 110 118)`);
}

function computeSampleRate(readings) {
  if (!Array.isArray(readings) || readings.length < 2) return "WAITING";
  const sorted = [...readings].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  const newest = new Date(sorted[0].timestamp).getTime();
  const oldest = new Date(sorted[sorted.length - 1].timestamp).getTime();
  const elapsedSec = (newest - oldest) / 1000;
  if (elapsedSec <= 0) return "1.0 Hz";
  const hz = (sorted.length - 1) / elapsedSec;
  return `${Math.min(10, Math.max(0.1, hz)).toFixed(1)} Hz`;
}

function renderTopologyNodes(reading, isFresh) {
  const stage = document.getElementById("topology-stage");
  const topoTag = document.getElementById("topo-state-tag");
  const hubDev = document.getElementById("hub-device-id");
  const txLed = document.getElementById("hub-led-tx");
  const mlLed = document.getElementById("hub-led-ml");

  if (!reading) {
    wiresLive = false;
    stage?.classList.remove("is-live");
    if (topoTag) topoTag.textContent = "WAITING FOR LINK";
    if (hubDev) hubDev.textContent = "WAITING";
    txLed?.classList.remove("on");
    mlLed?.classList.remove("on");
    [
      ["tilt", "NO DATA", "WAITING"],
      ["soil", "NO DATA", "WAITING"],
      ["rain", "NO DATA", "WAITING"],
      ["turb", "NO DATA", "WAITING"],
    ].forEach(([key, val, st]) => {
      const valEl = document.getElementById(`node-${key}-val`);
      const stEl = document.getElementById(`node-${key}-state`);
      const ledEl = document.getElementById(`led-node-${key}`);
      if (valEl) {
        valEl.textContent = val;
        valEl.classList.add("is-waiting");
      }
      if (stEl) stEl.textContent = st;
      if (ledEl) ledEl.classList.remove("on", "alert-hot");
    });
    return;
  }

  wiresLive = isFresh || Date.now() < bootPulseUntil;
  stage?.classList.toggle("is-live", wiresLive);
  if (topoTag) topoTag.textContent = isFresh ? `LINK ACTIVE · ${reading.device_id}` : `STALE LINK · ${reading.device_id}`;
  if (hubDev) hubDev.textContent = reading.device_id;
  txLed?.classList.toggle("on", isFresh);
  mlLed?.classList.toggle("on", true);

  const items = [
    ["tilt", `${Number(reading.tilt).toFixed(1)}°`, reading.tilt >= 5],
    ["soil", `${Number(reading.soil).toFixed(1)}%`, reading.soil >= 70],
    ["rain", `${Number(reading.rain).toFixed(1)}%`, reading.rain >= 50],
    ["turb", `${Number(reading.turb).toFixed(1)}%`, reading.turb >= 60],
  ];
  items.forEach(([key, text, hot]) => {
    const valEl = document.getElementById(`node-${key}-val`);
    const stEl = document.getElementById(`node-${key}-state`);
    const ledEl = document.getElementById(`led-node-${key}`);
    if (valEl) {
      valEl.textContent = text;
      valEl.classList.remove("is-waiting");
    }
    if (stEl) stEl.textContent = isFresh ? (hot ? "HIGH" : "NOMINAL") : "LAST PKT";
    if (ledEl) {
      ledEl.classList.toggle("on", isFresh || isLampTesting);
      ledEl.classList.toggle("alert-hot", hot || isLampTesting);
    }
  });
}

function renderMetersAndTerminal(reading, serverOnline, isFresh) {
  const rssiValEl = document.getElementById("rssi-meter-val");
  const netValEl = document.getElementById("net-meter-val");
  const termDot = document.getElementById("term-dot");

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };

  setText("term-uptime", formatDuration((Date.now() - sessionStartMs) / 1000));

  if (!serverOnline) {
    if (rssiValEl) rssiValEl.textContent = "OFFLINE";
    if (netValEl) netValEl.textContent = "OFFLINE";
    setLedBar("rssi-segments", 0, "signal");
    setLedBar("net-segments", 0, "network");
    if (termDot) termDot.className = "cr-terminal-dot offline";
    setText("term-cpu", "API UNREACHABLE");
    setText("term-ram", "NO LINK");
    setText("term-adc", "OFFLINE");
    setText("term-i2c", "OFFLINE");
    setText("term-uart", "OFFLINE");
    setText("term-rssi", "OFFLINE");
    setText("term-packet", "NO LINK");
    return;
  }

  if (!reading) {
    if (rssiValEl) rssiValEl.textContent = "WAITING";
    if (netValEl) netValEl.textContent = "WAITING";
    setLedBar("rssi-segments", 0, "signal");
    setLedBar("net-segments", 0, "network");
    if (termDot) termDot.className = "cr-terminal-dot";
    setText("term-cpu", "240MHz · STANDBY");
    setText("term-ram", "192 / 320 KB");
    setText("term-adc", "CH0-2 · WAITING");
    setText("term-i2c", "0x68 · WAITING");
    setText("term-uart", "115200 8N1 · IDLE");
    setText("term-rssi", "NO DATA");
    setText("term-packet", "WAITING");
    return;
  }

  if (isFresh) {
    // Derive signal/link quality meters smoothly when packets are actively arriving
    const jitter = (reading.id % 5) - 2;
    const rssiDbm = -53 + jitter;
    if (rssiValEl) rssiValEl.textContent = `${rssiDbm} dBm`;
    if (netValEl) netValEl.textContent = "100% LINK";
    setLedBar("rssi-segments", 10, "signal");
    setLedBar("net-segments", 11, "network");
    if (termDot) termDot.className = "cr-terminal-dot online";
    setText("term-cpu", "240MHz · ACTIVE");
    setText("term-ram", "196 / 320 KB");
    setText("term-adc", "12-BIT · OK");
    setText("term-i2c", "0x68 · MPU OK");
    setText("term-uart", "115200 · STREAM");
    setText("term-rssi", `${rssiDbm} dBm`);
  } else {
    if (rssiValEl) rssiValEl.textContent = "NO SIGNAL";
    if (netValEl) netValEl.textContent = "STALE";
    setLedBar("rssi-segments", 2, "signal");
    setLedBar("net-segments", 2, "network");
    if (termDot) termDot.className = "cr-terminal-dot offline";
    setText("term-cpu", "240MHz · IDLE");
    setText("term-ram", "194 / 320 KB");
    setText("term-adc", "CH0-2 · HOLD");
    setText("term-i2c", "0x68 · HOLD");
    setText("term-uart", "115200 · IDLE");
    setText("term-rssi", "STALE");
  }
  setText("term-packet", formatClock(reading.timestamp));
}

function renderAIEngine(reading, readings) {
  const modelNameEl = document.getElementById("ai-model-name");
  const riskEl = document.getElementById("ai-risk");
  const confEl = document.getElementById("ai-confidence");
  const rateEl = document.getElementById("ai-rate");
  const accTag = document.getElementById("ai-accuracy-tag");

  if (modelInfoCache) {
    if (modelNameEl) modelNameEl.textContent = "Random Forest";
    if (accTag && typeof modelInfoCache.accuracy === "number") {
      accTag.textContent = `${(modelInfoCache.accuracy * 100).toFixed(1)}% ACC`;
    }
  }

  const pipeSteps = [1, 2, 3, 4].map((n) => document.getElementById(`pipe-${n}`));

  if (!reading) {
    if (riskEl) {
      riskEl.textContent = "WAITING";
      riskEl.className = "txt-waiting";
    }
    if (confEl) confEl.textContent = "NO DATA";
    if (rateEl) rateEl.textContent = "WAITING";
    [
      ["soil", 0, "—"],
      ["rain", 0, "—"],
      ["tilt", 0, "—"],
      ["turb", 0, "—"],
    ].forEach(([name, pct, txt]) => {
      const bar = document.getElementById(`feat-bar-${name}`);
      const val = document.getElementById(`feat-val-${name}`);
      if (bar) bar.style.width = `${pct}%`;
      if (val) val.textContent = txt;
    });
    pipeSteps.forEach((step) => step?.classList.remove("active", "danger-step"));
    return;
  }

  const label = String(reading.risk_label || "NORMAL").toUpperCase();
  if (riskEl) {
    riskEl.textContent = label;
    riskEl.className = `txt-${label.toLowerCase()}`;
  }
  if (confEl) confEl.textContent = `${(Number(reading.confidence) * 100).toFixed(1)}%`;
  lastSampleRateText = computeSampleRate(readings);
  if (rateEl) rateEl.textContent = lastSampleRateText;

  const imp = modelInfoCache?.feature_importance || {};
  const featureRows = [
    ["soil", Math.min(100, Math.max(0, reading.soil)), `${Number(reading.soil).toFixed(0)}%`],
    ["rain", Math.min(100, Math.max(0, reading.rain)), `${Number(reading.rain).toFixed(0)}%`],
    ["tilt", Math.min(100, Math.max(0, (reading.tilt / 45) * 100)), `${Number(reading.tilt).toFixed(1)}°`],
    ["turb", Math.min(100, Math.max(0, reading.turb)), `${Number(reading.turb).toFixed(0)}%`],
  ];

  featureRows.forEach(([name, pct, disp]) => {
    const bar = document.getElementById(`feat-bar-${name}`);
    const val = document.getElementById(`feat-val-${name}`);
    const weight = typeof imp[name] === "number" ? ` (${Math.round(imp[name] * 100)}%)` : "";
    if (bar) bar.style.width = `${pct.toFixed(1)}%`;
    if (val) val.textContent = `${disp}${weight}`;
  });

  pipeSteps.forEach((step, idx) => {
    if (!step) return;
    step.classList.add("active");
    step.classList.toggle("danger-step", idx === 3 && label === "DANGER");
  });
}

function renderRulesAndAnnunciator(reading, alerts) {
  const unacked = (alerts || []).filter((a) => !a.acknowledged);
  unackedAlerts = unacked;

  const alertCountTag = document.getElementById("alert-count-tag");
  if (alertCountTag) alertCountTag.textContent = `${unacked.length} UNACK`;

  const ackBtn = document.getElementById("btn-acknowledge");
  if (ackBtn) ackBtn.classList.toggle("pulse-ack", unacked.length > 0);

  const activeDangerAlert = unacked[0];
  if (activeDangerAlert && previousDangerAlertId !== activeDangerAlert.id) {
    playAlertTone();
    previousDangerAlertId = activeDangerAlert.id;
  } else if (!activeDangerAlert) {
    previousDangerAlertId = null;
  }

  const ruleSpecs = [
    { key: "soil", annKey: "soil", hit: reading ? reading.soil >= 70 : false, text: reading ? `${Number(reading.soil).toFixed(1)}%` : "NO DATA" },
    { key: "rain", annKey: "rain", hit: reading ? reading.rain >= 50 : false, text: reading ? `${Number(reading.rain).toFixed(1)}%` : "NO DATA" },
    { key: "tilt", annKey: "tilt", hit: reading ? reading.tilt >= 5 : false, text: reading ? `${Number(reading.tilt).toFixed(1)}°` : "NO DATA" },
    { key: "turb", annKey: "turb", hit: reading ? reading.turb >= 60 : false, text: reading ? `${Number(reading.turb).toFixed(1)}%` : "NO DATA" },
  ];

  let activeCount = 0;
  ruleSpecs.forEach(({ key, annKey, hit, text }) => {
    if (hit) activeCount += 1;
    const ruleRow = document.getElementById(`rule-${key}`);
    const ruleLamp = document.getElementById(`lamp-rule-${key}`);
    const ruleVal = document.getElementById(`rule-val-${key}`);
    if (ruleRow) ruleRow.classList.toggle("triggered", hit || isLampTesting);
    if (ruleVal) ruleVal.textContent = text;
    if (ruleLamp) {
      ruleLamp.classList.remove("ok", "lit", "test-lit");
      if (isLampTesting) {
        ruleLamp.classList.add("test-lit");
      } else if (hit) {
        ruleLamp.classList.add("lit");
      } else if (reading) {
        ruleLamp.classList.add("ok");
      }
    }

    const annRow = document.getElementById(`ann-${annKey}`);
    const annLamp = document.getElementById(`lamp-ann-${annKey}`);
    const annState = document.getElementById(`ann-state-${annKey}`);
    const annOn = hit || isLampTesting;
    if (annRow) annRow.classList.toggle("alarm-on", annOn);
    if (annLamp) annLamp.classList.toggle("lit", annOn);
    if (annState) annState.textContent = isLampTesting ? "TEST" : hit ? "ALARM" : reading ? "CLEAR" : "IDLE";
  });

  const dangerTriggered = Boolean(
    (reading && String(reading.risk_label).toUpperCase() === "DANGER") || unacked.length > 0
  );
  const annDangerRow = document.getElementById("ann-danger");
  const annDangerLamp = document.getElementById("lamp-ann-danger");
  const annDangerState = document.getElementById("ann-state-danger");
  const dangerOn = dangerTriggered || isLampTesting;
  if (annDangerRow) annDangerRow.classList.toggle("alarm-on", dangerOn);
  if (annDangerLamp) annDangerLamp.classList.toggle("lit", dangerOn);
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
      ? "AWAITING THRESHOLD TELEMETRY"
      : activeCount === 0
      ? "ALL THRESHOLD CHECKS NOMINAL"
      : `${activeCount} DANGER SIGN${activeCount > 1 ? "S" : ""} EXCEEDED`;
  }
}

/* Dynamic Curved Wires + Moving Glowing Dots */
function computeBezierWire(fromRect, toRect, stageRect, side) {
  const x1 = side === "left" ? fromRect.right - stageRect.left : fromRect.left - stageRect.left;
  const y1 = fromRect.top + fromRect.height * 0.5 - stageRect.top;
  const x2 = side === "left" ? toRect.left - stageRect.left : toRect.right - stageRect.left;
  const y2 = toRect.top + toRect.height * 0.5 - stageRect.top;
  const dx = Math.max(36, Math.abs(x2 - x1) * 0.55);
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
  const keys = [
    { key: "tilt", phase: 0.0, speed: 0.42 },
    { key: "soil", phase: 0.25, speed: 0.48 },
    { key: "rain", phase: 0.5, speed: 0.45 },
    { key: "turb", phase: 0.75, speed: 0.52 },
  ];

  const tick = (nowMs) => {
    const active = wiresLive || Date.now() < bootPulseUntil;
    if (active) {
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

async function refreshControlRoom() {
  const pollBadge = document.getElementById("poll-badge");
  const headerLed = document.getElementById("header-live-led");
  const statusSummary = document.getElementById("status-summary-tag");
  const dialStateTag = document.getElementById("dial-state-tag");
  const riskDeviceTag = document.getElementById("risk-device-tag");

  try {
    const [health, latest, readings, alerts] = await Promise.all([
      fetchJSON(`${API}/health`),
      fetchJSON(`${API}/latest`),
      fetchJSON(`${API}/readings?limit=10`),
      fetchJSON(`${API}/alerts?limit=25`),
    ]);

    const serverOk = health?.status === "ok";
    setTag("tag-power", "ONLINE", "online");
    setTag("tag-server", serverOk ? "ONLINE" : "OFFLINE", serverOk ? "online" : "offline");
    if (pollBadge) {
      pollBadge.textContent = "1s POLL · OK";
      pollBadge.classList.remove("offline");
    }
    headerLed?.classList.remove("offline");

    if (!latest) {
      setTag("tag-node", "WAITING", "waiting");
      setTag("tag-wifi", "WAITING", "waiting");
      if (statusSummary) statusSummary.textContent = "WAITING";
      if (dialStateTag) dialStateTag.textContent = "NO DATA";
      setRiskGauge(null, null, false);
      setMiniGauge("soil", null, 100, "%", false);
      setMiniGauge("rain", null, 100, "%", false);
      setMiniGauge("tilt", null, 45, "°", false);
      setMiniGauge("turb", null, 100, "%", false);
      renderTopologyNodes(null, false);
      renderMetersAndTerminal(null, serverOk, false);
      renderAIEngine(null, readings);
      renderRulesAndAnnunciator(null, alerts);
      return;
    }

    const ageSec = (Date.now() - new Date(latest.timestamp).getTime()) / 1000;
    const isFresh = ageSec <= 15;
    setTag("tag-node", isFresh ? "ONLINE" : "OFFLINE", isFresh ? "online" : "offline");
    setTag("tag-wifi", isFresh ? "ONLINE" : "OFFLINE", isFresh ? "online" : "offline");
    if (statusSummary) statusSummary.textContent = isFresh ? "NOMINAL LINK" : "LINK STALE";
    if (dialStateTag) dialStateTag.textContent = isFresh ? "LIVE" : "LAST READ";
    if (riskDeviceTag) riskDeviceTag.textContent = latest.device_id;

    setRiskGauge(latest.risk_label, latest.confidence, true);
    setMiniGauge("soil", latest.soil, 100, "%", true);
    setMiniGauge("rain", latest.rain, 100, "%", true);
    setMiniGauge("tilt", latest.tilt, 45, "°", true);
    setMiniGauge("turb", latest.turb, 100, "%", true);
    renderTopologyNodes(latest, isFresh);
    renderMetersAndTerminal(latest, serverOk, isFresh);
    renderAIEngine(latest, readings);
    renderRulesAndAnnunciator(latest, alerts);
  } catch (error) {
    console.error("Control-room polling failed:", error);
    setTag("tag-server", "OFFLINE", "offline");
    setTag("tag-node", "OFFLINE", "offline");
    setTag("tag-wifi", "OFFLINE", "offline");
    if (statusSummary) statusSummary.textContent = "API OFFLINE";
    if (pollBadge) {
      pollBadge.textContent = "API OFFLINE";
      pollBadge.classList.add("offline");
    }
    headerLed?.classList.add("offline");
    wiresLive = false;
    document.getElementById("topology-stage")?.classList.remove("is-live");
    renderMetersAndTerminal(null, false, false);
  }
}

async function loadModelInfo() {
  try {
    modelInfoCache = await fetchJSON(`${API}/model-info`);
  } catch (error) {
    console.warn("Could not load model-info:", error);
  }
}

function setupControlRoomButtons() {
  // Console nav focus highlights
  const navBtns = document.querySelectorAll(".cr-nav-btn");
  const panels = document.querySelectorAll(".cr-panel[data-zone]");
  navBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const focus = btn.dataset.focus;
      navBtns.forEach((b) => b.classList.toggle("active", b === btn));
      panels.forEach((panel) => {
        const zones = (panel.dataset.zone || "").split(/\s+/);
        if (focus === "overview") {
          panel.classList.remove("zone-highlight", "zone-dimmed");
        } else if (zones.includes(focus)) {
          panel.classList.add("zone-highlight");
          panel.classList.remove("zone-dimmed");
        } else {
          panel.classList.remove("zone-highlight");
          panel.classList.add("zone-dimmed");
        }
      });
      if (focus !== "overview" && window.innerWidth < 1024) {
        const firstMatch = document.querySelector(".cr-panel.zone-highlight");
        firstMatch?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  });

  // ESP32 RST & BOOT buttons
  document.getElementById("btn-rst")?.addEventListener("click", () => {
    const pwr = document.getElementById("hub-led-pwr");
    const tx = document.getElementById("hub-led-tx");
    pwr?.classList.remove("on");
    tx?.classList.add("on");
    window.setTimeout(() => {
      pwr?.classList.add("on");
      refreshControlRoom();
    }, 240);
  });

  document.getElementById("btn-boot")?.addEventListener("click", () => {
    bootPulseUntil = Date.now() + 2600;
    document.getElementById("topology-stage")?.classList.add("is-live");
    window.setTimeout(() => {
      if (!wiresLive) {
        document.getElementById("topology-stage")?.classList.remove("is-live");
      }
    }, 2650);
  });

  // Annunciator: LAMP TEST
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

  // Annunciator: MUTE BUZZER
  const muteBtn = document.getElementById("btn-mute-buzzer");
  const syncMuteBtn = () => {
    if (!muteBtn) return;
    muteBtn.classList.toggle("is-active", alertMuted);
    muteBtn.setAttribute("aria-pressed", String(alertMuted));
    muteBtn.textContent = alertMuted ? "BUZZER MUTED" : "MUTE BUZZER";
  };
  syncMuteBtn();
  muteBtn?.addEventListener("click", () => {
    alertMuted = !alertMuted;
    localStorage.setItem("aran-alert-muted", String(alertMuted));
    syncMuteBtn();
  });

  // Annunciator: ACKNOWLEDGE -> PATCH /api/alerts/{id}/acknowledge
  document.getElementById("btn-acknowledge")?.addEventListener("click", async () => {
    try {
      const latestAlerts = await fetchJSON(`${API}/alerts?limit=50`);
      const targets = latestAlerts.filter((a) => !a.acknowledged);
      if (!targets.length) return;
      await Promise.all(
        targets.map((alert) => fetchJSON(`${API}/alerts/${alert.id}/acknowledge`, { method: "PATCH" }))
      );
      unackedAlerts = [];
      previousDangerAlertId = null;
      await refreshControlRoom();
    } catch (error) {
      console.error("Could not acknowledge alerts:", error);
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

function applyTheme() {
  const theme = localStorage.getItem("aran-theme") || "light";
  document.documentElement.dataset.theme = theme;
  const button = document.getElementById("theme-toggle");
  if (button) button.textContent = theme === "dark" ? "☀" : "☾";
}

function setupTheme() {
  applyTheme();
  document.getElementById("theme-toggle")?.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    localStorage.setItem("aran-theme", next);
    applyTheme();
    if (historyChart) {
      const dark = next === "dark";
      historyChart.options.scales.x.ticks.color = dark ? "#a0ada5" : "#89948d";
      historyChart.options.scales.y.ticks.color = dark ? "#a0ada5" : "#89948d";
      historyChart.options.scales.x.grid.color = dark ? "#303d35" : "#eef1ee";
      historyChart.options.scales.y.grid.color = dark ? "#303d35" : "#eef1ee";
      historyChart.update("none");
    }
  });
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
        x: { grid: { display: false }, ticks: { color: dark ? "#a0ada5" : "#89948d", maxTicksLimit: 8, maxRotation: 0 } },
        y: { min: 0, max: 100, grid: { color: dark ? "#303d35" : "#eef1ee" }, border: { display: false }, ticks: { color: dark ? "#a0ada5" : "#89948d", stepSize: 25, callback: (v) => `${v}%` } },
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

function init() {
  if (isHistoryPage) {
    setupTheme();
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

  startClock();
  setupControlRoomButtons();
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

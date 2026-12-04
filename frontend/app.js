/* Dashboard behavior shared by the live overview and history page. */
"use strict";

const API = "/api";
const isHistoryPage = document.body.dataset.page === "history";
const chartColors = { soil: "#58a77b", rain: "#72a8cf", turb: "#998ac1" };
let liveChart;
let historyChart;
let currentAlertId = null;
let alertMuted = localStorage.getItem("aran-alert-muted") === "true";
let previousDangerAlertId = null;

function localTime(value) {
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatClock(value) {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

async function fetchJSON(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Request failed (${response.status}): ${detail}`);
  }
  return response.json();
}

function setConnection(online) {
  const label = document.getElementById("connection-label");
  if (label) label.textContent = online ? "Connected · receiving data" : "API connection unavailable";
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
    if (liveChart) updateChartTheme(liveChart);
    if (historyChart) updateChartTheme(historyChart);
  });
}

function updateChartTheme(chart) {
  const dark = document.documentElement.dataset.theme === "dark";
  chart.options.scales.x.ticks.color = dark ? "#a0ada5" : "#89948d";
  chart.options.scales.y.ticks.color = dark ? "#a0ada5" : "#89948d";
  chart.options.scales.x.grid.color = dark ? "#303d35" : "#eef1ee";
  chart.options.scales.y.grid.color = dark ? "#303d35" : "#eef1ee";
  chart.update("none");
}

function makeChart(canvas, datasets, maxTicks = 7) {
  if (!canvas || typeof Chart === "undefined") return null;
  const dark = document.documentElement.dataset.theme === "dark";
  return new Chart(canvas, {
    type: "line",
    data: { labels: [], datasets: datasets.map((item) => ({
      label: item.label,
      data: [],
      borderColor: item.color,
      backgroundColor: item.color + "18",
      borderWidth: 2,
      pointRadius: 0,
      pointHoverRadius: 4,
      tension: .36,
      fill: false,
    })) },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { intersect: false, mode: "index" },
      plugins: { legend: { display: false }, tooltip: { backgroundColor: dark ? "#26332c" : "#1d2925", padding: 10, titleFont: { family: "DM Sans", size: 10 }, bodyFont: { family: "DM Sans", size: 10 } } },
      scales: {
        x: { grid: { display: false }, ticks: { color: dark ? "#a0ada5" : "#89948d", maxTicksLimit: maxTicks, maxRotation: 0, font: { family: "DM Sans", size: 9 } } },
        y: { min: 0, max: 100, grid: { color: dark ? "#303d35" : "#eef1ee" }, border: { display: false }, ticks: { color: dark ? "#a0ada5" : "#89948d", stepSize: 25, font: { family: "DM Sans", size: 9 }, callback: (value) => `${value}%` } },
      },
    },
  });
}

function sortOldestFirst(readings) {
  return [...readings].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
}

function setChartData(chart, readings) {
  if (!chart) return;
  const ordered = sortOldestFirst(readings);
  chart.data.labels = ordered.map((item) => formatClock(item.timestamp));
  chart.data.datasets[0].data = ordered.map((item) => item.soil);
  chart.data.datasets[1].data = ordered.map((item) => item.rain);
  chart.data.datasets[2].data = ordered.map((item) => item.turb);
  chart.update("none");
}

function renderLatest(reading) {
  if (!reading) return;
  const label = reading.risk_label;
  const statusCard = document.getElementById("status-card");
  statusCard.classList.remove("risk-watch", "risk-danger");
  if (label === "WATCH") statusCard.classList.add("risk-watch");
  if (label === "DANGER") statusCard.classList.add("risk-danger");
  document.getElementById("risk-label").textContent = label;
  document.getElementById("risk-icon").textContent = label === "DANGER" ? "!" : label === "WATCH" ? "⌁" : "✓";
  document.getElementById("risk-caption").textContent = label === "DANGER" ? "Immediate slope assessment advised" : label === "WATCH" ? "Conditions require closer observation" : "Slope conditions are within normal range";
  document.getElementById("confidence-value").textContent = `${Math.round(reading.confidence * 100)}%`;
  document.getElementById("confidence-bar").style.width = `${Math.min(100, Math.max(0, reading.confidence * 100))}%`;
  document.getElementById("device-label").textContent = `DEVICE ${reading.device_id}`;
  document.getElementById("updated-at").textContent = formatClock(reading.timestamp);
  [
    ["soil", reading.soil, 100],
    ["rain", reading.rain, 100],
    ["tilt", reading.tilt, 45],
    ["turb", reading.turb, 100],
  ].forEach(([name, value, max]) => {
    document.getElementById(`${name}-value`).textContent = Number(value).toFixed(name === "tilt" ? 1 : 0);
    document.getElementById(`${name}-bar`).style.width = `${Math.min(100, Math.max(0, value / max * 100))}%`;
  });
}

function playAlertTone() {
  if (alertMuted || !window.AudioContext) return;
  try {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 720;
    gain.gain.setValueAtTime(.08, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, context.currentTime + .45);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + .45);
    oscillator.onended = () => context.close();
  } catch (error) {
    console.warn("Could not play alert sound:", error);
  }
}

function renderAlertBanner(alert) {
  const banner = document.getElementById("alert-banner");
  if (!banner) return;
  currentAlertId = alert ? alert.id : null;
  if (!alert) {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.remove("hidden");
  document.getElementById("alert-message").textContent = alert.message;
  const muteButton = document.getElementById("mute-alert");
  muteButton.textContent = alertMuted ? "Unmute sound" : "Mute sound";
  muteButton.setAttribute("aria-pressed", String(alertMuted));
  if (previousDangerAlertId !== alert.id) playAlertTone();
  previousDangerAlertId = alert.id;
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function renderRecentAlerts(alerts, targetId) {
  const target = document.getElementById(targetId);
  if (!target) return;
  if (!alerts.length) {
    target.innerHTML = '<div class="empty-state"><span>✓</span><strong>All quiet here</strong><small>Risk alerts will appear here.</small></div>';
    return;
  }
  target.innerHTML = alerts.slice(0, 4).map((alert) => `
    <div class="alert-item">
      <span class="alert-item-icon">!</span>
      <span class="alert-item-copy"><strong>${escapeHTML(alert.message)}</strong><small>${localTime(alert.timestamp)}</small></span>
      <span class="alert-state">${alert.acknowledged ? "ACKNOWLEDGED" : "NEW"}</span>
    </div>`).join("");
}

async function refreshOverview() {
  try {
    const [latest, readings, alerts] = await Promise.all([
      fetchJSON(`${API}/latest`),
      fetchJSON(`${API}/readings?limit=60`),
      fetchJSON(`${API}/alerts?limit=8`),
    ]);
    setConnection(true);
    if (latest) renderLatest(latest);
    setChartData(liveChart, readings);
    const currentAlert = alerts.find((alert) => !alert.acknowledged);
    renderAlertBanner(currentAlert);
    renderRecentAlerts(alerts, "recent-alerts");
  } catch (error) {
    setConnection(false);
    console.error("Could not refresh the dashboard:", error);
  }
}

async function loadModelInfo() {
  try {
    const info = await fetchJSON(`${API}/model-info`);
    document.getElementById("model-type").textContent = info.model_type;
    document.getElementById("model-accuracy").textContent = `${(info.accuracy * 100).toFixed(1)}% ACCURACY`;
    const entries = Object.entries(info.feature_importance).sort((a, b) => b[1] - a[1]);
    document.getElementById("importance-list").innerHTML = entries.map(([name, value]) => `
      <div class="importance-row"><span class="importance-name">${escapeHTML(name)}</span><span class="importance-track"><span style="width:${Math.max(0, Math.min(100, value * 100))}%"></span></span><span class="importance-value">${(value * 100).toFixed(0)}%</span></div>`).join("");
  } catch (error) {
    document.getElementById("importance-list").innerHTML = '<div class="loading-line">Model details are unavailable.</div>';
    console.error("Could not load model details:", error);
  }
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
  try {
    const query = filterURL();
    const [readings, alerts] = await Promise.all([
      fetchJSON(`${API}/readings?limit=1000${query ? `&${query.slice(1)}` : ""}`),
      fetchJSON(`${API}/alerts?limit=100`),
    ]);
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
    if (historyChart) setChartData(historyChart, ordered);
    document.getElementById("export-link").href = `/api/export.csv${query}`;
    renderRecentAlerts(alerts, "history-alerts");
    setConnection(true);
  } catch (error) {
    tbody.innerHTML = '<tr><td class="table-message" colspan="8">Could not load readings. Check the API connection.</td></tr>';
    setConnection(false);
    console.error("Could not load reading history:", error);
  }
}

function setupAlertActions() {
  document.getElementById("mute-alert")?.addEventListener("click", () => {
    alertMuted = !alertMuted;
    localStorage.setItem("aran-alert-muted", String(alertMuted));
    const button = document.getElementById("mute-alert");
    button.textContent = alertMuted ? "Unmute sound" : "Mute sound";
    button.setAttribute("aria-pressed", String(alertMuted));
  });
  document.getElementById("ack-alert")?.addEventListener("click", async () => {
    if (!currentAlertId) return;
    try {
      await fetchJSON(`${API}/alerts/${currentAlertId}/acknowledge`, { method: "PATCH" });
      document.getElementById("alert-banner").classList.add("hidden");
      currentAlertId = null;
      previousDangerAlertId = null;
      await refreshOverview();
    } catch (error) {
      console.error("Could not acknowledge alert:", error);
    }
  });
}

function setupHistoryFilters() {
  document.getElementById("apply-filter")?.addEventListener("click", loadHistory);
  document.getElementById("clear-filter")?.addEventListener("click", () => {
    document.getElementById("date-from").value = "";
    document.getElementById("date-to").value = "";
    loadHistory();
  });
  ["date-from", "date-to"].forEach((id) => {
    document.getElementById(id)?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") loadHistory();
    });
  });
}

function init() {
  setupTheme();
  if (isHistoryPage) {
    historyChart = makeChart(document.getElementById("history-chart"), [
      { label: "Soil moisture", color: chartColors.soil },
      { label: "Rain intensity", color: chartColors.rain },
      { label: "Runoff turbidity", color: chartColors.turb },
    ], 8);
    setupHistoryFilters();
    loadHistory();
  } else {
    liveChart = makeChart(document.getElementById("live-chart"), [
      { label: "Soil moisture", color: chartColors.soil },
      { label: "Rain intensity", color: chartColors.rain },
      { label: "Runoff turbidity", color: chartColors.turb },
    ]);
    setupAlertActions();
    refreshOverview();
    loadModelInfo();
    window.setInterval(refreshOverview, 1000);
  }
}

document.addEventListener("DOMContentLoaded", init);

console.log("DrainWatch UI build: chart-fix-3");
/* ============================================================
   Municipal Drainage Control Center — Application Logic
   Talks to the DrainWatch backend (REST + Server-Sent Events).
   ============================================================ */

(function () {
  "use strict";

  /* ---------------------------------------------------------
     1. STATUS LOGIC
  --------------------------------------------------------- */
  function getStatus(level) {
    if (level <= 50) return "safe";
    if (level <= 75) return "moderate";
    return "danger";
  }
  const STATUS_LABEL = { safe: "SAFE", moderate: "MODERATE", danger: "DANGER" };
  const STATUS_ICON = { safe: "🟢", moderate: "🟡", danger: "🔴" };

  function fmtTime(d) {
    return d.toLocaleString("en-IN", {
      day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit"
    });
  }
  function ago(d) {
    const s = Math.floor((Date.now() - d.getTime()) / 1000);
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    return Math.floor(s / 3600) + "h ago";
  }
  function rand(min, max) { return Math.round(min + Math.random() * (max - min)); }

  /* ---------------------------------------------------------
     2. DATA — loaded from the backend, kept live via SSE
  --------------------------------------------------------- */
  let locations = [];
  let alerts = [];
  let currentUser = null;

  function normLoc(l) {
    return Object.assign({}, l, {
      lastUpdated: new Date(l.lastUpdated),
      history: (l.history || []).map((p) => ({ t: new Date(p.t), level: p.level }))
    });
  }
  function normAlert(a) { return Object.assign({}, a, { time: new Date(a.time) }); }
  function upsertLocation(raw) {
    const n = normLoc(raw);
    const i = locations.findIndex((l) => l.id === n.id);
    if (i === -1) locations.push(n); else locations[i] = n;
    return n;
  }

  /* ---- API helper ---- */
  const TOKEN_KEY = "drainwatch_token";
  function getToken() { return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY); }
  function storeToken(t, remember) {
    clearToken();
    (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, t);
  }
  function clearToken() { localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); }

  /* Where is the backend? Normally the same server that served this page. If the page was
     opened from a file or another dev server (Live Server etc.) we fall back to localhost:3000.
     You can force it with:  <script>window.DRAINWATCH_API = "http://my-server:3000"</script> */
  const DEFAULT_BACKEND = "http://localhost:3000";
  const baseReady = (async function () {
    if (window.DRAINWATCH_API) return window.DRAINWATCH_API.replace(/\/+$/, "");
    if (location.protocol === "file:") return DEFAULT_BACKEND;
    try {
      const r = await fetch("/api/health");
      if (r.ok && (r.headers.get("content-type") || "").includes("json")) return "";
    } catch (e) { /* fall through */ }
    return DEFAULT_BACKEND;
  })();
  let apiBase = "";
  baseReady.then((b) => { apiBase = b; });

  const SERVER_DOWN_MSG =
    "Cannot reach the DrainWatch server. Start it with:  cd backend && node server.js  — then open http://localhost:3000";

  async function api(method, path, body) {
    await baseReady;
    const headers = {};
    const token = getToken();
    if (token) headers.Authorization = "Bearer " + token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res;
    try {
      res = await fetch(apiBase + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new Error(SERVER_DOWN_MSG);
    }
    if (res.status === 401 && path !== "/api/login") {
      handleSessionExpired();
      throw new Error("Session expired — please sign in again.");
    }
    const isJson = (res.headers.get("content-type") || "").includes("json");
    if (!isJson && !res.ok) throw new Error(SERVER_DOWN_MSG);   // some other web server answered
    const data = isJson ? await res.json() : await res.blob();
    if (!res.ok) throw new Error((isJson && data.error) || "Request failed (" + res.status + ")");
    return data;
  }

  function showToast(msg) {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3600);
  }

  /* ---------------------------------------------------------
     3. SETTINGS (stored on the server)
  --------------------------------------------------------- */
  function defaultSettings() {
    return {
      municipality: "Municipal Corporation",
      dangerAlerts: true,
      moderateAlerts: true,
      demoMode: true,
      darkMode: false
    };
  }
  let settings = defaultSettings();

  function applySettingsToUI() {
    document.getElementById("setMunicipality").value = settings.municipality;
    document.getElementById("setDangerAlerts").checked = settings.dangerAlerts;
    document.getElementById("setModerateAlerts").checked = settings.moderateAlerts;
    document.getElementById("setDemoMode").checked = settings.demoMode;
    document.getElementById("setDarkMode").checked = settings.darkMode;
    document.body.classList.toggle("dark", settings.darkMode);
    document.querySelector(".panel-simulator").style.display = settings.demoMode ? "" : "none";
    document.querySelector(".topbar-eyebrow").textContent = settings.municipality;
  }

  /* ---------------------------------------------------------
     4. LOGIN / LOGOUT / LIVE CONNECTION
  --------------------------------------------------------- */
  const loginScreen = document.getElementById("loginScreen");
  const appShell = document.getElementById("appShell");
  const loginError = document.getElementById("loginError");

  function loadState(state) {
    currentUser = state.user;
    settings = Object.assign(defaultSettings(), state.settings);
    locations = state.locations.map(normLoc);
    alerts = state.alerts.map(normAlert);
  }

  async function enterApp() {
    const state = await api("GET", "/api/state");
    loadState(state);
    loginScreen.classList.add("hidden");
    appShell.classList.remove("hidden");
    initApp();
    connectEvents();
  }

  document.getElementById("loginForm").addEventListener("submit", async function (e) {
    e.preventDefault();
    const email = document.getElementById("loginEmail").value.trim();
    const password = document.getElementById("loginPassword").value;
    if (!email || !password) return;
    const remember = document.getElementById("rememberTerminal").checked;
    const btn = this.querySelector("button[type=submit]");
    btn.disabled = true;
    loginError.classList.add("hidden");
    document.getElementById("loginNotice").classList.add("hidden");
    try {
      const r = await api("POST", "/api/login", { email, password, remember });
      storeToken(r.token, remember);
      await enterApp();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("forgotLink").addEventListener("click", function (e) {
    e.preventDefault();
    showToast("Contact your system administrator to reset your password.");
  });

  function logout(message) {
    clearToken();
    if (events) { events.close(); events = null; }
    locations = []; alerts = []; currentUser = null;
    appShell.classList.add("hidden");
    loginScreen.classList.remove("hidden");
    document.getElementById("loginPassword").value = "";
    goToPage("dashboard");
    if (message) {
      loginError.textContent = message;
      loginError.classList.remove("hidden");
    }
  }
  function handleSessionExpired() {
    if (!appShell.classList.contains("hidden") || getToken()) logout("Session expired — please sign in again.");
  }
  document.getElementById("logoutBtn").addEventListener("click", function () { logout(); });

  /* ---- live updates (Server-Sent Events) ---- */
  let events = null;
  let wasDown = false;

  function setConnection(online) {
    document.getElementById("systemOnline").classList.toggle("offline", !online);
    document.getElementById("connText").textContent = online ? "System Online" : "Reconnecting…";
  }

  function connectEvents() {
    if (events) events.close();
    events = new EventSource(apiBase + "/api/events?token=" + encodeURIComponent(getToken() || ""));
    events.addEventListener("reading", (e) => onReading(JSON.parse(e.data)));
    events.addEventListener("alerts", (e) => { alerts = JSON.parse(e.data).map(normAlert); renderAlerts(); });
    events.addEventListener("settings", (e) => {
      settings = Object.assign({}, settings, JSON.parse(e.data), { darkMode: settings.darkMode });
      applySettingsToUI();
    });
    events.onopen = async function () {
      setConnection(true);
      if (wasDown) {            // we missed events while disconnected — resync
        wasDown = false;
        try { loadState(await api("GET", "/api/state")); renderAll(); } catch (err) { /* handled by api() */ }
      }
    };
    events.onerror = function () {
      wasDown = true;
      setConnection(false);
      if (events && events.readyState === EventSource.CLOSED) api("GET", "/api/me").catch(() => {});
    };
  }

  function reportsActive() { return document.getElementById("page-reports").classList.contains("active"); }

  function onReading(raw) {
    const loc = upsertLocation(raw);
    renderStats();
    updateSimCurrentDisplay();
    updateLiveCard(loc);
    renderTrendChart();
    renderLocationsTable();
    renderDashboardMiniTable();
    renderSensors();
    renderMap();
    if (reportsActive()) renderReport();
  }

  /* ---------------------------------------------------------
     5. NAVIGATION
  --------------------------------------------------------- */
  const PAGE_TITLES = {
    dashboard: "Dashboard Overview",
    locations: "Drainage Locations",
    live: "Live Monitoring",
    alerts: "Alert System",
    reports: "Reports",
    sensors: "IoT Sensors",
    settings: "Settings"
  };

  function goToPage(name) {
    document.querySelectorAll(".page").forEach((p) => p.classList.remove("active"));
    document.getElementById("page-" + name).classList.add("active");
    document.querySelectorAll(".nav-link").forEach((n) => n.classList.toggle("active", n.dataset.page === name));
    document.getElementById("pageTitle").textContent = PAGE_TITLES[name] || "Dashboard";
    closeSidebarMobile();
    if (name === "reports") renderReport();
  }

  document.querySelectorAll(".nav-link").forEach((link) => {
    link.addEventListener("click", function (e) {
      e.preventDefault();
      goToPage(this.dataset.page);
    });
  });
  document.querySelectorAll("[data-page-link]").forEach((link) => {
    link.addEventListener("click", function (e) {
      e.preventDefault();
      goToPage(this.dataset.pageLink);
    });
  });

  /* Mobile sidebar */
  const sidebar = document.getElementById("sidebar");
  const overlay = document.getElementById("sidebarOverlay");
  document.getElementById("menuToggle").addEventListener("click", function () {
    sidebar.classList.toggle("open");
    overlay.classList.toggle("show");
  });
  overlay.addEventListener("click", closeSidebarMobile);
  function closeSidebarMobile() {
    sidebar.classList.remove("open");
    overlay.classList.remove("show");
  }

  /* ---------------------------------------------------------
     6. CLOCK
  --------------------------------------------------------- */
  function tickClock() {
    document.getElementById("topbarClock").textContent = fmtTime(new Date());
  }
  setInterval(tickClock, 1000 * 30);

  function renderUser() {
    if (!currentUser) return;
    document.querySelector(".user-name").textContent = currentUser.name;
    document.querySelector(".user-role").textContent = currentUser.title || "";
    document.querySelector(".avatar").textContent =
      currentUser.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  }

  /* ---------------------------------------------------------
     7. RENDER: STATS
  --------------------------------------------------------- */
  function renderStats() {
    const total = locations.length;
    const safe = locations.filter((l) => l.status === "safe").length;
    const moderate = locations.filter((l) => l.status === "moderate").length;
    const danger = locations.filter((l) => l.status === "danger").length;
    document.getElementById("statTotal").textContent = total;
    document.getElementById("statSafe").textContent = safe;
    document.getElementById("statModerate").textContent = moderate;
    document.getElementById("statDanger").textContent = danger;
  }

  /* ---------------------------------------------------------
     8. RENDER: TABLES
  --------------------------------------------------------- */
  function badgeHtml(status) {
    return `<span class="badge badge-${status}">${STATUS_ICON[status]} ${STATUS_LABEL[status]}</span>`;
  }
  function onlineBadge(online) {
    return online
      ? `<span class="badge badge-online">● Online</span>`
      : `<span class="badge badge-offline">○ Offline</span>`;
  }

  function renderLocationsTable() {
    const search = document.getElementById("locSearch").value.trim().toLowerCase();
    const statusFilter = document.getElementById("locStatusFilter").value;
    const wardFilter = document.getElementById("locWardFilter").value;

    const rows = locations.filter((l) => {
      const matchesSearch = !search ||
        l.name.toLowerCase().includes(search) ||
        l.ward.toLowerCase().includes(search) ||
        l.sensor.toLowerCase().includes(search);
      const matchesStatus = statusFilter === "all" || l.status === statusFilter;
      const matchesWard = wardFilter === "all" || l.ward === wardFilter;
      return matchesSearch && matchesStatus && matchesWard;
    });

    const tbody = document.getElementById("locationsTbody");
    tbody.innerHTML = rows.map((l) => `
      <tr>
        <td><b>${l.name}</b></td>
        <td>${l.ward}</td>
        <td>${l.sensor}</td>
        <td><b>${l.level}%</b></td>
        <td>${badgeHtml(l.status)}</td>
        <td>${l.flow.toFixed(1)} L/s</td>
        <td>${l.distance.toFixed(1)} m</td>
        <td>${onlineBadge(l.online)}</td>
        <td>${ago(l.lastUpdated)}</td>
        <td><button class="row-btn" data-view="${l.id}">View</button></td>
      </tr>
    `).join("");

    tbody.querySelectorAll("[data-view]").forEach((btn) => {
      btn.addEventListener("click", function () {
        document.getElementById("simLocationSelect").value = this.dataset.view;
        goToPage("dashboard");
      });
    });
  }

  function renderDashboardMiniTable() {
    const table = document.getElementById("dashboardMiniTable");
    const top = [...locations].sort((a, b) => b.level - a.level).slice(0, 5);
    table.innerHTML = `
      <thead><tr><th>Location</th><th>Ward</th><th>Sensor ID</th><th>Water Level</th><th>Status</th><th>Last Updated</th></tr></thead>
      <tbody>
        ${top.map((l) => `
          <tr>
            <td><b>${l.name}</b></td>
            <td>${l.ward}</td>
            <td>${l.sensor}</td>
            <td><b>${l.level}%</b></td>
            <td>${badgeHtml(l.status)}</td>
            <td>${ago(l.lastUpdated)}</td>
          </tr>`).join("")}
      </tbody>`;
  }

  function renderWardFilterOptions() {
    const wardSelect = document.getElementById("locWardFilter");
    const wards = [...new Set(locations.map((l) => l.ward))].sort();
    wardSelect.innerHTML = `<option value="all">All wards</option>` +
      wards.map((w) => `<option value="${w}">${w}</option>`).join("");
  }

  /* ---------------------------------------------------------
     9. RENDER: LIVE MONITORING (tanks)
  --------------------------------------------------------- */
  const TANK_COLOR = { safe: "#1FAA59", moderate: "#E5A400", danger: "#E2402D" };

  function renderLive() {
    const grid = document.getElementById("liveGrid");
    grid.innerHTML = locations.map((l) => `
      <div class="live-card" id="live-${l.id}">
        <div class="live-card-head">
          <div>
            <p class="live-card-title">${l.name}</p>
            <p class="live-card-ward">${l.ward} · ${l.sensor}</p>
          </div>
          ${badgeHtml(l.status)}
        </div>
        <div class="live-card-body">
          <div class="tank">
            <span class="tank-pct">${l.level}%</span>
            <div class="tank-water" style="height:${l.level}%; background:${TANK_COLOR[l.status]};"></div>
          </div>
          <div class="live-card-stats">
            <div><span>Flow Rate</span><b>${l.flow.toFixed(1)} L/s</b></div>
            <div><span>Distance</span><b>${l.distance.toFixed(1)} m</b></div>
            <div><span>Battery</span><b>${l.battery}%</b></div>
            <div><span>Signal</span><b>${l.signal}%</b></div>
          </div>
        </div>
        <div class="live-card-foot">
          <span>${l.online ? "🟢 Sensor Online" : "⚪ Sensor Offline"}</span>
          <span>${ago(l.lastUpdated)}</span>
        </div>
      </div>
    `).join("");
    renderMap();
  }

  function updateLiveCard(loc) {
    const card = document.getElementById("live-" + loc.id);
    if (!card) return;
    card.querySelector(".tank-water").style.height = loc.level + "%";
    card.querySelector(".tank-water").style.background = TANK_COLOR[loc.status];
    card.querySelector(".tank-pct").textContent = loc.level + "%";
    card.querySelector(".live-card-head .badge").outerHTML = badgeHtml(loc.status);
    const vals = card.querySelectorAll(".live-card-stats b");
    vals[0].textContent = loc.flow.toFixed(1) + " L/s";
    vals[1].textContent = loc.distance.toFixed(1) + " m";
    vals[2].textContent = loc.battery + "%";
    vals[3].textContent = loc.signal + "%";
    const foot = card.querySelectorAll(".live-card-foot span");
    foot[0].textContent = loc.online ? "🟢 Sensor Online" : "⚪ Sensor Offline";
    foot[1].textContent = ago(loc.lastUpdated);
  }

  /* ---------------------------------------------------------
     10. RENDER: MAP (SVG)
  --------------------------------------------------------- */
  function renderMap() {
    const svg = document.getElementById("drainMap");
    const isDark = document.body.classList.contains("dark");
    const bgFill = isDark ? "#0F2740" : "#EDF1F6";
    const roadColor = isDark ? "#1D3B57" : "#DDE4EC";
    const textColor = isDark ? "#EAF1FA" : "#16273B";

    const roadPaths = [
      "M20,60 L780,60", "M20,180 L780,180", "M20,300 L780,300", "M20,420 L780,420",
      "M100,20 L100,440", "M300,20 L300,440", "M500,20 L500,440", "M700,20 L700,440"
    ];
    const roads = roadPaths.map((d) => `<path d="${d}" stroke="${roadColor}" stroke-width="10" fill="none" stroke-linecap="round"/>`).join("");
    const channelPaths = "M60,80 C200,80 250,150 380,150 C480,150 550,250 700,270";
    const channel = `<path d="${channelPaths}" stroke="#8FB6DB" stroke-width="4" fill="none" stroke-dasharray="2 8" stroke-linecap="round" opacity="0.8"/>`;

    const markers = locations.map((l) => {
      const color = TANK_COLOR[l.status];
      return `
        <g class="map-marker" data-id="${l.id}" transform="translate(${l.x},${l.y})">
          <circle class="pulse" r="16" fill="${color}" opacity="0.35"/>
          <circle r="9" fill="${color}" stroke="#fff" stroke-width="2.5"/>
          <text y="-16" text-anchor="middle" font-size="11" font-weight="700" fill="${textColor}">${l.ward.replace("Ward ", "W")}</text>
        </g>`;
    }).join("");

    svg.innerHTML = `<rect x="0" y="0" width="800" height="460" fill="${bgFill}"/>${roads}${channel}${markers}`;

    svg.querySelectorAll(".map-marker").forEach((g) => {
      g.addEventListener("click", function (e) {
        showMarkerPopup(this.dataset.id, e.clientX, e.clientY);
      });
    });
  }

  function showMarkerPopup(id, x, y) {
    const loc = locations.find((l) => l.id === id);
    if (!loc) return;
    const popup = document.getElementById("markerPopup");
    popup.innerHTML = `
      <span class="close-popup">✕</span>
      <h4>${loc.name}</h4>
      <p>Ward: ${loc.ward}</p>
      <p>Sensor ID: ${loc.sensor}</p>
      <p>Water Level: <b>${loc.level}%</b></p>
      <p>Status: ${badgeHtml(loc.status)}</p>
      <p>Last Updated: ${ago(loc.lastUpdated)}</p>
    `;
    const left = Math.min(x + 12, window.innerWidth - 240);
    const top = Math.min(y + 12, window.innerHeight - 190);
    popup.style.left = left + "px";
    popup.style.top = top + "px";
    popup.classList.remove("hidden");
    popup.querySelector(".close-popup").addEventListener("click", () => popup.classList.add("hidden"));
  }
  document.addEventListener("click", function (e) {
    const popup = document.getElementById("markerPopup");
    if (!popup.classList.contains("hidden") && !popup.contains(e.target) && !e.target.closest(".map-marker")) {
      popup.classList.add("hidden");
    }
  });

  /* ---------------------------------------------------------
     11. RENDER: ALERTS
  --------------------------------------------------------- */
  function renderAlerts() {
    const filter = document.getElementById("alertSeverityFilter").value;
    const list = document.getElementById("alertsList");
    const shown = alerts.filter((a) => filter === "all" || a.severity === filter);

    if (!shown.length) {
      list.innerHTML = `<div class="empty-state">✅ No active alerts. All drainage points are within acceptable limits.</div>`;
    } else {
      list.innerHTML = shown.map((a) => `
        <div class="alert-card ${a.severity} ${a.acknowledged ? "ack" : ""}" data-alert="${a.id}">
          <div class="alert-main">
            <span class="alert-icon">${STATUS_ICON[a.severity]}</span>
            <div>
              <p class="alert-title">${STATUS_LABEL[a.severity]} ALERT — ${a.locName}</p>
              <p class="alert-desc">Water level: ${a.level}% · ${a.message}</p>
              <p class="alert-time">${fmtTime(a.time)} · ${ago(a.time)}${a.acknowledged ? " · Acknowledged" : ""}</p>
            </div>
          </div>
          <div class="alert-actions">
            ${a.acknowledged ? "" : `<button class="btn-ack" data-ack="${a.id}">Acknowledge</button>`}
            <button class="btn-del" data-del="${a.id}">Delete</button>
          </div>
        </div>
      `).join("");
    }

    list.querySelectorAll("[data-ack]").forEach((btn) => {
      btn.addEventListener("click", async function () {
        try {
          const r = await api("POST", "/api/alerts/" + encodeURIComponent(this.dataset.ack) + "/ack");
          alerts = r.alerts.map(normAlert);
          renderAlerts();
        } catch (err) { showToast(err.message); }
      });
    });
    list.querySelectorAll("[data-del]").forEach((btn) => {
      btn.addEventListener("click", async function () {
        try {
          const r = await api("DELETE", "/api/alerts/" + encodeURIComponent(this.dataset.del));
          alerts = r.alerts.map(normAlert);
          renderAlerts();
        } catch (err) { showToast(err.message); }
      });
    });

    renderNotifBadges();
  }

  function renderNotifBadges() {
    const active = alerts.filter((a) => !a.acknowledged).length;
    document.getElementById("alertNavBadge").textContent = active;
    document.getElementById("alertNavBadge").style.display = active ? "" : "none";
    document.getElementById("notifCount").textContent = active;
    document.getElementById("notifCount").style.display = active ? "" : "none";
  }

  document.getElementById("alertSeverityFilter").addEventListener("change", renderAlerts);
  document.getElementById("notifBtn").addEventListener("click", () => goToPage("alerts"));

  /* ---------------------------------------------------------
     12. RENDER: SENSORS
  --------------------------------------------------------- */
  function renderSensors() {
    const tbody = document.getElementById("sensorsTbody");
    tbody.innerHTML = locations.map((l) => `
      <tr>
        <td><b>${l.sensor}</b></td>
        <td>${l.name}</td>
        <td>Ultrasonic Water Level Sensor</td>
        <td><b>${l.level}%</b></td>
        <td>${l.distance.toFixed(2)} m</td>
        <td>${l.flow.toFixed(1)} L/s</td>
        <td>${l.battery}%</td>
        <td>${l.signal}%</td>
        <td>${onlineBadge(l.online)}</td>
        <td>${ago(l.lastUpdated)}</td>
      </tr>
    `).join("");
  }

  /* ---------------------------------------------------------
     13. CHARTS (vanilla canvas line chart)
  --------------------------------------------------------- */
  function drawLineChart(canvas, series, opts) {
    opts = opts || {};
    const dpr = window.devicePixelRatio || 1;
    // The canvas lives inside a fixed-height .chart-box and is taken out of layout
    // (position:absolute), so its own size can never feed back into the size we measure.
    let box = canvas.parentElement;
    if (!box.classList.contains("chart-box")) {
      box = document.createElement("div");
      box.className = "chart-box";
      canvas.parentNode.insertBefore(box, canvas);
      box.appendChild(canvas);
    }
    if (!canvas.dataset.h) canvas.dataset.h = canvas.getAttribute("height") || "240";
    const cssHeight = +canvas.dataset.h;
    box.style.height = cssHeight + "px";
    const cssWidth = Math.max(240, Math.round(box.clientWidth));
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    canvas.style.width = cssWidth + "px";
    canvas.style.height = cssHeight + "px";
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    const padL = 38, padR = 14, padT = 14, padB = 26;
    const w = cssWidth - padL - padR;
    const h = cssHeight - padT - padB;

    const isDark = document.body.classList.contains("dark");
    const gridColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(11,42,74,0.08)";
    const textColor = isDark ? "#9FB3C8" : "#5C6B7E";

    // Y gridlines 0-100
    ctx.font = "10px Segoe UI, sans-serif";
    ctx.fillStyle = textColor;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    [0, 25, 50, 75, 100].forEach((v) => {
      const y = padT + h - (v / 100) * h;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + w, y);
      ctx.stroke();
      ctx.fillText(v + "%", 4, y + 3);
    });

    // Threshold lines
    function thresholdLine(v, color) {
      const y = padT + h - (v / 100) * h;
      ctx.strokeStyle = color;
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + w, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    thresholdLine(50, "#1FAA59");
    thresholdLine(75, "#E5A400");
    thresholdLine(100, "#E2402D");

    if (!series.length) return;

    // X labels (first, middle, last)
    const n = series.length;
    ctx.fillStyle = textColor;
    [0, Math.floor((n - 1) / 2), n - 1].forEach((idx) => {
      if (idx < 0 || idx >= n) return;
      const x = padL + (n === 1 ? w / 2 : (idx / (n - 1)) * w);
      const label = series[idx].t.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
      ctx.fillText(label, Math.max(padL, Math.min(x - 14, padL + w - 30)), padT + h + 16);
    });

    // Line
    ctx.strokeStyle = opts.color || "#1B5DBF";
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    series.forEach((p, i) => {
      const x = padL + (n === 1 ? w / 2 : (i / (n - 1)) * w);
      const y = padT + h - (p.level / 100) * h;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Fill
    const grad = ctx.createLinearGradient(0, padT, 0, padT + h);
    grad.addColorStop(0, "rgba(27,93,191,0.25)");
    grad.addColorStop(1, "rgba(27,93,191,0.02)");
    ctx.lineTo(padL + w, padT + h);
    ctx.lineTo(padL, padT + h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Points colored by status
    series.forEach((p, i) => {
      const x = padL + (n === 1 ? w / 2 : (i / (n - 1)) * w);
      const y = padT + h - (p.level / 100) * h;
      ctx.beginPath();
      ctx.fillStyle = TANK_COLOR[getStatus(p.level)];
      ctx.arc(x, y, 3.2, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  function combinedTrendSeries() {
    // Merge all locations' most recent points, sorted by time, capped
    const all = [];
    locations.forEach((l) => l.history.forEach((p) => all.push(p)));
    all.sort((a, b) => a.t - b.t);
    return all.slice(-30);
  }

  function renderTrendChart() {
    drawLineChart(document.getElementById("trendChart"), combinedTrendSeries(), { color: "#1B5DBF" });
  }

  /* ---------------------------------------------------------
     14. SIMULATOR
  --------------------------------------------------------- */
  function populateSimSelect() {
    const sel = document.getElementById("simLocationSelect");
    sel.innerHTML = locations.map((l) => `<option value="${l.id}">${l.name} (${l.ward})</option>`).join("");
  }

  function updateSimCurrentDisplay() {
    const id = document.getElementById("simLocationSelect").value;
    const loc = locations.find((l) => l.id === id);
    if (!loc) return;
    document.getElementById("simCurrentValue").textContent = loc.level + "%";
    const badgeEl = document.getElementById("simCurrentBadge");
    badgeEl.className = "badge badge-" + loc.status;
    badgeEl.textContent = STATUS_ICON[loc.status] + " " + STATUS_LABEL[loc.status];
  }

  document.getElementById("simLocationSelect").addEventListener("change", updateSimCurrentDisplay);

  document.querySelectorAll("[data-sim]").forEach((btn) => {
    btn.addEventListener("click", async function () {
      const id = document.getElementById("simLocationSelect").value;
      if (!id) return;
      const button = this;
      button.disabled = true;
      try {
        const r = await api("POST", "/api/locations/" + encodeURIComponent(id) + "/simulate", { mode: button.dataset.sim });
        onReading(r.location);   // the SSE broadcast carries the same data; upsert is idempotent
      } catch (err) {
        showToast(err.message);
      } finally {
        button.disabled = false;
      }
    });
  });

  /* ---------------------------------------------------------
     15. LOCATIONS PAGE FILTERS
  --------------------------------------------------------- */
  document.getElementById("locSearch").addEventListener("input", renderLocationsTable);
  document.getElementById("locStatusFilter").addEventListener("change", renderLocationsTable);
  document.getElementById("locWardFilter").addEventListener("change", renderLocationsTable);

  /* ---------------------------------------------------------
     16. REPORTS PAGE
  --------------------------------------------------------- */
  function populateReportSelect() {
    const sel = document.getElementById("reportLocationSelect");
    sel.innerHTML = locations.map((l) => `<option value="${l.id}">${l.name} (${l.ward})</option>`).join("");
  }
  document.getElementById("reportLocationSelect").addEventListener("change", renderReport);

  function renderReport() {
    const id = document.getElementById("reportLocationSelect").value;
    const loc = locations.find((l) => l.id === id) || locations[0];
    if (!loc) return;
    const levels = loc.history.map((p) => p.level);
    const min = Math.min(...levels);
    const max = Math.max(...levels);
    const avg = Math.round(levels.reduce((a, b) => a + b, 0) / levels.length);
    const dangerEvents = loc.history.filter((p) => getStatus(p.level) === "danger").length;
    const moderateEvents = loc.history.filter((p) => getStatus(p.level) === "moderate").length;

    document.getElementById("repMin").textContent = min + "%";
    document.getElementById("repMax").textContent = max + "%";
    document.getElementById("repAvg").textContent = avg + "%";
    document.getElementById("repDanger").textContent = dangerEvents;
    document.getElementById("repModerate").textContent = moderateEvents;
    document.getElementById("repLocationName").textContent = loc.name + " · " + loc.ward;

    drawLineChart(document.getElementById("reportChart"), loc.history, { color: "#2FB6A3" });
  }

  document.getElementById("exportCsvBtn").addEventListener("click", async function () {
    const id = document.getElementById("reportLocationSelect").value;
    const loc = locations.find((l) => l.id === id);
    if (!loc) return;
    try {
      const blob = await api("GET", "/api/locations/" + encodeURIComponent(id) + "/report.csv");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${loc.sensor}_report.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) { showToast(err.message); }
  });

  document.getElementById("printReportBtn").addEventListener("click", function () {
    window.print();
  });

  /* ---------------------------------------------------------
     17. SETTINGS
  --------------------------------------------------------- */
  document.getElementById("saveSettingsBtn").addEventListener("click", async function () {
    const payload = {
      municipality: document.getElementById("setMunicipality").value.trim(),
      dangerAlerts: document.getElementById("setDangerAlerts").checked,
      moderateAlerts: document.getElementById("setModerateAlerts").checked,
      demoMode: document.getElementById("setDemoMode").checked,
      darkMode: document.getElementById("setDarkMode").checked
    };
    try {
      const r = await api("PUT", "/api/settings", payload);
      settings = Object.assign(defaultSettings(), r.settings);
      applySettingsToUI();
      renderTrendChart();
      renderMap();
      if (reportsActive()) renderReport();
      const confirmEl = document.getElementById("saveConfirm");
      confirmEl.classList.remove("hidden");
      setTimeout(() => confirmEl.classList.add("hidden"), 2500);
    } catch (err) { showToast(err.message); }
  });

  document.getElementById("setDarkMode").addEventListener("change", function () {
    document.body.classList.toggle("dark", this.checked);
    renderTrendChart();
    renderMap();
    if (document.getElementById("page-reports").classList.contains("active")) renderReport();
  });

  /* ---------------------------------------------------------
     18. INIT
  --------------------------------------------------------- */
  let initialized = false;

  function renderAll() {
    applySettingsToUI();
    renderUser();
    tickClock();
    renderStats();
    renderWardFilterOptions();
    renderLocationsTable();
    renderDashboardMiniTable();
    populateSimSelect();
    updateSimCurrentDisplay();
    renderTrendChart();
    renderLive();
    renderAlerts();
    renderSensors();
    populateReportSelect();
    if (reportsActive()) renderReport();
  }

  function initApp() {
    renderAll();
    setConnection(true);
    if (initialized) return;
    initialized = true;

    window.addEventListener("resize", debounce(function () {
      renderTrendChart();
      if (reportsActive()) renderReport();
    }, 200));

    // keep "x min ago" labels fresh
    setInterval(function () {
      if (!locations.length) return;
      renderLocationsTable();
      renderDashboardMiniTable();
      renderSensors();
      renderAlerts();
      locations.forEach(updateLiveCard);
    }, 30000);
  }

  function debounce(fn, ms) {
    let t;
    return function () {
      clearTimeout(t);
      t = setTimeout(fn, ms);
    };
  }

  // Decide which form to show first: no accounts yet -> Register, otherwise Login
  const registerForm = document.getElementById("registerForm");
  const loginForm = document.getElementById("loginForm");
  const loginNotice = document.getElementById("loginNotice");
  const registerError = document.getElementById("registerError");

  function showRegister() {
    loginForm.classList.add("hidden");
    registerForm.classList.remove("hidden");
    registerError.classList.add("hidden");
    document.getElementById("regName").focus();
  }
  function showLogin(notice, email) {
    registerForm.classList.add("hidden");
    loginForm.classList.remove("hidden");
    loginError.classList.add("hidden");
    loginNotice.classList.toggle("hidden", !notice);
    if (notice) loginNotice.textContent = notice;
    if (email) document.getElementById("loginEmail").value = email;
    document.getElementById(email ? "loginPassword" : "loginEmail").focus();
  }
  document.getElementById("toRegister").addEventListener("click", function (e) { e.preventDefault(); showRegister(); });
  document.getElementById("toLogin").addEventListener("click", function (e) { e.preventDefault(); showLogin(); });

  registerForm.addEventListener("submit", async function (e) {
    e.preventDefault();
    const name = document.getElementById("regName").value.trim();
    const email = document.getElementById("regEmail").value.trim();
    const password = document.getElementById("regPassword").value;
    const confirm = document.getElementById("regConfirm").value;
    const fail = (m) => { registerError.textContent = m; registerError.classList.remove("hidden"); };
    registerError.classList.add("hidden");
    if (!name || !email || !password) return fail("Please fill in all fields.");
    if (password.length < 8) return fail("Password must be at least 8 characters.");
    if (password !== confirm) return fail("Passwords do not match.");
    const btn = this.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await api("POST", "/api/register", { name, email, password });
      registerForm.reset();
      showLogin("Account created. Please log in to continue.", email);
    } catch (err) {
      fail(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  api("GET", "/api/health").then((h) => {
    if (!h.registrationOpen) document.getElementById("toRegisterRow").classList.add("hidden");
    if (!h.hasUsers && !getToken()) showRegister();   // first run: register first, then login
  }).catch((err) => {
    loginError.textContent = err.message;
    loginError.classList.remove("hidden");
    registerError.textContent = err.message;
  });

  // Resume an existing session
  if (getToken()) {
    enterApp().catch(function () { clearToken(); });
  }
})();

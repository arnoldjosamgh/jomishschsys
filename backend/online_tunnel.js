const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const CONFIG_FILE = path.join(__dirname, "..", "config", "remote-access.json");

function loadSavedConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) || {};
    }
  } catch (e) {}
  return {};
}

function saveConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
  } catch (e) {
    console.warn("[ONLINE-TUNNEL] Could not save remote-access.json:", e.message);
  }
}

const state = {
  active: false,
  provider: "none", // cloudflared-token | cloudflared-quick | pinggy-ssh | cloud | disabled
  publicUrl: "",
  customPublicUrl: process.env.PUBLIC_APP_URL || "",
  error: "",
  startedAt: null,
  pid: null,
  logs: [],
  port: 3005,
  desiredProvider: "auto", // auto | cloudflared | pinggy | off
  cfTunnelToken: process.env.CF_TUNNEL_TOKEN || "",
};

let childProc = null;
let restartTimer = null;
let stoppedManually = false;

function pushLog(line) {
  const clean = String(line || "").trim();
  if (!clean) return;
  state.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${clean}`);
  if (state.logs.length > 40) state.logs.shift();
}

function getLocalLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === "IPv4" && !net.internal && !net.address.startsWith("169.254.")) {
        return net.address;
      }
    }
  }
  return "127.0.0.1";
}

function isCloudHosted() {
  return Boolean(
    process.env.RENDER ||
      process.env.RAILWAY_ENVIRONMENT ||
      process.env.FLY_APP_NAME ||
      process.env.HEROKU_APP_NAME ||
      process.env.K_SERVICE ||
      process.env.DISABLE_AUTO_TUNNEL === "1"
  );
}

function findCloudflaredBinary() {
  const candidates = [
    process.env.CLOUDFLARED_PATH,
    path.join(process.env.LOCALAPPDATA || "", "jomish-tools", process.platform === "win32" ? "cloudflared.exe" : "cloudflared"),
    path.join(__dirname, "..", "tools", process.platform === "win32" ? "cloudflared.exe" : "cloudflared"),
    "C:\\Program Files\\cloudflared\\cloudflared.exe",
    "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
    "cloudflared",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === "cloudflared") {
      try {
        const res = spawnSync("cloudflared", ["--version"], { windowsHide: true, timeout: 4000 });
        if (res.status === 0) return "cloudflared";
      } catch (e) {}
    } else if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function parseTunnelUrl(text) {
  const cfMatch = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i);
  if (cfMatch) return cfMatch[0];
  const pinggyMatch = text.match(/https:\/\/[a-z0-9-]+\.[a-z0-9.-]*pinggy[a-z0-9.-]*\b/i);
  if (pinggyMatch) return pinggyMatch[0];
  return null;
}

function killCurrentChild() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (childProc) {
    try {
      childProc.removeAllListeners();
      childProc.kill("SIGTERM");
    } catch (e) {}
    childProc = null;
  }
  state.active = false;
  state.pid = null;
}

function scheduleRestart(delayMs = 6000) {
  if (stoppedManually || state.desiredProvider === "off" || isCloudHosted()) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    startTunnel({
      port: state.port,
      provider: state.desiredProvider,
      cfTunnelToken: state.cfTunnelToken,
      customPublicUrl: state.customPublicUrl,
    });
  }, delayMs);
}

function startCloudflared(bin, port, token) {
  const args = token
    ? ["tunnel", "--no-autoupdate", "--protocol", "http2", "run", "--token", token]
    : ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate", "--protocol", "http2"];

  state.provider = token ? "cloudflared-token" : "cloudflared-quick";
  state.error = "";
  if (!token) state.publicUrl = "";
  else if (state.customPublicUrl) state.publicUrl = state.customPublicUrl;

  pushLog(`Starting ${state.provider} on port ${port}...`);
  childProc = spawn(bin, args, { windowsHide: true });
  state.pid = childProc.pid || null;

  const handleOutput = (chunk) => {
    const str = String(chunk || "");
    for (const line of str.split(/\r?\n/)) {
      if (line.trim()) pushLog(line);
      const foundUrl = parseTunnelUrl(line);
      if (foundUrl) {
        state.publicUrl = foundUrl;
        state.startedAt = new Date().toISOString();
        console.log(`[ONLINE-TUNNEL] Public HTTPS URL ready (works on any network): ${foundUrl}`);
      }
      if (/Registered tunnel connection/i.test(line)) {
        state.active = true;
        if (!state.startedAt) state.startedAt = new Date().toISOString();
        console.log(`[ONLINE-TUNNEL] Edge tunnel connection registered (${state.customPublicUrl || state.publicUrl || "active"})`);
      }
    }
  };

  childProc.stdout.on("data", handleOutput);
  childProc.stderr.on("data", handleOutput);

  childProc.on("error", (err) => {
    state.error = err.message;
    state.active = false;
    pushLog(`Tunnel error: ${err.message}`);
    scheduleRestart(8000);
  });

  childProc.on("exit", (code) => {
    state.active = false;
    state.pid = null;
    pushLog(`Tunnel exited with code ${code}`);
    if (!stoppedManually && state.desiredProvider !== "off") {
      scheduleRestart(6000);
    }
  });
}

function startPinggySsh(port) {
  state.provider = "pinggy-ssh";
  state.error = "";
  state.publicUrl = "";
  pushLog(`Starting Pinggy SSH tunnel on port ${port}...`);
  childProc = spawn(
    "ssh",
    [
      "-o", "StrictHostKeyChecking=no",
      "-o", "UserKnownHostsFile=/dev/null",
      "-o", "ServerAliveInterval=30",
      "-o", "ExitOnForwardFailure=yes",
      "-p", "443",
      "-R", `0:127.0.0.1:${port}`,
      "a.pinggy.io",
    ],
    { windowsHide: true }
  );
  state.pid = childProc.pid || null;

  const handleOutput = (chunk) => {
    const str = String(chunk || "");
    for (const line of str.split(/\r?\n/)) {
      if (line.trim()) pushLog(line);
      const foundUrl = parseTunnelUrl(line);
      if (foundUrl) {
        state.publicUrl = foundUrl;
        state.active = true;
        state.startedAt = new Date().toISOString();
        console.log(`[ONLINE-TUNNEL] Pinggy Public URL ready: ${foundUrl}`);
      }
    }
  };

  childProc.stdout.on("data", handleOutput);
  childProc.stderr.on("data", handleOutput);
  childProc.on("error", (err) => {
    state.error = err.message;
    state.active = false;
    scheduleRestart(10000);
  });
  childProc.on("exit", (code) => {
    state.active = false;
    state.pid = null;
    pushLog(`Pinggy tunnel exited (${code})`);
    if (!stoppedManually && state.desiredProvider !== "off") {
      scheduleRestart(8000);
    }
  });
}

function startTunnel(opts = {}) {
  stoppedManually = false;
  if (opts.port) state.port = Number(opts.port) || 3005;
  if (opts.provider !== undefined) state.desiredProvider = opts.provider || "auto";
  if (opts.cfTunnelToken !== undefined) state.cfTunnelToken = String(opts.cfTunnelToken || "").trim();
  if (opts.customPublicUrl !== undefined) state.customPublicUrl = String(opts.customPublicUrl || "").trim().replace(/\/+$/, "");

  killCurrentChild();

  if (isCloudHosted()) {
    state.provider = process.env.RENDER ? "render" : "cloud";
    state.publicUrl = (
      process.env.RENDER_EXTERNAL_URL ||
      process.env.PUBLIC_APP_URL ||
      state.customPublicUrl ||
      ""
    ).replace(/\/+$/, "");
    state.active = true;
    state.startedAt = new Date().toISOString();
    pushLog(`Cloud environment detected (${state.provider}) — public access served at ${state.publicUrl || "host origin"}.`);
    return getTunnelStatus();
  }

  if (state.desiredProvider === "off") {
    state.provider = "disabled";
    state.publicUrl = "";
    pushLog("Auto-tunnel disabled by configuration.");
    return getTunnelStatus();
  }

  const cfBin = findCloudflaredBinary();
  if (state.desiredProvider === "pinggy") {
    startPinggySsh(state.port);
  } else if (cfBin) {
    startCloudflared(cfBin, state.port, state.cfTunnelToken);
  } else {
    state.error = "cloudflared binary not found; falling back to SSH tunnel";
    pushLog(state.error);
    startPinggySsh(state.port);
  }
  return getTunnelStatus();
}

function stopTunnel() {
  stoppedManually = true;
  state.desiredProvider = "off";
  state.provider = "disabled";
  state.publicUrl = "";
  killCurrentChild();
}

function getTunnelStatus() {
  const lanIp = getLocalLanIp();
  return {
    active: state.active,
    provider: state.provider,
    desired_provider: state.desiredProvider,
    public_url: state.customPublicUrl || state.publicUrl || "",
    tunnel_url: state.publicUrl || "",
    custom_public_url: state.customPublicUrl || "",
    lan_url: `http://${lanIp}:${state.port}`,
    local_url: `http://localhost:${state.port}`,
    cf_tunnel_token_set: Boolean(state.cfTunnelToken),
    error: state.error,
    started_at: state.startedAt,
    cloud_hosted: isCloudHosted(),
    logs: state.logs.slice(-15),
  };
}

function resolvePublicOrigin(req) {
  if (state.customPublicUrl) return state.customPublicUrl;
  const host = req && req.get ? req.get("host") : "";
  const isLocalHost =
    !host ||
    /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host);
  if (!isLocalHost) {
    const proto = (req.headers && req.headers["x-forwarded-proto"]) || req.protocol || "https";
    return `${proto}://${host}`;
  }
  if (state.publicUrl) return state.publicUrl;
  if (host) {
    const proto = (req.headers && req.headers["x-forwarded-proto"]) || req.protocol || "http";
    return `${proto}://${host}`;
  }
  return `http://${getLocalLanIp()}:${state.port}`;
}

module.exports = {
  startTunnel,
  stopTunnel,
  getTunnelStatus,
  resolvePublicOrigin,
  getLocalLanIp,
  loadSavedConfig,
  saveConfig,
  isCloudHosted,
};

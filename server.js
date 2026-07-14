#!/usr/bin/env node
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const sea = require("node:sea");

const PORT = process.env.PORT || 3300;
const INDEX_HTML = path.join(__dirname, "index.html");

// Public OAuth App client ID - device flow needs no client secret, so this
// is safe to ship in source/binaries. Override with GITHUB_CLIENT_ID when
// testing against your own OAuth App (create one at
// github.com/settings/developers with "Device Flow" enabled).
const CLIENT_ID = process.env.GITHUB_CLIENT_ID || "REPLACE_WITH_OAUTH_APP_CLIENT_ID";
const SCOPE = "repo";

const TOKEN_DIR = path.join(os.homedir(), ".pr-diff-reviewer");
const TOKEN_FILE = path.join(TOKEN_DIR, "token.json");

let accessToken = null;
let pendingDevice = null; // { deviceCode, interval, expiresAt }

function loadStoredToken() {
  try {
    const parsed = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
    if (parsed && typeof parsed.access_token === "string") {
      accessToken = parsed.access_token;
    }
  } catch (err) {
    // no stored token yet (or unreadable) - user will need to sign in
  }
}

function storeToken(token) {
  fs.mkdirSync(TOKEN_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({ access_token: token }), { mode: 0o600 });
  accessToken = token;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

// Single-object GitHub API call (auth endpoints, PR metadata). Always asks
// for JSON - github.com/login/* form-encodes its response unless told
// otherwise, api.github.com already defaults to JSON.
async function githubFetch(url, opts) {
  const res = await fetch(url, {
    ...opts,
    headers: {
      Accept: "application/json",
      "User-Agent": "pr-diff-reviewer",
      ...(opts && opts.headers),
    },
  });
  const text = await res.text();
  let body = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch (err) {
      body = { raw: text };
    }
  }
  return { ok: res.ok, status: res.status, body };
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

// Paginated GitHub API call (PR files can span many pages), mirroring what
// `gh api ... --paginate` used to do for us.
async function githubFetchAllPages(url, headers) {
  let results = [];
  let next = url;
  while (next) {
    const res = await fetch(next, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "pr-diff-reviewer", ...headers },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `GitHub API error ${res.status}`);
    }
    results = results.concat(await res.json());
    next = parseNextLink(res.headers.get("link"));
  }
  return results;
}

async function handleAuthStart(req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }

  const params = new URLSearchParams({ client_id: CLIENT_ID, scope: SCOPE });
  const result = await githubFetch("https://github.com/login/device/code", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!result.ok || result.body.error) {
    sendJson(res, 502, {
      error: result.body.error_description || result.body.error || "failed to start device flow",
    });
    return;
  }

  pendingDevice = {
    deviceCode: result.body.device_code,
    interval: result.body.interval || 5,
    expiresAt: Date.now() + (result.body.expires_in || 900) * 1000,
  };

  sendJson(res, 200, {
    user_code: result.body.user_code,
    verification_uri: result.body.verification_uri,
    interval: pendingDevice.interval,
  });
}

async function handleAuthPoll(req, res) {
  if (!pendingDevice) {
    sendJson(res, 400, { status: "error", error: "no pending device flow - call /api/auth/start first" });
    return;
  }
  if (Date.now() > pendingDevice.expiresAt) {
    pendingDevice = null;
    sendJson(res, 200, { status: "expired" });
    return;
  }

  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    device_code: pendingDevice.deviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  const result = await githubFetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  const body = result.body;
  if (body.access_token) {
    storeToken(body.access_token);
    pendingDevice = null;
    sendJson(res, 200, { status: "authorized" });
    return;
  }

  switch (body.error) {
    case "authorization_pending":
      sendJson(res, 200, { status: "pending" });
      return;
    case "slow_down":
      pendingDevice.interval = body.interval || pendingDevice.interval + 5;
      sendJson(res, 200, { status: "pending", interval: pendingDevice.interval });
      return;
    case "expired_token":
      pendingDevice = null;
      sendJson(res, 200, { status: "expired" });
      return;
    case "access_denied":
      pendingDevice = null;
      sendJson(res, 200, { status: "denied" });
      return;
    default:
      sendJson(res, 502, { status: "error", error: body.error_description || body.error || "unknown error" });
  }
}

async function handleAuthStatus(req, res) {
  if (!accessToken) {
    sendJson(res, 200, { authenticated: false });
    return;
  }
  const result = await githubFetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!result.ok) {
    accessToken = null;
    sendJson(res, 200, { authenticated: false });
    return;
  }
  sendJson(res, 200, { authenticated: true, login: result.body.login });
}

// owner/repo: letters, digits, dots, dashes, underscores only (GitHub's own
// allowed charset, roughly) - validated before use in a URL.
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const NUMBER_RE = /^[0-9]+$/;

async function handlePrApi(req, res, query) {
  const repo = query.get("repo") || "";
  const number = query.get("number") || "";

  if (!REPO_RE.test(repo)) {
    sendJson(res, 400, { error: "invalid repo, expected owner/name" });
    return;
  }
  if (!NUMBER_RE.test(number)) {
    sendJson(res, 400, { error: "invalid PR number" });
    return;
  }
  if (!accessToken) {
    sendJson(res, 401, { error: "not signed in - sign in with GitHub first" });
    return;
  }

  const authHeaders = { Authorization: `Bearer ${accessToken}` };
  try {
    const [files, prResult] = await Promise.all([
      githubFetchAllPages(`https://api.github.com/repos/${repo}/pulls/${number}/files?per_page=100`, authHeaders),
      githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { headers: authHeaders }),
    ]);

    if (!prResult.ok) throw new Error(prResult.body.message || "failed to fetch PR");

    const pr = {
      title: prResult.body.title,
      url: prResult.body.html_url,
      state: prResult.body.state,
      number: prResult.body.number,
    };

    sendJson(res, 200, { pr, files });
  } catch (err) {
    sendJson(res, 502, { error: err.message });
  }
}

function serveIndex(res) {
  // Packaged as a single executable: no filesystem next to the binary, so
  // the HTML is embedded as an SEA asset instead (see sea-config.json).
  if (sea.isSea()) {
    let data;
    try {
      data = sea.getAsset("index.html", "utf8");
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("could not read embedded index.html: " + err.message);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(data);
    return;
  }

  fs.readFile(INDEX_HTML, (err, data) => {
    if (err) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("could not read index.html: " + err.message);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/" || url.pathname === "/index.html") {
    serveIndex(res);
    return;
  }

  if (url.pathname === "/api/auth/start") {
    handleAuthStart(req, res);
    return;
  }
  if (url.pathname === "/api/auth/poll") {
    handleAuthPoll(req, res);
    return;
  }
  if (url.pathname === "/api/auth/status") {
    handleAuthStatus(req, res);
    return;
  }
  if (url.pathname === "/api/pr") {
    handlePrApi(req, res, url.searchParams);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

loadStoredToken();
server.listen(PORT, () => {
  console.log(`PR diff reviewer running at http://localhost:${PORT}`);
});

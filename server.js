#!/usr/bin/env node
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const PORT = process.env.PORT || 3300;
const INDEX_HTML = path.join(__dirname, "index.html");

function execFileP(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr && stderr.trim() ? stderr.trim() : err.message));
        return;
      }
      resolve(stdout);
    });
  });
}

function checkGhAuth() {
  execFile("gh", ["auth", "status"], (err) => {
    if (err) {
      console.error(
        "warning: `gh auth status` failed - the /api/pr endpoint will not work until " +
          "the gh CLI is installed and authenticated (see https://cli.github.com)."
      );
    }
  });
}

// owner/repo: letters, digits, dots, dashes, underscores only (GitHub's own
// allowed charset, roughly) - rejected before ever reaching execFile.
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const NUMBER_RE = /^[0-9]+$/;

async function handlePrApi(req, res, query) {
  const repo = query.get("repo") || "";
  const number = query.get("number") || "";

  if (!REPO_RE.test(repo)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid repo, expected owner/name" }));
    return;
  }
  if (!NUMBER_RE.test(number)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid PR number" }));
    return;
  }

  try {
    const [filesJson, prJson] = await Promise.all([
      execFileP("gh", [
        "api",
        `repos/${repo}/pulls/${number}/files`,
        "--paginate",
      ]),
      execFileP("gh", [
        "pr",
        "view",
        number,
        "--repo",
        repo,
        "--json",
        "title,url,state,number",
      ]),
    ]);

    const files = JSON.parse(filesJson);
    const pr = JSON.parse(prJson);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ pr, files }));
  } catch (err) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err.message }));
  }
}

function serveIndex(res) {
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

  if (url.pathname === "/api/pr") {
    handlePrApi(req, res, url.searchParams);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

checkGhAuth();
server.listen(PORT, () => {
  console.log(`PR diff reviewer running at http://localhost:${PORT}`);
});

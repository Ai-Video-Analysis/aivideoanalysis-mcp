#!/usr/bin/env node
// MCP stdio smoke test: initialize -> notifications/initialized -> tools/list.
// Also checks input validation paths that never reach the paid API.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "..", "dist", "index.js");
const env = { ...process.env };
delete env.AIVA_API_KEY; // smoke test must not spend credits

const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"], env });
let buf = "";
const pending = new Map();
let stderr = "";
child.stderr.on("data", (d) => { stderr += d.toString(); });
child.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

let nextId = 1;
function request(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15000);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
function notify(method, params = {}) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

const failures = [];
function check(cond, label) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures.push(label);
}

try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "aivideoanalysis-mcp-smoke", version: "0.0.1" },
  });
  console.log("initialize ->", JSON.stringify(init.result));
  check(init.result?.serverInfo?.name === "aivideoanalysis-mcp", "initialize returns serverInfo.name aivideoanalysis-mcp");
  check(Boolean(init.result?.capabilities?.tools), "initialize advertises tools capability");

  notify("notifications/initialized");

  const list = await request("tools/list");
  const tools = list.result?.tools ?? [];
  console.log("tools/list ->", JSON.stringify(tools.map((t) => t.name)));
  const names = tools.map((t) => t.name).sort();
  check(JSON.stringify(names) === JSON.stringify(["account_balance", "pose_from_image", "pose_from_video"]), "tools/list returns exactly the 3 expected tools");
  for (const t of tools) {
    console.log(`  - ${t.name}: inputs=[${Object.keys(t.inputSchema?.properties ?? {}).join(", ")}]`);
    check(typeof t.description === "string" && t.description.length > 0, `${t.name} has a description`);
  }
  const vid = tools.find((t) => t.name === "pose_from_video");
  const vidProps = Object.keys(vid?.inputSchema?.properties ?? {});
  check(["video_path", "video_url", "fps", "max_frames"].every((p) => vidProps.includes(p)), "pose_from_video exposes video_path, video_url, fps, max_frames");
  const img = tools.find((t) => t.name === "pose_from_image");
  const imgProps = Object.keys(img?.inputSchema?.properties ?? {});
  check(["image_path", "image_url"].every((p) => imgProps.includes(p)), "pose_from_image exposes image_path, image_url");

  // No API key configured: every tool must fail cleanly without calling the API.
  for (const name of ["account_balance", "pose_from_image"]) {
    const args = name === "pose_from_image" ? { image_path: "/nonexistent.jpg" } : {};
    const res = await request("tools/call", { name, arguments: args });
    const text = res.result?.content?.[0]?.text ?? "";
    check(res.result?.isError === true && text.includes("AIVA_API_KEY is not set"), `${name} without AIVA_API_KEY returns a clean error`);
  }

  check(stderr.trim() === "", "no stderr output from server" + (stderr.trim() ? `: ${stderr.trim()}` : ""));
} catch (e) {
  failures.push(e.message);
  console.log("FAIL ", e.message);
} finally {
  child.kill();
}
console.log(failures.length === 0 ? "SMOKE TEST PASSED" : `SMOKE TEST FAILED (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { BOT_AGENT, CHANNEL_VERSION } from "../src/client.mjs";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  encoding: "utf8",
}));
assert.equal(pack.version, pkg.version);
assert.equal(BOT_AGENT, "MuseWeixinBridge/" + pkg.version);
assert.ok(CHANNEL_VERSION.endsWith("/muse-weixin-bridge-" + pkg.version));

const expected = [
  "package.json", "LICENSE", "README.md", "SKILL.md", "CHANGELOG.md", "SECURITY.md",
  "examples/muse-hook.sh", "examples/muse-hook.md",
  ...["cdn", "cli", "client", "content", "errors", "listener", "login", "media", "queue", "runtime",
    "schedule", "session", "state", "status", "voice"]
    .map(module => "src/" + module + ".mjs"),
];
assert.deepEqual(pack.files.map(f => f.path).sort(), expected.sort());
for (const file of expected.filter(f => f.endsWith(".md"))) {
  const links = fs.readFileSync(file, "utf8").matchAll(/\]\(([^)]+)\)/g);
  for (const [, target] of links) {
    if (/^(?:https:|#)/.test(target)) continue;
    const url = new URL(target, new URL("../" + file, import.meta.url));
    assert.ok(fs.existsSync(url), "Broken local link in " + file + " -> " + target);
  }
}
console.log(`${pack.name}@${pack.version} · ${expected.length} expected files · local links OK`);

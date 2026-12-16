import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readme = await readFile(path.join(root, "README.md"), "utf8");
const targets = [...readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1]);
const external = new Set();
let localCount = 0;

for (const target of targets) {
  if (/^https?:\/\//.test(target)) {
    external.add(target);
    continue;
  }
  if (/^(mailto:|#)/.test(target)) continue;

  const localPath = decodeURIComponent(target.split("#")[0]);
  if (!localPath) continue;
  try {
    await stat(path.resolve(root, localPath));
    localCount += 1;
  } catch {
    throw new Error(`README link does not exist: ${target}`);
  }
}

async function checkExternal(url) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
        headers: { "user-agent": "ai-pet-agent-protocol-link-check" },
      });
      await response.body?.cancel();
      if (response.ok) return;
      lastError = new Error(`${response.status} ${response.statusText}`);
      if (response.status < 500) break;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`${url}: ${lastError?.message ?? "request failed"}`);
}

for (const url of [...external].sort()) {
  try {
    await checkExternal(url);
  } catch (error) {
    throw new Error(`README external link failed: ${error.message}`);
  }
}

console.log(`Checked ${localCount} local and ${external.size} external README links.`);

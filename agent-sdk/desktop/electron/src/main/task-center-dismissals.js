const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

function validId(id) {
  return typeof id === "string" && id.length <= 512 && /^(?:step|task):[^\x00-\x1f\x7f]+$/.test(id);
}

function entryName(id) {
  return createHash("sha256").update(id).digest("hex") + ".retry";
}

function dismissalDir(dataDir) {
  return path.join(dataDir, "task-center-dismissals");
}

function list(dataDir) {
  const dir = dismissalDir(dataDir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const ids = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[0-9a-f]{64}\.retry$/.test(entry.name)) continue;
    try {
      const id = fs.readFileSync(path.join(dir, entry.name), "utf8");
      if (validId(id) && entryName(id) === entry.name) ids.push(id);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return ids;
}

function set(dataDir, id, dismissed) {
  if (!validId(id) || typeof dismissed !== "boolean") throw new Error("无效的待办记录");
  const dir = dismissalDir(dataDir);
  const file = path.join(dir, entryName(id));
  if (!dismissed) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  // Independent entries let overlapping writes for different retries coexist.
  const temp = path.join(dir, randomUUID() + ".tmp");
  try {
    fs.writeFileSync(temp, id, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { list, set };

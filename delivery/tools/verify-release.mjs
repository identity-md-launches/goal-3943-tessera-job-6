#!/usr/bin/env node
// Checks FROZEN.json against the actual bundle, patch and SHA256SUMS beside it.
// Needs no git and no base checkout, so it does not rebuild the tree: that is
// the release worker's job. It proves no test passed. See README.md.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { finish, frozenSchemaErrors, readJson } from "./lib.mjs";

const NAME = "verify-release";
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_OBJECT_BYTES = 64 * 1024 * 1024;
const TRAILER = /^(?:(?:co-authored|signed-off|assisted|generated|reviewed)-by:|\W*generated with\b)/imu;

const hash = (algorithm, ...parts) => {
  const digest = createHash(algorithm);
  for (const part of parts) digest.update(part);
  return digest.digest("hex");
};

function readArtifact(directory, path) {
  if (path !== posix.normalize(path) || path.startsWith("/") || path.startsWith("..") || path.includes("\\")) {
    throw new Error(`${path}: must be a plain path relative to the directory of FROZEN.json`);
  }
  const file = resolve(directory, path);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new Error(`${path}: no such regular file (paths are relative to the directory of FROZEN.json)`);
  }
  return readFileSync(file);
}

function parseBundle(bytes) {
  const end = bytes.indexOf("\n\n");
  const [signature, ...lines] = bytes.subarray(0, Math.max(end, 0)).toString("utf8").split("\n");
  if (!/^# v[23] git bundle$/u.test(signature)) throw new Error("bundle: not a git bundle");
  const prerequisites = [];
  const tips = [];
  for (const line of lines) {
    if (line === "@object-format=sha1") continue;
    const match = /^(-?)([0-9a-f]{40})(?: |$)/u.exec(line);
    if (!match) throw new Error(`bundle: unsupported header line: ${line}`);
    (match[1] ? prerequisites : tips).push(match[2]);
  }
  return { prerequisites, tips, pack: bytes.subarray(end + 2) };
}

function applyDelta(base, delta) {
  let at = 0;
  const readSize = () => {
    let size = 0;
    let scale = 1;
    let byte;
    do {
      byte = delta[at++];
      size += (byte & 0x7f) * scale;
      scale *= 128;
    } while (byte & 0x80);
    return size;
  };
  if (readSize() !== base.length) throw new Error("bundle: delta base has the wrong size");
  const size = readSize();
  const parts = [];
  while (at < delta.length) {
    const op = delta[at++];
    if (op & 0x80) {
      let offset = 0;
      let length = 0;
      for (let i = 0; i < 4; i++) if (op & (1 << i)) offset += delta[at++] * 2 ** (8 * i);
      for (let i = 0; i < 3; i++) if (op & (0x10 << i)) length += delta[at++] * 2 ** (8 * i);
      parts.push(base.subarray(offset, offset + (length || 0x10000)));
    } else {
      if (op === 0) throw new Error("bundle: invalid delta");
      parts.push(delta.subarray(at, at + op));
      at += op;
    }
  }
  const result = Buffer.concat(parts);
  if (result.length !== size) throw new Error("bundle: delta result has the wrong size");
  return result;
}

// Returns every object the pack holds in full. Objects stored as a delta
// against the base repository cannot be rebuilt here and are only counted.
function readPack(pack) {
  if (pack.length < 32 || pack.toString("latin1", 0, 4) !== "PACK") throw new Error("bundle: no pack data");
  const trailer = pack.length - 20;
  if (hash("sha1", pack.subarray(0, trailer)) !== pack.toString("hex", trailer)) {
    throw new Error("bundle: pack checksum does not match");
  }
  const types = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };
  const entries = [];
  let at = 12;
  for (let count = pack.readUInt32BE(8); count > 0; count--) {
    const start = at;
    let byte = pack[at++];
    const code = (byte >> 4) & 7;
    let size = byte & 15;
    for (let scale = 16; byte & 0x80; scale *= 128) {
      byte = pack[at++];
      size += (byte & 0x7f) * scale;
    }
    const entry = { start, type: types[code] };
    if (code === 6) {
      byte = pack[at++];
      let distance = byte & 0x7f;
      while (byte & 0x80) {
        byte = pack[at++];
        distance = (distance + 1) * 128 + (byte & 0x7f);
      }
      entry.base = start - distance;
    } else if (code === 7) {
      entry.base = pack.toString("hex", at, at + 20);
      at += 20;
    } else if (!entry.type) {
      throw new Error("bundle: unknown object type in pack");
    }
    const { buffer, engine } = inflateSync(pack.subarray(at, trailer), {
      info: true,
      maxOutputLength: MAX_OBJECT_BYTES,
    });
    if (buffer.length !== size) throw new Error("bundle: packed object has the wrong size");
    at += engine.bytesWritten;
    entry.data = buffer;
    entries.push(entry);
  }
  if (at !== trailer) throw new Error("bundle: unexpected data after the last packed object");

  const known = new Map(); // By pack offset and by object id.
  const objects = new Map();
  let pending = entries;
  for (;;) {
    const waiting = [];
    for (const { start, type, base, data } of pending) {
      const from = base === undefined ? undefined : known.get(base);
      if (base !== undefined && !from) {
        waiting.push({ start, base, data });
        continue;
      }
      const object = from ? { type: from.type, data: applyDelta(from.data, data) } : { type, data };
      const id = hash("sha1", `${object.type} ${object.data.length}\0`, object.data);
      known.set(start, object).set(id, object);
      objects.set(id, object);
    }
    if (waiting.length === pending.length || waiting.length === 0) return { objects, unresolved: waiting.length };
    pending = waiting;
  }
}

function checkBundle(bytes, frozen, errors) {
  const { prerequisites, tips, pack } = parseBundle(bytes);
  if (prerequisites.length !== 1 || prerequisites[0] !== frozen.parent) {
    errors.push(`bundle: prerequisite must be exactly ${frozen.parent}, got ${prerequisites.join(", ") || "none"}`);
  }
  if (tips.length === 0 || tips.some((tip) => tip !== frozen.commit)) {
    errors.push(`bundle: every ref must be ${frozen.commit}, got ${tips.join(", ") || "none"}`);
  }
  const { objects, unresolved } = readPack(pack);
  const commits = [...objects].filter(([, { type }]) => type === "commit");
  if (commits.length !== 1) errors.push(`bundle: must hold exactly one commit, holds ${commits.length}`);
  const commit = objects.get(frozen.commit);
  if (commit?.type !== "commit") {
    errors.push(`bundle: does not hold commit ${frozen.commit} in full`);
  } else {
    const text = commit.data.toString("utf8");
    const split = text.indexOf("\n\n");
    const header = text.slice(0, split).split("\n");
    const field = (name) =>
      header.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));
    if (field("tree").join() !== frozen.tree) errors.push(`bundle: commit tree is ${field("tree")}, not ${frozen.tree}`);
    if (field("parent").join() !== frozen.parent) {
      errors.push(`bundle: commit parent is ${field("parent").join(", ") || "none"}, not only ${frozen.parent}`);
    }
    const trailer = TRAILER.exec(text.slice(split + 2));
    if (trailer) errors.push(`bundle: commit message has an attribution trailer: ${trailer[0].trim()}`);
  }
  const blobs = [...objects].filter(([, { type }]) => type === "blob").map(([id]) => id);
  return { blobs, unresolved };
}

// The patch must name the frozen commit and carry every blob the bundle adds.
function checkPatch(bytes, frozen, blobs, errors) {
  const text = bytes.toString("latin1");
  const named = [...text.matchAll(/^From ([0-9a-f]{40}) /gmu)];
  if (named.length !== 1 || named[0].index !== 0 || named[0][1] !== frozen.commit) {
    errors.push(
      `patch: must be one mail patch starting "From ${frozen.commit}" ` +
        "(git format-patch -1 --stdout --binary --full-index COMMIT)",
    );
  }
  const files = [...text.matchAll(/^diff --git (.*)$/gmu)];
  if (files.length === 0) {
    errors.push("patch: changes no file");
    return 0;
  }
  for (const [, paths] of files) {
    if (/(?:^| )"?[ab]\/(?:delivery|artifacts)\//u.test(paths)) {
      errors.push(`patch: delivery files must stay out of the product commit: ${paths}`);
    }
  }
  const ids = [...text.slice(files[0].index).matchAll(/^index [0-9a-f]+\.\.([0-9a-f]+)/gmu)].map(([, id]) => id);
  for (const blob of blobs) {
    if (!ids.some((id) => blob.startsWith(id))) errors.push(`patch: lacks blob ${blob}, which the bundle adds`);
  }
  return files.length;
}

function checkSums(directory, artifacts, errors) {
  const listed = new Map();
  for (const line of readArtifact(directory, "SHA256SUMS").toString("utf8").split("\n")) {
    if (line === "") continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/u.exec(line);
    if (!match) errors.push(`SHA256SUMS: malformed line: ${line}`);
    else if (listed.has(match[2])) errors.push(`SHA256SUMS: ${match[2]} is listed twice`);
    else listed.set(match[2], match[1]);
  }
  for (const { path } of artifacts) if (!listed.has(path)) errors.push(`SHA256SUMS: does not list ${path}`);
  for (const [path, expected] of listed) {
    try {
      const actual = hash("sha256", readArtifact(directory, path));
      if (actual !== expected) errors.push(`SHA256SUMS: ${path} hashes to ${actual}, not ${expected}`);
    } catch (error) {
      errors.push(`SHA256SUMS: ${error.message}`);
    }
  }
}

function main([frozenPath, ...extra]) {
  if (extra.length > 0 || frozenPath?.startsWith("-")) {
    console.error("usage: node delivery/tools/verify-release.mjs [FROZEN.json]");
    process.exitCode = 2;
    return;
  }
  const path = frozenPath ?? fileURLToPath(new URL("../FROZEN.json", import.meta.url));
  const directory = dirname(resolve(path));
  const frozen = readJson(path);
  const errors = frozenSchemaErrors(frozen);
  if (errors.length > 0) return finish(NAME, errors);

  const attempt = (action) => {
    try {
      return action();
    } catch (error) {
      errors.push(error.message);
      return undefined;
    }
  };
  const contents = new Map();
  for (const { path: name, size, sha256 } of frozen.artifacts) {
    if (contents.has(name)) errors.push(`FROZEN.json: ${name} is listed twice`);
    if (name === "FROZEN.json" || name === "SHA256SUMS") errors.push(`FROZEN.json: ${name} cannot be an artifact`);
    const bytes = attempt(() => readArtifact(directory, name));
    contents.set(name, bytes);
    if (!bytes) continue;
    if (bytes.length !== size) errors.push(`${name}: ${bytes.length} bytes, FROZEN.json says ${size}`);
    const actual = hash("sha256", bytes);
    if (actual !== sha256) errors.push(`${name}: hashes to ${actual}, FROZEN.json says ${sha256}`);
  }
  const total = [...contents.values()].reduce((sum, bytes) => sum + (bytes?.length ?? 0), 0);
  if (total >= MAX_TOTAL_BYTES) errors.push(`artifacts: ${total} bytes, must stay below ${MAX_TOTAL_BYTES}`);
  attempt(() => checkSums(directory, frozen.artifacts, errors));

  const only = (extension) => {
    const names = [...contents.keys()].filter((name) => name.endsWith(extension));
    if (names.length !== 1) errors.push(`FROZEN.json: needs exactly one ${extension} artifact, has ${names.length}`);
    return names.length === 1 ? contents.get(names[0]) : undefined;
  };
  const bundle = only(".bundle");
  const patch = only(".patch");
  const packed = bundle && attempt(() => checkBundle(bundle, frozen, errors));
  const files = patch && checkPatch(patch, frozen, packed?.blobs ?? [], errors);

  finish(NAME, errors, [
    `commit ${frozen.commit}, parent ${frozen.parent}, tree ${frozen.tree}`,
    `${contents.size} artifact(s), ${total} bytes: sizes, hashes and SHA256SUMS match`,
    `patch names the commit, changes ${files} file(s) and carries the ${packed?.blobs.length} blob(s) read from the bundle`,
    `not compared: ${packed?.unresolved} bundled object(s) stored as deltas against the base`,
    "this does not rebuild the tree from the base and does not prove that any test passed",
  ]);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  finish(NAME, [error.message]);
}

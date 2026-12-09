import { inflateRawSync } from "node:zlib";
import { check } from "./private-files.mjs";
import { isDeepStrictEqual } from "node:util";
import { createSourceZip } from "../deploy-operations-dashboard-code.mjs";
import labels from "../functions/operations-dashboard/src/app-labels.js";
import { validateObservedAppLabels } from "../app-labels.mjs";

// SCF can repackage the uploaded sources with installed dependencies.
function directory(zip) {
  const start = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  check(
    start >= 0 && start + 22 + zip.readUInt16LE(start + 20) === zip.length,
    "UNSUPPORTED_DEPLOYED_ZIP",
  );
  const count = zip.readUInt16LE(start + 10);
  let offset = zip.readUInt32LE(start + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    check(zip.readUInt32LE(offset) === 0x02014b50, "INVALID_DEPLOYED_ZIP");
    const len = zip.readUInt16LE(offset + 28),
      name = zip
        .toString("utf8", offset + 46, offset + 46 + len)
        .replace(/^\.\//, "");
    check(
      !entries.has(name) &&
        !name.includes("\\") &&
        !name.split("/").includes("..") &&
        !name.startsWith("/"),
      "AMBIGUOUS_DEPLOYED_ZIP",
    );
    const rawName = zip.subarray(offset + 46, offset + 46 + len);
    const local = zip.readUInt32LE(offset + 42);
    check(
      zip.readUInt32LE(local) === 0x04034b50 &&
        zip.readUInt16LE(local + 26) === len &&
        zip.readUInt16LE(local + 8) === zip.readUInt16LE(offset + 10) &&
        zip.readUInt16LE(local + 6) === zip.readUInt16LE(offset + 8) &&
        (zip.readUInt16LE(local + 6) & 1) === 0 &&
        rawName.equals(zip.subarray(local + 30, local + 30 + len)),
      "AMBIGUOUS_DEPLOYED_ZIP",
    );
    entries.set(name, {
      rawName: rawName.toString("utf8"),
      central: offset,
      attributes: zip.readUInt32LE(offset + 38),
      system: zip[offset + 5],
      method: zip.readUInt16LE(offset + 10),
      size: zip.readUInt32LE(offset + 24),
      packed: zip.readUInt32LE(offset + 20),
      local: zip.readUInt32LE(offset + 42),
      type: zip.readUInt32LE(offset + 38) >>> 28,
    });
    offset +=
      46 + len + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  check(offset === start, "INVALID_DEPLOYED_ZIP");
  return entries;
}
function contents(zip, entry, strictArchive = false) {
  const { local, method, size, packed, type } = entry;
  check(
    (type === 0 || type === 8 || (strictArchive && [4, 10].includes(type))) &&
      size <= (strictArchive ? 50_000_000 : 1000000) &&
      zip.readUInt32LE(local) === 0x04034b50 &&
      [0, 8].includes(method),
    "UNSUPPORTED_SOURCE_ENTRY",
  );
  const pos =
    local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  const bytes = zip.subarray(pos, pos + packed);
  check(bytes.length === packed, "INVALID_DEPLOYED_ZIP");
  const result =
    method === 0
      ? bytes
      : inflateRawSync(bytes, { maxOutputLength: Math.max(1, size) });
  check(result.length === size, "INVALID_DEPLOYED_ZIP");
  return result;
}
const labelPath = "src/app-labels.json";
export function packagedLabels(zip) {
  const entry = directory(zip).get(labelPath);
  check(entry && [0, 8].includes(entry.type), "LABEL_CATALOG_MISSING");
  return labels.validateAppLabels(
    JSON.parse(contents(zip, entry).toString("utf8")),
  );
}
export function verifyLabelPatch(original, patched, id, name) {
  validateObservedAppLabels([id], { [id]: name });
  const before = directory(original),
    after = directory(patched);
  check(
    before.size === after.size &&
      isDeepStrictEqual(packagedLabels(patched), {
        ...packagedLabels(original),
        [id]: name,
      }),
    "LABEL_PATCH_MISMATCH",
  );
  let total = 0;
  for (const [path, left] of before) {
    const right = after.get(path);
    check(
      right &&
        right.rawName === left.rawName &&
        left.attributes === right.attributes &&
        left.system === right.system,
      "LABEL_PATCH_METADATA_CHANGED",
    );
    total += Math.max(left.size, right.size);
    check(total <= 256_000_000, "UNSUPPORTED_DEPLOYED_ZIP");
    if (path !== labelPath)
      check(
        left.size === right.size &&
          contents(original, left, true).equals(contents(patched, right, true)),
        "LABEL_PATCH_CONTENT_CHANGED",
      );
  }
}

// Keep every other local ZIP record byte-for-byte, including links and dependency files.
export function buildLabelPatch(original, id, name) {
  const catalog = packagedLabels(original);
  validateObservedAppLabels([id], { [id]: name });
  const single = createSourceZip([
    {
      name: directory(original).get(labelPath).rawName,
      body: Buffer.from(
        JSON.stringify({ ...catalog, [id]: name }, null, 2) + "\n",
      ),
    },
  ]);
  const replacement = directory(single).get(labelPath);
  const entries = [...directory(original).entries()];
  const centralStart = entries[0][1].central;
  const end = original.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  const ordered = entries.slice().sort((a, b) => a[1].local - b[1].local);
  const local = [],
    offsets = new Map();
  let length = 0;
  for (const [i, [path, entry]] of ordered.entries()) {
    const bytes =
      path === labelPath
        ? single.subarray(0, replacement.central)
        : original.subarray(
            entry.local,
            ordered[i + 1]?.[1].local ?? centralStart,
          );
    offsets.set(path, length);
    local.push(bytes);
    length += bytes.length;
  }
  const records = entries.map(([path, entry], i) => {
    const rec = Buffer.from(
      original.subarray(entry.central, entries[i + 1]?.[1].central ?? end),
    );
    if (path === labelPath) {
      single.copy(rec, 6, replacement.central + 6, replacement.central + 28);
    }
    rec.writeUInt32LE(offsets.get(path), 42);
    return rec;
  });
  const footer = Buffer.from(original.subarray(end));
  footer.writeUInt32LE(length, 16);
  const patched = Buffer.concat([...local, ...records, footer]);
  verifyLabelPatch(original, patched, id, name);
  return patched;
}
export function matchesUploadedSource(upload, actual) {
  const expected = directory(upload),
    found = directory(actual);
  for (const [name, original] of expected) {
    const entry = found.get(name);
    if (
      !entry ||
      entry.size !== original.size ||
      !contents(upload, original).equals(contents(actual, entry))
    )
      return false;
  }
  return [...found.keys()].every(
    (name) =>
      expected.has(name) ||
      name.endsWith("/") ||
      name.startsWith("node_modules/") ||
      name === "package-lock.json",
  );
}

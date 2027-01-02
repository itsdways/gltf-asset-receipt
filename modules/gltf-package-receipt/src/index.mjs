// @ts-nocheck
/**
 * Node entry for the isolated .gltf package candidate.
 * Do not import this file from a browser bundle: it uses node:fs.
 * GLB check/verify from gltf-asset-receipt is not invoked or modified here.
 */
import { link, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { MAX_FILE_BYTES, MAX_RECEIPT_BYTES } from "./codes.mjs";
import { inspectGltfPackage, stableStringify } from "./inspect.mjs";
import { createNodeProbe, readNamedFile } from "./node-probe.mjs";

export {
  CODES,
  MAX_FILE_BYTES,
  MAX_RECEIPT_BYTES,
  MAX_RESOURCES,
  SPEC_NAME,
  SPEC_VERSION,
  classifyUri,
  createMapProbe,
  inspectGltfPackage,
  stableStringify,
} from "./inspect.mjs";
export { createNodeProbe } from "./node-probe.mjs";

function usageError(message) {
  const error = new Error(message);
  error.code = "USAGE";
  return error;
}

/** Inspect a .gltf file and the external resources beside it. */
export async function inspectGltfFile(gltfPath) {
  const resolved = path.resolve(gltfPath);
  const name = path.basename(resolved);
  if (!name.toLowerCase().endsWith(".gltf")) {
    throw usageError(
      "Only a .gltf package entry is accepted. GLB acceptance is a separate gate and is not modified by this module.",
    );
  }
  const opened = await readNamedFile(resolved, MAX_FILE_BYTES);
  const probe = createNodeProbe(path.dirname(resolved));
  if (opened.unread) {
    return inspectGltfPackage(new Uint8Array(), probe, { name, oversized: opened.byteSize });
  }
  return inspectGltfPackage(opened.bytes, probe, { name });
}

/** Inspect and publish a new receipt. Existing paths are left untouched. */
export async function publishPackageReceipt(gltfPath, receiptPath) {
  const receipt = await inspectGltfFile(gltfPath);
  const content = Buffer.from(stableStringify(receipt, 2), "utf8");
  if (content.length > MAX_RECEIPT_BYTES) {
    throw usageError("Receipt exceeds size limit; no output written");
  }
  const finalPath = path.resolve(receiptPath);
  const temp = path.join(
    path.dirname(finalPath),
    ".pkg-receipt-" + randomBytes(16).toString("hex") + ".tmp",
  );
  let fh;
  let created = false;
  try {
    fh = await open(temp, "wx", 0o600);
    created = true;
    await fh.writeFile(content);
    await fh.sync();
    await fh.close();
    fh = null;
    try {
      await link(temp, finalPath);
    } catch (error) {
      if (error && error.code === "EEXIST") throw usageError("Receipt path already exists");
      throw error;
    }
    const back = await readFile(finalPath);
    if (!back.equals(content)) throw usageError("Published receipt failed readback");
  } finally {
    if (fh) await fh.close().catch(() => {});
    if (created) await unlink(temp).catch((error) => {
      if (!error || error.code !== "ENOENT") throw error;
    });
  }
  return receipt;
}

/** Re-inspect the package and require the saved receipt to match byte for byte in value. */
export async function verifyPackageReceipt(gltfPath, receiptPath) {
  let opened;
  try {
    opened = await readNamedFile(receiptPath, MAX_RECEIPT_BYTES);
  } catch (error) {
    if (error && error.code === "USAGE" && /regular file/.test(String(error.message))) {
      throw usageError("Receipt is not a regular file");
    }
    throw usageError("Receipt is unreadable");
  }
  if (opened.unread) throw usageError("Receipt exceeds size limit");
  let saved;
  try {
    saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(opened.bytes));
  } catch {
    throw usageError("Receipt is not JSON");
  }
  const fresh = await inspectGltfFile(gltfPath);
  if (stableStringify(saved) !== stableStringify(fresh)) {
    throw usageError("Receipt mismatch: package bytes or inspection result changed");
  }
  return fresh;
}

// @ts-nocheck
import { CODES, MAX_FILE_BYTES, MAX_RECEIPT_BYTES, MAX_RESOURCES, SPEC_NAME, SPEC_VERSION } from "./codes.mjs";
import { classifyUri } from "./classify-uri.mjs";
import { sha256Hex, utf8ByteLength } from "./hash.mjs";
import { stableStringify } from "./stable-json.mjs";

export { CODES, MAX_FILE_BYTES, MAX_RECEIPT_BYTES, MAX_RESOURCES, SPEC_NAME, SPEC_VERSION, stableStringify, classifyUri };

function isDict(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function compareFailure(a, b) {
  return (
    a.code.localeCompare(b.code) ||
    String(a.kind ?? "").localeCompare(String(b.kind ?? "")) ||
    (a.index ?? -1) - (b.index ?? -1) ||
    String(a.uri ?? "").localeCompare(String(b.uri ?? "")) ||
    String(a.message ?? "").localeCompare(String(b.message ?? ""))
  );
}

function compareRef(a, b) {
  return a.kind.localeCompare(b.kind) || a.index - b.index;
}

function packageFailure(code, message) {
  return { code, kind: "package", message };
}

function resourceFailure(code, message, kind, index, uri) {
  const row = { code, index, kind, message };
  if (typeof uri === "string") row.uri = uri;
  return row;
}

function finish(parts) {
  const failures = parts.failures.slice().sort(compareFailure);
  const resources = parts.resources.slice().sort((a, b) => compareRef(a, b));
  const files = parts.files.slice().sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const duplicates = parts.duplicates
    .slice()
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return {
    asset: parts.asset,
    duplicates,
    failures,
    files,
    limits: parts.limits,
    resources,
    spec: SPEC_NAME,
    specVersion: SPEC_VERSION,
    status: failures.length === 0 ? "pass" : "fail",
    summary: {
      buffers: resources.filter((row) => row.kind === "buffer").length,
      dataUris: resources.filter((row) => row.disposition === "data-uri").length,
      duplicatePaths: duplicates.length,
      embeddedBufferViews: resources.filter((row) => row.disposition === "embedded-buffer-view")
        .length,
      externalFiles: files.length,
      failures: failures.length,
      glbOnlyBuffers: resources.filter((row) => row.disposition === "glb-buffer").length,
      images: resources.filter((row) => row.kind === "image").length,
    },
  };
}

function limitsFrom(probe, maxFileBytes, maxResources, maxReceiptBytes) {
  return {
    maxFileBytes,
    maxReceiptBytes,
    maxResources,
    network: "prohibited",
    reader: probe && probe.reader ? probe.reader : "provided-bytes",
    symlinkCheck: probe && probe.symlinkCheck ? probe.symlinkCheck : "unavailable",
  };
}

function emptyLists() {
  return { duplicates: [], failures: [], files: [], resources: [] };
}

function ownMap(source) {
  const bag = Object.create(null);
  if (!source || typeof source !== "object") return bag;
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key !== "string" || !Object.hasOwn(source, key)) continue;
    bag[key] = source[key];
  }
  return bag;
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return null;
}

/**
 * Byte map used by the browser and by tests. Symlink containment cannot be
 * claimed: the caller already resolved names to bytes.
 * `sizes` records files that exist but were not loaded because they are huge.
 * Lookups use own properties only, so inherited names such as "constructor"
 * and "__proto__" are absent files, not Object.prototype values.
 */
export function createMapProbe(files, options = {}) {
  const resources = ownMap(files);
  const sizes = ownMap(options.sizes);
  return {
    reader: "provided-bytes",
    symlinkCheck: "unavailable",
    async readContained(relativePath) {
      if (typeof relativePath === "string" && Object.hasOwn(resources, relativePath)) {
        const view = asBytes(resources[relativePath]);
        if (!view) return { status: "error", message: "read failed" };
        if (view.byteLength > MAX_FILE_BYTES) return { status: "too-large", size: view.byteLength };
        return { status: "ok", bytes: view, symlink: false };
      }
      if (typeof relativePath === "string" && Object.hasOwn(sizes, relativePath)) {
        const size = sizes[relativePath];
        if (Number.isSafeInteger(size) && size >= 0) return { status: "too-large", size };
      }
      return { status: "missing" };
    },
  };
}

function probeMessage(status, relativePath, hit) {
  if (status === "missing") return "Referenced file does not exist: " + relativePath;
  if (status === "escape") {
    return hit && hit.message
      ? hit.message + ": " + relativePath
      : "Symlink target leaves the package directory: " + relativePath;
  }
  if (status === "not-file") return "Path is not a regular file: " + relativePath;
  if (status === "not-directory") return "An intermediate path is not a directory: " + relativePath;
  if (status === "too-large") return "File exceeds the size limit: " + relativePath;
  if (hit && hit.message) return hit.message + ": " + relativePath;
  return "Could not read file: " + relativePath;
}

const PROBE_CODES = {
  missing: CODES.MISSING_RESOURCE,
  escape: CODES.SYMLINK_ESCAPE,
  "not-file": CODES.NOT_A_FILE,
  "not-directory": CODES.NOT_A_DIRECTORY,
  "too-large": CODES.RESOURCE_TOO_LARGE,
  error: CODES.READ_ERROR,
};

/**
 * Inspect glTF JSON bytes. `probe.readContained(relativePath)` is only called
 * for normalized package-relative paths. Remote, absolute, and escaping URIs
 * never reach the probe and are never requested over the network.
 *
 * @param {Uint8Array} gltfBytes
 * @param {{ readContained: Function, reader?: string, symlinkCheck?: string }} probe
 * @param {{ name?: string, maxFileBytes?: number, maxResources?: number, maxReceiptBytes?: number, oversized?: number }} [options]
 */
export async function inspectGltfPackage(gltfBytes, probe, options = {}) {
  const name = options.name || "model.gltf";
  const maxFileBytes =
    Number.isSafeInteger(options.maxFileBytes) && options.maxFileBytes > 0
      ? options.maxFileBytes
      : MAX_FILE_BYTES;
  const maxResources =
    Number.isSafeInteger(options.maxResources) && options.maxResources > 0
      ? options.maxResources
      : MAX_RESOURCES;
  const maxReceiptBytes =
    Number.isSafeInteger(options.maxReceiptBytes) && options.maxReceiptBytes > 0
      ? options.maxReceiptBytes
      : MAX_RECEIPT_BYTES;
  const limits = limitsFrom(probe, maxFileBytes, maxResources, maxReceiptBytes);
  const bytes = gltfBytes instanceof Uint8Array ? gltfBytes : new Uint8Array(gltfBytes || 0);

  if (Number.isSafeInteger(options.oversized) && options.oversized > maxFileBytes) {
    return finish({
      asset: { bytes: options.oversized, name },
      limits,
      ...emptyLists(),
      failures: [
        packageFailure(
          CODES.GLTF_TOO_LARGE,
          "glTF is " + options.oversized + " bytes; limit is " + maxFileBytes,
        ),
      ],
    });
  }

  if (bytes.byteLength > maxFileBytes) {
    return finish({
      asset: { bytes: bytes.byteLength, name },
      limits,
      ...emptyLists(),
      failures: [
        packageFailure(
          CODES.GLTF_TOO_LARGE,
          "glTF is " + bytes.byteLength + " bytes; limit is " + maxFileBytes,
        ),
      ],
    });
  }

  const asset = { bytes: bytes.byteLength, name, sha256: await sha256Hex(bytes) };
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        ? bytes.subarray(3)
        : bytes,
    );
  } catch {
    return finish({
      asset,
      limits,
      ...emptyLists(),
      failures: [packageFailure(CODES.INVALID_JSON, "glTF is not valid UTF-8")],
    });
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return finish({
      asset,
      limits,
      ...emptyLists(),
      failures: [
        packageFailure(
          CODES.INVALID_JSON,
          "glTF JSON could not be parsed: " + (error && error.message ? error.message : "invalid"),
        ),
      ],
    });
  }

  if (!isDict(json) || !isDict(json.asset) || typeof json.asset.version !== "string") {
    return finish({
      asset,
      limits,
      ...emptyLists(),
      failures: [packageFailure(CODES.NOT_GLTF, "JSON is not a glTF asset object with asset.version")],
    });
  }
  if (!/^2\.\d+$/.test(json.asset.version)) {
    return finish({
      asset,
      limits,
      ...emptyLists(),
      failures: [
        packageFailure(
          CODES.UNSUPPORTED_VERSION,
          "Only glTF 2.x JSON packages are checked; asset.version is " + json.asset.version,
        ),
      ],
    });
  }
  if (
    (json.buffers !== undefined && !Array.isArray(json.buffers)) ||
    (json.images !== undefined && !Array.isArray(json.images)) ||
    (json.bufferViews !== undefined && !Array.isArray(json.bufferViews))
  ) {
    return finish({
      asset,
      limits,
      ...emptyLists(),
      failures: [
        packageFailure(CODES.INVALID_STRUCTURE, "buffers, images, and bufferViews must be arrays when present"),
      ],
    });
  }

  const buffers = json.buffers || [];
  const images = json.images || [];
  const views = json.bufferViews || [];
  if (buffers.length + images.length > maxResources) {
    return finish({
      asset,
      limits,
      ...emptyLists(),
      failures: [
        packageFailure(
          CODES.TOO_MANY_RESOURCES,
          "Package lists " +
            (buffers.length + images.length) +
            " buffers and images; limit is " +
            maxResources,
        ),
      ],
    });
  }

  const failures = [];
  const resources = [];
  /** @type {Map<string, {hit: {status: string, size?: number, sha256?: string, symlink?: boolean, message?: string}, references: {index:number, kind:string}[]}>} */
  const attempted = new Map();
  let budget = 1024 + name.length;

  function receiptTooLarge() {
    return finish({
      asset,
      limits,
      ...emptyLists(),
      failures: [
        packageFailure(
          CODES.RECEIPT_TOO_LARGE,
          "Receipt would exceed " + maxReceiptBytes + " bytes",
        ),
      ],
    });
  }

  function charge(amount) {
    budget += amount;
    return budget > maxReceiptBytes;
  }

  async function loadExternal(relativePath) {
    if (attempted.has(relativePath)) return attempted.get(relativePath);
    let hit;
    try {
      hit = await probe.readContained(relativePath);
    } catch {
      hit = { status: "error", message: "read failed" };
    }
    if (!hit || typeof hit.status !== "string") hit = { status: "error", message: "read failed" };
    let stored;
    if (hit.status === "ok") {
      if (!(hit.bytes instanceof Uint8Array)) {
        stored = { status: "error", message: "read failed", symlink: !!hit.symlink };
      } else if (hit.bytes.byteLength > maxFileBytes) {
        stored = { status: "too-large", size: hit.bytes.byteLength, symlink: !!hit.symlink };
      } else {
        const sha256 = await sha256Hex(hit.bytes);
        stored = { status: "ok", size: hit.bytes.byteLength, sha256, symlink: !!hit.symlink };
      }
    } else {
      stored = { status: hit.status, symlink: !!hit.symlink };
      if (typeof hit.message === "string") stored.message = hit.message;
      if (Number.isSafeInteger(hit.size)) stored.size = hit.size;
    }
    const slot = { hit: stored, references: [] };
    attempted.set(relativePath, slot);
    return slot;
  }

  function lengthProblem(declared, actual, uri) {
    if (!Number.isSafeInteger(declared) || declared < 1) {
      return {
        code: CODES.INVALID_BYTE_LENGTH,
        message: "buffer.byteLength must be a positive integer: " + uri,
      };
    }
    if (declared !== actual) {
      return {
        code: CODES.BYTE_LENGTH_MISMATCH,
        message: "buffer.byteLength " + declared + " does not match " + actual + " bytes: " + uri,
      };
    }
    return null;
  }

  async function takeUri(kind, index, uri, declared) {
    const classified = classifyUri(uri, maxFileBytes);
    const row = { disposition: classified.disposition, index, kind, ok: false, uri };
    if (classified.disposition === "rejected") {
      row.code = classified.code;
      row.disposition = "rejected";
      failures.push(resourceFailure(classified.code, classified.message, kind, index, uri));
      resources.push(row);
      return;
    }
    if (classified.disposition === "data-uri") {
      const size = classified.tooLarge ? classified.actualBytes : classified.bytes.byteLength;
      row.actualBytes = size;
      row.mediaType = classified.mediaType;
      if (classified.tooLarge || size > maxFileBytes) {
        row.code = CODES.RESOURCE_TOO_LARGE;
        failures.push(
          resourceFailure(
            CODES.RESOURCE_TOO_LARGE,
            "Data URI exceeds the size limit: " + uri,
            kind,
            index,
            uri,
          ),
        );
        resources.push(row);
        return;
      }
      row.sha256 = await sha256Hex(classified.bytes);
      if (kind === "buffer") {
        if (Number.isSafeInteger(declared)) row.declaredByteLength = declared;
        const problem = lengthProblem(declared, size, uri);
        if (problem) {
          row.code = problem.code;
          failures.push(resourceFailure(problem.code, problem.message, kind, index, uri));
          resources.push(row);
          return;
        }
      }
      row.ok = true;
      resources.push(row);
      return;
    }

    row.disposition = "external-file";
    row.relativePath = classified.relativePath;
    const slot = await loadExternal(classified.relativePath);
    slot.references.push({ index, kind });
    const hit = slot.hit;
    row.symlink = !!hit.symlink;
    if (hit.status !== "ok") {
      const code = PROBE_CODES[hit.status] || CODES.READ_ERROR;
      row.code = code;
      if (hit.status === "too-large" && Number.isSafeInteger(hit.size)) row.actualBytes = hit.size;
      failures.push(
        resourceFailure(code, probeMessage(hit.status, classified.relativePath, hit), kind, index, uri),
      );
      resources.push(row);
      return;
    }
    row.actualBytes = hit.size;
    row.sha256 = hit.sha256;
    if (kind === "buffer") {
      if (Number.isSafeInteger(declared)) row.declaredByteLength = declared;
      const problem = lengthProblem(declared, hit.size, uri);
      if (problem) {
        row.code = problem.code;
        failures.push(resourceFailure(problem.code, problem.message, kind, index, uri));
        resources.push(row);
        return;
      }
    }
    row.ok = true;
    resources.push(row);
  }

  function bufferViewProblem(view) {
    if (!isDict(view)) {
      return { code: CODES.INVALID_BUFFER_VIEW, message: "image bufferView entry is not an object" };
    }
    if (!Number.isInteger(view.buffer) || view.buffer < 0 || view.buffer >= buffers.length) {
      return { code: CODES.INVALID_BUFFER_VIEW, message: "image bufferView.buffer is not a buffer index" };
    }
    const byteOffset = view.byteOffset === undefined ? 0 : view.byteOffset;
    const byteLength = view.byteLength;
    if (!Number.isSafeInteger(byteLength) || byteLength < 1) {
      return {
        code: CODES.INVALID_BUFFER_VIEW,
        message: "image bufferView.byteLength must be a positive integer",
      };
    }
    if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset > Number.MAX_SAFE_INTEGER - byteLength) {
      return {
        code: CODES.INVALID_BUFFER_VIEW,
        message: "image bufferView.byteOffset must be a non-negative integer",
      };
    }
    const bufferRow = resources.find((row) => row.kind === "buffer" && row.index === view.buffer);
    if (!bufferRow || !bufferRow.ok) {
      return {
        code: CODES.REFERENCED_BUFFER_FAILED,
        message: "image bufferView references a buffer that did not pass",
      };
    }
    const size = bufferRow.actualBytes;
    if (!Number.isSafeInteger(size) || byteOffset + byteLength > size) {
      return {
        code: CODES.INVALID_BUFFER_VIEW,
        message: "image bufferView range is outside the referenced buffer",
      };
    }
    return null;
  }

  for (let index = 0; index < buffers.length; index++) {
    const buffer = buffers[index];
    const uriWeight = buffer && typeof buffer.uri === "string" ? utf8ByteLength(buffer.uri) : 0;
    if (charge(320 + uriWeight)) return receiptTooLarge();
    if (!isDict(buffer)) {
      failures.push(resourceFailure(CODES.INVALID_STRUCTURE, "buffer entry is not an object", "buffer", index));
      resources.push({
        code: CODES.INVALID_STRUCTURE,
        disposition: "rejected",
        index,
        kind: "buffer",
        ok: false,
      });
      continue;
    }
    if (buffer.uri === undefined) {
      failures.push(
        resourceFailure(
          CODES.GLB_BUFFER_IN_GLTF,
          "buffer has no uri. In a .gltf file that means a missing external resource; a uri-less buffer is only the GLB BIN chunk.",
          "buffer",
          index,
        ),
      );
      resources.push({
        code: CODES.GLB_BUFFER_IN_GLTF,
        disposition: "glb-buffer",
        index,
        kind: "buffer",
        ok: false,
      });
      continue;
    }
    await takeUri("buffer", index, buffer.uri, buffer.byteLength);
  }

  for (let index = 0; index < images.length; index++) {
    const image = images[index];
    const uriWeight = image && typeof image.uri === "string" ? utf8ByteLength(image.uri) : 64;
    if (charge(320 + uriWeight)) return receiptTooLarge();
    if (!isDict(image)) {
      failures.push(resourceFailure(CODES.INVALID_STRUCTURE, "image entry is not an object", "image", index));
      resources.push({
        code: CODES.INVALID_STRUCTURE,
        disposition: "rejected",
        index,
        kind: "image",
        ok: false,
      });
      continue;
    }
    const hasUri = image.uri !== undefined;
    const hasView = image.bufferView !== undefined;
    if (hasUri && hasView) {
      const uri = typeof image.uri === "string" ? image.uri : undefined;
      failures.push(
        resourceFailure(
          CODES.AMBIGUOUS_IMAGE,
          "image has both uri and bufferView; those are mutually exclusive, so no file was read",
          "image",
          index,
          uri,
        ),
      );
      const row = {
        code: CODES.AMBIGUOUS_IMAGE,
        disposition: "ambiguous",
        index,
        kind: "image",
        ok: false,
      };
      if (uri !== undefined) row.uri = uri;
      if (Number.isInteger(image.bufferView)) row.bufferView = image.bufferView;
      resources.push(row);
      continue;
    }
    if (!hasUri && !hasView) {
      failures.push(
        resourceFailure(
          CODES.INCOMPLETE_IMAGE,
          "image has neither uri nor bufferView",
          "image",
          index,
        ),
      );
      resources.push({
        code: CODES.INCOMPLETE_IMAGE,
        disposition: "incomplete",
        index,
        kind: "image",
        ok: false,
      });
      continue;
    }
    if (hasView) {
      const viewIndex = image.bufferView;
      const row = { disposition: "embedded-buffer-view", index, kind: "image", ok: false };
      if (Number.isInteger(viewIndex)) row.bufferView = viewIndex;
      if (!Number.isInteger(viewIndex) || viewIndex < 0 || viewIndex >= views.length) {
        row.code = CODES.DANGLING_BUFFER_VIEW;
        failures.push(
          resourceFailure(
            CODES.DANGLING_BUFFER_VIEW,
            "image.bufferView does not name an entry in bufferViews",
            "image",
            index,
          ),
        );
        resources.push(row);
        continue;
      }
      if (typeof image.mimeType !== "string" || image.mimeType.length === 0) {
        row.code = CODES.MISSING_MIME_TYPE;
        failures.push(
          resourceFailure(
            CODES.MISSING_MIME_TYPE,
            "image stored in a bufferView requires mimeType",
            "image",
            index,
          ),
        );
        resources.push(row);
        continue;
      }
      const problem = bufferViewProblem(views[viewIndex]);
      if (problem) {
        row.code = problem.code;
        row.mediaType = image.mimeType;
        failures.push(resourceFailure(problem.code, problem.message, "image", index));
        resources.push(row);
        continue;
      }
      row.mediaType = image.mimeType;
      row.ok = true;
      resources.push(row);
      continue;
    }
    await takeUri("image", index, image.uri, undefined);
  }

  const files = [];
  const duplicates = [];
  for (const [relativePath, slot] of attempted) {
    const references = slot.references.slice().sort(compareRef);
    if (references.length > 1) {
      duplicates.push({ count: references.length, references, relativePath });
    }
    if (slot.hit.status !== "ok") continue;
    files.push({
      bytes: slot.hit.size,
      references,
      relativePath,
      sha256: slot.hit.sha256,
      symlink: !!slot.hit.symlink,
    });
  }

  const built = finish({ asset, duplicates, failures, files, limits, resources });
  if (utf8ByteLength(stableStringify(built)) > maxReceiptBytes) return receiptTooLarge();
  return built;
}

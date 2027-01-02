import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, link, truncate } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CODES, MAX_RECEIPT_BYTES, MAX_RESOURCES, classifyUri, createMapProbe, inspectGltfPackage, stableStringify } from "../src/inspect.mjs";
import { sha256Hex, utf8ByteLength, utf8Bytes } from "../src/hash.mjs";
import { decodeBase64 } from "../src/data-uri.mjs";
import { PNG_BASE64, syntheticCases } from "../src/synthetics.mjs";
import { createNodeProbe } from "../src/node-probe.mjs";
import { inspectGltfFile, publishPackageReceipt, verifyPackageReceipt } from "../src/index.mjs";
import { writeAllFixtures, writeSymlinkCase } from "../fixtures/make-fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "src", "cli.mjs");
const casesDir = path.join(root, "fixtures", "cases");

function gltfBytes(value) {
  return utf8Bytes(JSON.stringify(value));
}

async function inspectFiles(files, name = "model.gltf") {
  const calls = [];
  const inner = createMapProbe(files);
  const probe = {
    reader: inner.reader,
    symlinkCheck: inner.symlinkCheck,
    async readContained(relativePath) {
      calls.push(relativePath);
      return inner.readContained(relativePath);
    },
  };
  const receipt = await inspectGltfPackage(files[name], probe, { name });
  return { calls, receipt };
}

function assertSortedKeys(value, trail = "$") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSortedKeys(item, trail + "[" + index + "]"));
    return;
  }
  if (!value || typeof value !== "object") return;
  const keys = Object.keys(value);
  assert.deepEqual(keys, keys.slice().sort(), "unsorted keys at " + trail);
  for (const key of keys) assertSortedKeys(value[key], trail + "." + key);
}

describe("gltf package resource receipt", { concurrency: 1 }, () => {
  before(async () => {
    await writeAllFixtures(casesDir);
  });

  it("classifies local, remote, escaping, and data URIs without reading", () => {
    assert.equal(classifyUri("buffers/./geometry.bin").relativePath, "buffers/geometry.bin");
    assert.equal(classifyUri("buffers/sub/../geometry.bin").relativePath, "buffers/geometry.bin");
    assert.equal(classifyUri("tex%20ture.bin").relativePath, "tex ture.bin");
    assert.equal(classifyUri("caf%C3%A9.bin").relativePath, "café.bin");
    assert.equal(classifyUri("../x.bin").code, CODES.PATH_ESCAPE);
    assert.equal(classifyUri("%2e%2e/%2e%2e/x.bin").code, CODES.PATH_ESCAPE);
    assert.equal(classifyUri("%2e%2e%2fx.bin").code, CODES.UNSAFE_URI);
    assert.equal(classifyUri("https://example.com/a.bin").code, CODES.REMOTE_URL);
    assert.equal(classifyUri("http://example.com/a.bin").code, CODES.REMOTE_URL);
    assert.equal(classifyUri("//example.com/a.bin").code, CODES.REMOTE_URL);
    assert.equal(classifyUri("file:///etc/passwd").code, CODES.ABSOLUTE_URL);
    assert.equal(classifyUri("blob:https://example/id").code, CODES.ABSOLUTE_URL);
    assert.equal(classifyUri("/etc/passwd").code, CODES.ABSOLUTE_PATH);
    assert.equal(classifyUri("C:/Windows/a.bin").code, CODES.ABSOLUTE_PATH);
    assert.equal(classifyUri("a\\b.bin").code, CODES.UNSAFE_URI);
    assert.equal(classifyUri("a.bin?x=1").code, CODES.UNSAFE_URI);
    assert.equal(classifyUri("a.bin#frag").code, CODES.UNSAFE_URI);
    assert.equal(classifyUri("%ZZ").code, CODES.BAD_PERCENT_ENCODING);
    assert.equal(classifyUri("%2").code, CODES.BAD_PERCENT_ENCODING);
    assert.equal(classifyUri("").code, CODES.EMPTY_URI);
    assert.equal(classifyUri(12).code, CODES.INVALID_URI);
    assert.equal(classifyUri("a//b.bin").code, CODES.UNSAFE_URI);
    const data = classifyUri("data:application/octet-stream;base64,AQID");
    assert.equal(data.disposition, "data-uri");
    assert.deepEqual([...data.bytes], [1, 2, 3]);
    const text = classifyUri("data:text/plain,hello%20world");
    assert.equal(text.mediaType, "text/plain");
    assert.equal(new TextDecoder().decode(text.bytes), "hello world");
    assert.equal(classifyUri("data:application/octet-stream;base64,****").code, CODES.BAD_DATA_URI);
  });

  it("accepts a valid multi-file package and distinguishes data URIs from bufferViews", async () => {
    const item = syntheticCases().find((entry) => entry.id === "valid");
    const { calls, receipt } = await inspectFiles(item.files);
    assert.equal(receipt.status, "pass");
    assert.deepEqual(receipt.failures, []);
    assert.deepEqual(
      receipt.resources.map((row) => row.disposition),
      ["external-file", "data-uri", "external-file", "embedded-buffer-view", "data-uri"],
    );
    assert.deepEqual(calls, ["buffers/geometry.bin", "textures/albedo.png"]);
    const geometry = item.files["buffers/geometry.bin"];
    const png = decodeBase64(PNG_BASE64);
    assert.equal(receipt.files.length, 2);
    assert.equal(receipt.files[0].relativePath, "buffers/geometry.bin");
    assert.equal(receipt.files[0].bytes, geometry.byteLength);
    assert.equal(receipt.files[0].sha256, await sha256Hex(geometry));
    assert.equal(receipt.files[0].symlink, false);
    assert.equal(receipt.files[1].sha256, await sha256Hex(png));
    const embedded = receipt.resources.find((row) => row.disposition === "embedded-buffer-view");
    assert.equal(embedded.bufferView, 0);
    assert.equal(embedded.mediaType, "image/png");
    assert.equal(embedded.ok, true);
    assert.equal("relativePath" in embedded, false);
    assert.equal("uri" in embedded, false);
    const dataBuffer = receipt.resources[1];
    assert.equal(dataBuffer.actualBytes, 3);
    assert.equal(dataBuffer.declaredByteLength, 3);
    assert.equal(dataBuffer.mediaType, "application/octet-stream");
    assert.equal(dataBuffer.sha256, await sha256Hex(Uint8Array.from([1, 2, 3])));
    const dataImage = receipt.resources[4];
    assert.equal(dataImage.sha256, await sha256Hex(png));
    assert.equal(receipt.summary.externalFiles, 2);
    assert.equal(receipt.summary.dataUris, 2);
    assert.equal(receipt.summary.embeddedBufferViews, 1);
    assert.equal(receipt.limits.network, "prohibited");
    assert.equal(receipt.limits.symlinkCheck, "unavailable");
    assert.equal(receipt.limits.reader, "provided-bytes");
    const pretty = stableStringify(receipt, 2);
    assert.equal(pretty, stableStringify(JSON.parse(pretty), 2));
    assertSortedKeys(JSON.parse(pretty));
    const again = stableStringify(await inspectGltfPackage(item.files["model.gltf"], createMapProbe(item.files), { name: "model.gltf" }));
    assert.equal(again, stableStringify(receipt));
  });

  it("reports missing files and still hashes files that exist", async () => {
    const item = syntheticCases().find((entry) => entry.id === "missing");
    const { receipt } = await inspectFiles(item.files);
    assert.equal(receipt.status, "fail");
    assert.deepEqual(
      receipt.failures.map((failure) => failure.code),
      [CODES.MISSING_RESOURCE, CODES.MISSING_RESOURCE],
    );
    assert.match(receipt.failures[0].message, /textures\/missing\.png/);
    assert.equal(receipt.resources[0].ok, true);
    assert.equal(receipt.resources[0].sha256, await sha256Hex(item.files["present.bin"]));
    assert.equal(receipt.files.length, 1);
  });

  it("resolves percent-encoded file names once", async () => {
    const item = syntheticCases().find((entry) => entry.id === "percent");
    const { calls, receipt } = await inspectFiles(item.files);
    assert.equal(receipt.status, "pass");
    assert.deepEqual(calls, ["tex ture.bin", "café.bin", "hash#name.png"]);
    assert.deepEqual(
      receipt.files.map((file) => file.relativePath),
      ["café.bin", "hash#name.png", "tex ture.bin"],
    );
    assert.equal(receipt.files.find((file) => file.relativePath === "tex ture.bin").sha256, await sha256Hex(utf8Bytes("TEX ")));
  });

  it("rejects escapes before any probe read", async () => {
    const item = syntheticCases().find((entry) => entry.id === "escape");
    const { calls, receipt } = await inspectFiles(item.files);
    assert.deepEqual(calls, ["kept.bin"]);
    assert.equal(receipt.resources[0].ok, true);
    const codes = receipt.failures.map((failure) => failure.code);
    assert.equal(codes.filter((code) => code === CODES.PATH_ESCAPE).length, 3);
    assert.equal(codes.filter((code) => code === CODES.UNSAFE_URI).length, 1);
    assert.equal(JSON.stringify(receipt).includes("OUTSIDE-SECRET"), false);
    assert.equal(receipt.status, "fail");
  });

  it("records remote and absolute URIs and does not call fetch", async () => {
    const item = syntheticCases().find((entry) => entry.id === "remote");
    const original = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = () => {
      fetchCalls += 1;
      throw new Error("network is prohibited");
    };
    try {
      const { calls, receipt } = await inspectFiles(item.files);
      assert.equal(fetchCalls, 0);
      assert.deepEqual(calls, []);
      assert.deepEqual(
        receipt.failures.map((failure) => failure.code),
        [
          CODES.ABSOLUTE_PATH,
          CODES.ABSOLUTE_PATH,
          CODES.ABSOLUTE_URL,
          CODES.REMOTE_URL,
          CODES.REMOTE_URL,
          CODES.REMOTE_URL,
        ],
      );
      assert.equal(receipt.files.length, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("keeps duplicate references on one file hash", async () => {
    const item = syntheticCases().find((entry) => entry.id === "duplicate");
    const { calls, receipt } = await inspectFiles(item.files);
    assert.equal(receipt.status, "pass");
    assert.deepEqual(calls, ["shared.bin"]);
    assert.equal(receipt.files.length, 1);
    assert.equal(receipt.files[0].references.length, 3);
    assert.equal(receipt.duplicates.length, 1);
    assert.equal(receipt.duplicates[0].count, 3);
    assert.equal(receipt.summary.duplicatePaths, 1);
    assert.equal(receipt.files[0].sha256, await sha256Hex(item.files["shared.bin"]));
    assert.equal(receipt.resources.every((row) => row.sha256 === receipt.files[0].sha256), true);
  });

  it("fails invalid JSON with a package-level code", async () => {
    const item = syntheticCases().find((entry) => entry.id === "invalid-json");
    const { receipt } = await inspectFiles(item.files);
    assert.equal(receipt.status, "fail");
    assert.equal(receipt.failures[0].code, CODES.INVALID_JSON);
    assert.equal(receipt.failures[0].kind, "package");
    assert.equal(receipt.resources.length, 0);
    assert.equal(typeof receipt.asset.sha256, "string");
  });

  it("records a byteLength mismatch and the actual hash", async () => {
    const item = syntheticCases().find((entry) => entry.id === "bytelength");
    const { receipt } = await inspectFiles(item.files);
    assert.equal(receipt.status, "fail");
    const mesh = receipt.resources[0];
    assert.equal(mesh.code, CODES.BYTE_LENGTH_MISMATCH);
    assert.equal(mesh.declaredByteLength, 4);
    assert.equal(mesh.actualBytes, 8);
    assert.equal(mesh.sha256, await sha256Hex(item.files["mesh.bin"]));
    assert.equal(receipt.resources[1].ok, true);
    assert.equal(receipt.files.length, 2);
  });

  it("covers structural resource codes", async () => {
    async function codesFor(json) {
      const { calls, receipt } = await inspectFiles({ "model.gltf": gltfBytes(json) });
      return { calls, codes: receipt.failures.map((failure) => failure.code), receipt };
    }
    assert.deepEqual((await codesFor({ asset: { version: "2.0" }, buffers: [{}] })).codes, [CODES.GLB_BUFFER_IN_GLTF]);
    const ambiguous = await codesFor({
      asset: { version: "2.0" },
      images: [{ bufferView: 0, uri: "x.png" }],
    });
    assert.deepEqual(ambiguous.codes, [CODES.AMBIGUOUS_IMAGE]);
    assert.deepEqual(ambiguous.calls, []);
    assert.deepEqual(
      (await codesFor({ asset: { version: "2.0" }, images: [{ bufferView: 4 }] })).codes,
      [CODES.DANGLING_BUFFER_VIEW],
    );
    assert.deepEqual((await codesFor({ asset: { version: "2.0" }, images: [{}] })).codes, [CODES.INCOMPLETE_IMAGE]);
    assert.deepEqual(
      (await codesFor({ asset: { version: "2.0" }, bufferViews: [{}], images: [{ bufferView: 0 }] })).codes,
      [CODES.MISSING_MIME_TYPE],
    );
    assert.equal((await codesFor([])).codes[0], CODES.NOT_GLTF);
    assert.equal((await codesFor({ asset: { version: "1.0" } })).codes[0], CODES.UNSUPPORTED_VERSION);
    assert.equal((await codesFor({ asset: { version: "2.0" }, buffers: {} })).codes[0], CODES.INVALID_STRUCTURE);
    const badLength = await codesFor({
      asset: { version: "2.0" },
      buffers: [{ byteLength: 0, uri: "data:application/octet-stream;base64,AQID" }],
    });
    assert.deepEqual(badLength.codes, [CODES.INVALID_BYTE_LENGTH]);
    const mismatch = await codesFor({
      asset: { version: "2.0" },
      buffers: [{ byteLength: 9, uri: "data:application/octet-stream;base64,AQID" }],
    });
    assert.deepEqual(mismatch.codes, [CODES.BYTE_LENGTH_MISMATCH]);
    const throwing = createMapProbe({});
    const receipt = await inspectGltfPackage(
      gltfBytes({ asset: { version: "2.0" }, buffers: [{ byteLength: 1, uri: "a.bin" }] }),
      {
        reader: "provided-bytes",
        symlinkCheck: "unavailable",
        async readContained() {
          throw new Error("disk on fire");
        },
      },
      { name: "model.gltf" },
    );
    assert.equal(receipt.failures[0].code, CODES.READ_ERROR);
    assert.equal(throwing.reader, "provided-bytes");
    const tooBig = await inspectGltfPackage(utf8Bytes("12345"), createMapProbe({}), {
      maxFileBytes: 4,
      name: "model.gltf",
    });
    assert.equal(tooBig.failures[0].code, CODES.GLTF_TOO_LARGE);
    assert.equal("sha256" in tooBig.asset, false);
    const big = utf8Bytes("x".repeat(300));
    const limited = await inspectGltfPackage(
      gltfBytes({ asset: { version: "2.0" }, images: [{ uri: "big.bin" }] }),
      createMapProbe({ "big.bin": big }),
      { maxFileBytes: 200, name: "model.gltf" },
    );
    assert.equal(limited.failures[0].code, CODES.RESOURCE_TOO_LARGE);
    assert.equal(limited.resources[0].actualBytes, 300);
  });

  it("matches the byte-map result on real fixture files", async () => {
    for (const item of syntheticCases()) {
      const dir = path.join(casesDir, item.id);
      const nodeReceipt = await inspectGltfFile(path.join(dir, "model.gltf"));
      const mapReceipt = await inspectGltfPackage(item.files["model.gltf"], createMapProbe(item.files), {
        name: "model.gltf",
      });
      assert.equal(nodeReceipt.status, mapReceipt.status, item.id);
      assert.deepEqual(nodeReceipt.failures, mapReceipt.failures, item.id);
      assert.deepEqual(nodeReceipt.resources, mapReceipt.resources, item.id);
      assert.deepEqual(
        nodeReceipt.files.map(({ symlink, ...file }) => file),
        mapReceipt.files.map(({ symlink, ...file }) => file),
        item.id,
      );
      assert.equal(nodeReceipt.limits.symlinkCheck, "realpath-containment");
      assert.equal(nodeReceipt.limits.reader, "node-filesystem");
      assert.equal(nodeReceipt.asset.sha256, mapReceipt.asset.sha256);
      const dumped = stableStringify(nodeReceipt);
      assert.equal(dumped.includes(dir), false, item.id);
    }
  });

  it("allows an in-package symlink and rejects realpath escapes without hashing the secret", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "gltf-symlink-"));
    try {
      const { dir, secret } = await writeSymlinkCase(tmp);
      const secretSha = await sha256Hex(secret);
      const receipt = await inspectGltfFile(path.join(dir, "model.gltf"));
      assert.equal(receipt.status, "fail");
      assert.equal(receipt.resources[0].ok, true);
      assert.equal(receipt.resources[0].symlink, true);
      assert.equal(receipt.resources[0].sha256, await sha256Hex(utf8Bytes("INSIDE")));
      assert.deepEqual(
        receipt.failures.map((failure) => failure.code),
        [CODES.SYMLINK_ESCAPE, CODES.SYMLINK_ESCAPE],
      );
      const dumped = stableStringify(receipt);
      assert.equal(dumped.includes("OUTSIDE-SECRET-DO-NOT-READ"), false);
      assert.equal(dumped.includes(secretSha), false);
      assert.equal(dumped.includes(dir), false);
      const probe = createNodeProbe(dir);
      const direct = await probe.readContained("../outside/secret.bin");
      assert.notEqual(direct.status, "ok");
      assert.equal(direct.bytes, undefined);
      const inside = await probe.readContained("inside-link.bin");
      assert.equal(inside.status, "ok");
      assert.equal(inside.symlink, true);
      assert.equal(new TextDecoder().decode(inside.bytes), "INSIDE");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reports non-files and non-directories from the node probe", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "gltf-kind-"));
    try {
      await mkdir(path.join(tmp, "textures"));
      await writeFile(path.join(tmp, "file.bin"), utf8Bytes("FILE"));
      await writeFile(
        path.join(tmp, "model.gltf"),
        JSON.stringify({
          asset: { version: "2.0" },
          buffers: [
            { byteLength: 1, uri: "textures" },
            { byteLength: 1, uri: "file.bin/child.bin" },
          ],
        }),
      );
      const receipt = await inspectGltfFile(path.join(tmp, "model.gltf"));
      assert.deepEqual(
        receipt.failures.map((failure) => failure.code),
        [CODES.NOT_A_DIRECTORY, CODES.NOT_A_FILE],
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not import network stacks", async () => {
    const banned = ["node:http", "node:https", "node:net", "node:tls", "gltf-validator", "undici", "XMLHttpRequest"];
    const pure = new Set([
      "browser.mjs",
      "classify-uri.mjs",
      "codes.mjs",
      "data-uri.mjs",
      "hash.mjs",
      "inspect.mjs",
      "stable-json.mjs",
      "synthetics.mjs",
    ]);
    for (const name of await readdir(path.join(root, "src"))) {
      const text = await readFile(path.join(root, "src", name), "utf8");
      for (const token of banned) assert.equal(text.includes(token), false, name + " contains " + token);
      assert.equal(/\bfetch\s*\(/.test(text), false, name + " calls fetch");
      if (pure.has(name)) assert.equal(text.includes("node:fs"), false, name);
    }
  });

  it("runs the CLI check and verify commands", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "gltf-cli-"));
    try {
      const item = syntheticCases().find((entry) => entry.id === "valid");
      const pkg = path.join(tmp, "valid");
      for (const [rel, bytes] of Object.entries(item.files)) {
        const dest = path.join(pkg, ...rel.split("/"));
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, bytes);
      }
      const receiptPath = path.join(tmp, "out", "valid.receipt.json");
      await mkdir(path.dirname(receiptPath));
      const check = spawnSync(
        process.execPath,
        [cli, "check", path.join(pkg, "model.gltf"), "--receipt", receiptPath],
        { encoding: "utf8" },
      );
      assert.equal(check.status, 0, check.stderr);
      assert.equal(check.stderr, "");
      const line = JSON.parse(check.stdout);
      assert.equal(line.tool, "gltf-package-resource-receipt");
      assert.equal(line.status, "pass");
      assert.equal(line.symlinkCheck, "realpath-containment");
      assert.equal(line.action, "written and read back");
      const saved = await readFile(receiptPath);
      const verify = spawnSync(
        process.execPath,
        [cli, "verify", path.join(pkg, "model.gltf"), "--receipt", receiptPath],
        { encoding: "utf8" },
      );
      assert.equal(verify.status, 0, verify.stderr);
      assert.equal(JSON.parse(verify.stdout).action, "matched fresh inspection");

      const again = spawnSync(
        process.execPath,
        [cli, "check", path.join(pkg, "model.gltf"), "--receipt", receiptPath],
        { encoding: "utf8" },
      );
      assert.equal(again.status, 2);
      assert.match(again.stderr, /already exists/);
      assert.deepEqual(await readFile(receiptPath), saved);

      await writeFile(path.join(pkg, "buffers", "geometry.bin"), utf8Bytes("CHANGEDDATA!"));
      const mismatch = spawnSync(
        process.execPath,
        [cli, "verify", path.join(pkg, "model.gltf"), "--receipt", receiptPath],
        { encoding: "utf8" },
      );
      assert.equal(mismatch.status, 2);
      assert.match(mismatch.stderr, /mismatch/i);

      const missingReceipt = path.join(tmp, "out", "missing.receipt.json");
      const missing = spawnSync(
        process.execPath,
        [cli, "check", path.join(casesDir, "missing", "model.gltf"), "--receipt", missingReceipt],
        { encoding: "utf8" },
      );
      assert.equal(missing.status, 1, missing.stderr);
      assert.equal(JSON.parse(missing.stdout).failures.includes(CODES.MISSING_RESOURCE), true);

      const badReceipt = path.join(tmp, "out", "bad.receipt.json");
      const bad = spawnSync(
        process.execPath,
        [cli, "check", path.join(casesDir, "invalid-json", "model.gltf"), "--receipt", badReceipt],
        { encoding: "utf8" },
      );
      assert.equal(bad.status, 1, bad.stderr);
      assert.equal(JSON.parse(bad.stdout).failures[0], CODES.INVALID_JSON);

      const glb = spawnSync(process.execPath, [cli, "check", path.join(tmp, "asset.glb"), "--receipt", path.join(tmp, "glb.json")], {
        encoding: "utf8",
      });
      assert.equal(glb.status, 2);
      assert.match(glb.stderr, /GLB/);
      assert.equal(existsSync(path.join(tmp, "glb.json")), false);

      const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
      assert.equal(help.status, 0);
      assert.match(help.stdout, /FILE\.gltf/);

      const blocked = path.join(tmp, "blocked.json");
      await mkdir(blocked);
      const blockedRun = spawnSync(
        process.execPath,
        [cli, "check", path.join(pkg, "model.gltf"), "--receipt", blocked],
        { encoding: "utf8" },
      );
      assert.equal(blockedRun.status, 2);

      const orphan = spawnSync(
        process.execPath,
        [cli, "check", path.join(pkg, "model.gltf"), "--receipt", path.join(tmp, "missing-dir", "a.json")],
        { encoding: "utf8" },
      );
      assert.equal(orphan.status, 2);

      const published = await publishPackageReceipt(path.join(casesDir, "percent", "model.gltf"), path.join(tmp, "percent.receipt.json"));
      assert.equal(published.status, "pass");
      const verified = await verifyPackageReceipt(path.join(casesDir, "percent", "model.gltf"), path.join(tmp, "percent.receipt.json"));
      assert.equal(stableStringify(published), stableStringify(verified));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not treat inherited constructor or __proto__ as present files", async () => {
    const absent = {};
    assert.equal(typeof absent.constructor, "function");
    assert.equal(typeof absent.__proto__, "object");
    const probe = createMapProbe(absent, { sizes: {} });
    assert.equal((await probe.readContained("constructor")).status, "missing");
    assert.equal((await probe.readContained("__proto__")).status, "missing");
    assert.equal((await probe.readContained("toString")).status, "missing");
    const inherited = Object.create({ "evil.bin": utf8Bytes("nope") });
    assert.equal((await createMapProbe(inherited).readContained("evil.bin")).status, "missing");
    const sizes = Object.create(null);
    sizes.__proto__ = 40;
    const sized = await createMapProbe(Object.create(null), { sizes }).readContained("__proto__");
    assert.equal(sized.status, "too-large");
    assert.equal(sized.size, 40);

    const files = {};
    Object.defineProperty(files, "constructor", {
      configurable: true,
      enumerable: true,
      value: utf8Bytes("CTOR"),
    });
    Object.defineProperty(files, "__proto__", {
      configurable: true,
      enumerable: true,
      value: utf8Bytes("PROT"),
    });
    files["model.gltf"] = gltfBytes({
      asset: { version: "2.0" },
      buffers: [
        { byteLength: 4, uri: "constructor" },
        { byteLength: 4, uri: "__proto__" },
      ],
    });
    const { calls, receipt } = await inspectFiles(files);
    assert.equal(receipt.status, "pass");
    assert.deepEqual(calls, ["constructor", "__proto__"]);
    assert.equal(receipt.resources.every((row) => row.ok), true);
    const missing = await inspectFiles({
      "model.gltf": gltfBytes({
        asset: { version: "2.0" },
        buffers: [
          { byteLength: 1, uri: "constructor" },
          { byteLength: 1, uri: "__proto__" },
        ],
      }),
    });
    assert.deepEqual(
      missing.receipt.failures.map((failure) => failure.code),
      [CODES.MISSING_RESOURCE, CODES.MISSING_RESOURCE],
    );
  });

  it("preserves an own __proto__ key in stable JSON", () => {
    const value = JSON.parse('{"z":1,"__proto__":{"admin":true},"a":2}');
    assert.equal(Object.hasOwn(value, "__proto__"), true);
    const text = stableStringify(value);
    const parsed = JSON.parse(text);
    assert.equal(Object.hasOwn(parsed, "__proto__"), true);
    assert.equal(parsed["__proto__"].admin, true);
    assert.equal(parsed.a, 2);
    assert.equal(parsed.z, 1);
    assert.equal(text, stableStringify(parsed));
    assert.equal(text.indexOf("__proto__") < text.indexOf('"a"'), true);
    assert.equal(Object.getPrototypeOf(JSON.parse(text)), Object.prototype);
  });

  it("fails an image bufferView that is null, invalid, or backed by a buffer that did not pass", async () => {
    async function codesFor(json, files = {}) {
      const { receipt } = await inspectFiles({ ...files, "model.gltf": gltfBytes(json) });
      return receipt;
    }
    const dataBuffer = { byteLength: 4, uri: "data:application/octet-stream;base64,AQIDBA==" };
    const nil = await codesFor({
      asset: { version: "2.0" },
      buffers: [dataBuffer],
      bufferViews: [null],
      images: [{ bufferView: 0, mimeType: "image/png" }],
    });
    assert.equal(nil.status, "fail");
    assert.equal(nil.resources[0].ok, true);
    assert.equal(nil.resources[1].ok, false);
    assert.equal(nil.resources[1].code, CODES.INVALID_BUFFER_VIEW);
    const badObject = await codesFor({
      asset: { version: "2.0" },
      buffers: [dataBuffer],
      bufferViews: [[]],
      images: [{ bufferView: 0, mimeType: "image/png" }],
    });
    assert.equal(badObject.resources[1].code, CODES.INVALID_BUFFER_VIEW);
    const badIndex = await codesFor({
      asset: { version: "2.0" },
      buffers: [dataBuffer],
      bufferViews: [{ buffer: 4, byteOffset: 0, byteLength: 1 }],
      images: [{ bufferView: 0, mimeType: "image/png" }],
    });
    assert.equal(badIndex.resources[1].code, CODES.INVALID_BUFFER_VIEW);
    const range = await codesFor({
      asset: { version: "2.0" },
      buffers: [dataBuffer],
      bufferViews: [{ buffer: 0, byteOffset: 2, byteLength: 3 }],
      images: [{ bufferView: 0, mimeType: "image/png" }],
    });
    assert.equal(range.resources[1].code, CODES.INVALID_BUFFER_VIEW);
    assert.equal(range.resources[1].ok, false);
    const missing = await codesFor({
      asset: { version: "2.0" },
      buffers: [{ byteLength: 4, uri: "missing.bin" }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }],
      images: [{ bufferView: 0, mimeType: "image/png" }],
    });
    assert.deepEqual(
      missing.failures.map((failure) => failure.code),
      [CODES.MISSING_RESOURCE, CODES.REFERENCED_BUFFER_FAILED],
    );
    assert.equal(missing.resources[1].ok, false);
    const mismatch = await codesFor(
      {
        asset: { version: "2.0" },
        buffers: [{ byteLength: 4, uri: "mesh.bin" }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }],
        images: [{ bufferView: 0, mimeType: "image/png" }],
      },
      { "mesh.bin": utf8Bytes("MESHMESH") },
    );
    assert.equal(mismatch.resources[0].code, CODES.BYTE_LENGTH_MISMATCH);
    assert.equal(mismatch.resources[1].code, CODES.REFERENCED_BUFFER_FAILED);
    const sound = await codesFor({
      asset: { version: "2.0" },
      buffers: [dataBuffer],
      bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 2 }],
      images: [{ bufferView: 0, mimeType: "image/png" }],
    });
    assert.equal(sound.status, "pass");
    assert.equal(sound.resources[1].ok, true);
  });

  it("rejects extra base64 padding and accepts a raw percent byte", () => {
    assert.throws(() => decodeBase64("AAAA====="));
    assert.throws(() => decodeBase64("AAAA===="));
    assert.throws(() => decodeBase64("A==="));
    assert.throws(() => decodeBase64("AQI"));
    assert.deepEqual([...decodeBase64("AQID")], [1, 2, 3]);
    assert.deepEqual([...decodeBase64("AA==")], [0]);
    assert.equal(classifyUri("data:application/octet-stream;base64,AAAA=====").code, CODES.BAD_DATA_URI);
    const raw = classifyUri("data:application/octet-stream,a%FFb");
    assert.equal(raw.disposition, "data-uri");
    assert.deepEqual([...raw.bytes], [0x61, 0xff, 0x62]);
    const text = classifyUri("data:text/plain,hello%20world");
    assert.equal(new TextDecoder().decode(text.bytes), "hello world");
  });

  it("hashes each unique referenced file once and bounds the receipt", async () => {
    const item = syntheticCases().find((entry) => entry.id === "duplicate");
    const subtle = globalThis.crypto.subtle;
    const original = subtle.digest.bind(subtle);
    let digests = 0;
    subtle.digest = async (algorithm, data) => {
      digests += 1;
      return original(algorithm, data);
    };
    try {
      const { calls, receipt } = await inspectFiles(item.files);
      assert.equal(receipt.status, "pass");
      assert.deepEqual(calls, ["shared.bin"]);
      assert.equal(digests, 2);
      assert.equal(receipt.files[0].references.length, 3);
      assert.equal("bytes" in receipt.files[0], true);
      assert.equal(receipt.files[0].bytes, item.files["shared.bin"].byteLength);
    } finally {
      subtle.digest = original;
    }

    let reads = 0;
    const blocked = await inspectGltfPackage(
      gltfBytes({
        asset: { version: "2.0" },
        buffers: [
          { byteLength: 1, uri: "a.bin" },
          { byteLength: 1, uri: "b.bin" },
          { byteLength: 1, uri: "c.bin" },
        ],
      }),
      {
        async readContained() {
          reads += 1;
          return { status: "missing" };
        },
      },
      { maxResources: 2, name: "model.gltf" },
    );
    assert.equal(reads, 0);
    assert.equal(blocked.failures[0].code, CODES.TOO_MANY_RESOURCES);
    assert.equal(blocked.resources.length, 0);
    assert.equal(blocked.limits.maxResources, 2);

    const heavy = await inspectGltfPackage(
      gltfBytes({
        asset: { version: "2.0" },
        images: [{ uri: "a.bin" }, { uri: "b.bin" }],
      }),
      createMapProbe({}),
      { maxReceiptBytes: 500, name: "model.gltf" },
    );
    assert.equal(heavy.failures.length, 1);
    assert.equal(heavy.failures[0].code, CODES.RECEIPT_TOO_LARGE);
    assert.equal(heavy.resources.length, 0);
    assert.equal(heavy.limits.maxReceiptBytes, 500);

    const normal = await inspectGltfPackage(
      gltfBytes({ asset: { version: "2.0" } }),
      createMapProbe({}),
      { name: "model.gltf" },
    );
    assert.equal(normal.limits.maxResources, MAX_RESOURCES);
    assert.equal(normal.limits.maxReceiptBytes, MAX_RECEIPT_BYTES);
    assert.equal(normal.limits.maxFileBytes, 32 * 1024 * 1024);
  });

  it("rejects a FIFO or oversized receipt before reading it", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "gltf-receipt-io-"));
    try {
      const gltf = path.join(casesDir, "valid", "model.gltf");
      const fifo = path.join(tmp, "receipt.fifo");
      const made = spawnSync("mkfifo", [fifo]);
      assert.equal(made.status, 0, made.stderr);
      const started = Date.now();
      await assert.rejects(verifyPackageReceipt(gltf, fifo), /not a regular file/);
      assert.ok(Date.now() - started < 2000);
      const big = path.join(tmp, "big.receipt.json");
      await writeFile(big, "{}\n");
      await truncate(big, MAX_RECEIPT_BYTES + 1);
      const sized = Date.now();
      await assert.rejects(verifyPackageReceipt(gltf, big), /exceeds size limit/);
      assert.ok(Date.now() - sized < 2000);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not distinguish hard links from regular files", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "gltf-hardlink-"));
    try {
      const body = utf8Bytes("HARDLINKDATA");
      await writeFile(path.join(tmp, "a.bin"), body);
      await link(path.join(tmp, "a.bin"), path.join(tmp, "b.bin"));
      await writeFile(
        path.join(tmp, "model.gltf"),
        JSON.stringify({
          asset: { version: "2.0" },
          buffers: [
            { byteLength: body.byteLength, uri: "a.bin" },
            { byteLength: body.byteLength, uri: "b.bin" },
          ],
        }),
      );
      const receipt = await inspectGltfFile(path.join(tmp, "model.gltf"));
      assert.equal(receipt.status, "pass");
      assert.equal(receipt.files.length, 2);
      assert.equal(receipt.files[0].sha256, receipt.files[1].sha256);
      assert.equal(Object.hasOwn(receipt.files[0], "hardlink"), false);
      assert.equal(JSON.stringify(receipt).includes("nlink"), false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("decodes a large data URI by UTF-8 bytes and rejects code-unit-sized overflow", async () => {
    const encoder = new TextEncoder();
    const head = "café😀";
    const headBytes = encoder.encode(head);
    const count = 256 * 1024;
    const expected = new Uint8Array(headBytes.length + 1 + count);
    expected.set(headBytes, 0);
    expected[headBytes.length] = 0xff;
    const hex = new Array(256);
    for (let i = 0; i < 256; i++) hex[i] = "%" + i.toString(16).padStart(2, "0").toUpperCase();
    const chunks = new Array(count);
    for (let i = 0; i < count; i++) {
      const byte = i & 0xff;
      expected[headBytes.length + 1 + i] = byte;
      chunks[i] = hex[byte];
    }
    const uri = "data:application/octet-stream," + head + "%FF" + chunks.join("");
    assert.ok(uri.length > expected.byteLength);
    const receipt = await inspectGltfPackage(
      gltfBytes({
        asset: { version: "2.0" },
        buffers: [{ byteLength: expected.byteLength, uri }],
      }),
      createMapProbe({}),
      { name: "model.gltf" },
    );
    assert.equal(receipt.status, "pass");
    assert.equal(receipt.resources[0].actualBytes, expected.byteLength);
    assert.equal(receipt.resources[0].sha256, await sha256Hex(expected));
    assert.equal(receipt.failures.length, 0);

    const wide = "\u0800".repeat(2000);
    assert.equal(wide.length, 2000);
    assert.equal(utf8ByteLength(wide), 6000);
    assert.deepEqual([...encoder.encode(wide).slice(0, 3)], [0xe0, 0xa0, 0x80]);
    const over = classifyUri("data:application/octet-stream," + wide, 5000);
    assert.equal(over.tooLarge, true);
    assert.equal(over.code, CODES.RESOURCE_TOO_LARGE);
    assert.equal(over.actualBytes, 6000);
    assert.equal(over.bytes, undefined);
    assert.equal(over.disposition, "data-uri");
    const under = classifyUri("data:application/octet-stream," + "\u0800".repeat(1000), 3000);
    assert.equal(under.disposition, "data-uri");
    assert.equal(under.bytes.byteLength, 3000);
    assert.equal(under.tooLarge, undefined);

    const lone = String.fromCharCode(0xd800);
    const emoji = "😀";
    const mixed = classifyUri("data:application/octet-stream," + emoji + lone + "%ff");
    assert.deepEqual([...mixed.bytes], [...encoder.encode(emoji + lone), 0xff]);
    assert.equal(utf8ByteLength(emoji + lone), encoder.encode(emoji + lone).byteLength);
    assert.notEqual((emoji + lone).length, encoder.encode(emoji + lone).byteLength);
  });
});

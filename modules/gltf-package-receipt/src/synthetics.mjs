// @ts-nocheck
import { decodeBase64 } from "./data-uri.mjs";
import { utf8Bytes } from "./hash.mjs";

/** 1×1 PNG. External file bytes and a data URI can share this payload. */
export const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const pngBytes = decodeBase64(PNG_BASE64);

function gltf(value) {
  return utf8Bytes(JSON.stringify(value));
}

function base(extra) {
  return {
    asset: { generator: "synthetic-package-receipt", version: "2.0" },
    ...extra,
  };
}

/**
 * In-memory packages. They do not touch the network or the disk.
 * Symlink cases are intentionally absent: a byte map cannot represent links.
 */
export function syntheticCases() {
  const geometry = utf8Bytes("GEOMETRYDATA");
  const present = utf8Bytes("OKAY");
  const mesh = utf8Bytes("MESHMESH");
  const shared = utf8Bytes("SAME");
  return [
    {
      id: "valid",
      title: "Valid multi-file package",
      detail:
        "External buffer, external PNG, a base64 data URI, and an image that lives in a bufferView rather than its own file.",
      files: {
        "model.gltf": gltf(
          base({
            buffers: [
              { byteLength: geometry.byteLength, uri: "buffers/geometry.bin" },
              {
                byteLength: 3,
                uri: "data:application/octet-stream;base64,AQID",
              },
            ],
            bufferViews: [{ buffer: 0, byteLength: geometry.byteLength, byteOffset: 0, target: 34962 }],
            images: [
              { uri: "textures/albedo.png" },
              { bufferView: 0, mimeType: "image/png" },
              { uri: "data:image/png;base64," + PNG_BASE64 },
            ],
          }),
        ),
        "buffers/geometry.bin": geometry,
        "textures/albedo.png": pngBytes,
      },
    },
    {
      id: "missing",
      title: "Missing file",
      detail: "One buffer is on disk. Two image URIs are not. Nothing is downloaded to fill the gap.",
      files: {
        "model.gltf": gltf(
          base({
            buffers: [{ byteLength: present.byteLength, uri: "present.bin" }],
            images: [{ uri: "textures/missing.png" }, { uri: "also-missing.png" }],
          }),
        ),
        "present.bin": present,
      },
    },
    {
      id: "percent",
      title: "Percent-encoded names",
      detail:
        "Decoded once, after the path is split. A space, a non-ASCII name, and a literal hash are files, not fragments.",
      files: {
        "model.gltf": gltf(
          base({
            buffers: [
              { byteLength: 4, uri: "tex%20ture.bin" },
              { byteLength: 4, uri: "caf%C3%A9.bin" },
            ],
            images: [{ uri: "hash%23name.png" }],
          }),
        ),
        "tex ture.bin": utf8Bytes("TEX "),
        "café.bin": utf8Bytes("CAFE"),
        "hash#name.png": utf8Bytes("HASH"),
      },
    },
    {
      id: "escape",
      title: "Path escape",
      detail:
        "../ , encoded dot-dot segments, and a %2F that would become a slash are rejected before any read.",
      files: {
        "model.gltf": gltf(
          base({
            buffers: [
              { byteLength: 4, uri: "kept.bin" },
              { byteLength: 4, uri: "../secret.bin" },
              { byteLength: 4, uri: "ok/%2e%2e/%2e%2e/secret.bin" },
              { byteLength: 4, uri: "%2e%2e%2fsecret.bin" },
              { byteLength: 4, uri: "subdir/../../secret.bin" },
            ],
          }),
        ),
        "kept.bin": utf8Bytes("KEEP"),
      },
    },
    {
      id: "remote",
      title: "External URL",
      detail: "http, https, protocol-relative, file, and absolute paths are recorded and not requested.",
      files: {
        "model.gltf": gltf(
          base({
            buffers: [
              { byteLength: 4, uri: "https://example.com/mesh.bin" },
              { byteLength: 4, uri: "http://example.com/mesh.bin" },
              { byteLength: 4, uri: "//cdn.example/mesh.bin" },
              { byteLength: 4, uri: "file:///tmp/mesh.bin" },
              { byteLength: 4, uri: "/tmp/mesh.bin" },
              { byteLength: 4, uri: "C:/Windows/mesh.bin" },
            ],
          }),
        ),
      },
    },
    {
      id: "duplicate",
      title: "Duplicate resources",
      detail: "One file is referenced by a buffer and by two images. It is hashed once and is not a failure.",
      files: {
        "model.gltf": gltf(
          base({
            buffers: [{ byteLength: shared.byteLength, uri: "shared.bin" }],
            images: [{ uri: "shared.bin" }, { uri: "shared.bin" }],
          }),
        ),
        "shared.bin": shared,
      },
    },
    {
      id: "invalid-json",
      title: "Invalid JSON",
      detail: "The .gltf bytes are not a JSON document.",
      files: {
        "model.gltf": utf8Bytes('{"asset":'),
      },
    },
    {
      id: "bytelength",
      title: "byteLength mismatch",
      detail: "mesh.bin is 8 bytes on disk and declared as 4. The actual SHA-256 is still recorded.",
      files: {
        "model.gltf": gltf(
          base({
            buffers: [
              { byteLength: 4, uri: "mesh.bin" },
              { byteLength: 4, uri: "ok.bin" },
            ],
          }),
        ),
        "mesh.bin": mesh,
        "ok.bin": utf8Bytes("OKOK"),
      },
    },
  ];
}

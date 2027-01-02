// @ts-nocheck
import { MAX_FILE_BYTES } from "./codes.mjs";

/**
 * Strict base64. The length must be a multiple of 4, including padding.
 * Zero, one, or two trailing "=" characters are the only legal padding.
 * Extra padding such as "AAAA=====" is rejected. Missing padding is rejected.
 */
export function decodeBase64(input) {
  if (typeof input !== "string" || input.length % 4 !== 0) throw new Error("base64");
  if (input.length === 0) return new Uint8Array();
  if (/[^A-Za-z0-9+/=]/.test(input)) throw new Error("base64");
  const pad = input.endsWith("==") ? 2 : input.endsWith("=") ? 1 : 0;
  const body = input.slice(0, input.length - pad);
  if (body.length === 0 || body.includes("=")) throw new Error("base64");
  const bin = atob(input);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
  return out;
}

function hexNibble(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function writeUtf8(out, offset, codePoint) {
  if (codePoint <= 0x7f) {
    if (out) out[offset] = codePoint;
    return 1;
  }
  if (codePoint <= 0x7ff) {
    if (out) {
      out[offset] = 0xc0 | (codePoint >> 6);
      out[offset + 1] = 0x80 | (codePoint & 0x3f);
    }
    return 2;
  }
  if (codePoint <= 0xffff) {
    if (out) {
      out[offset] = 0xe0 | (codePoint >> 12);
      out[offset + 1] = 0x80 | ((codePoint >> 6) & 0x3f);
      out[offset + 2] = 0x80 | (codePoint & 0x3f);
    }
    return 3;
  }
  if (out) {
    out[offset] = 0xf0 | (codePoint >> 18);
    out[offset + 1] = 0x80 | ((codePoint >> 12) & 0x3f);
    out[offset + 2] = 0x80 | ((codePoint >> 6) & 0x3f);
    out[offset + 3] = 0x80 | (codePoint & 0x3f);
  }
  return 4;
}

/**
 * Percent-decode to raw bytes. "%FF" is byte 255.
 * Literal characters are UTF-8, the same bytes TextEncoder would emit.
 * One exact buffer is allocated only when the decoded byte length is within maxBytes.
 */
function decodePercentBytes(payload, maxBytes) {
  function consume(out) {
    let size = 0;
    for (let i = 0; i < payload.length; i++) {
      const code = payload.charCodeAt(i);
      if (code === 0x25) {
        const hi = hexNibble(payload.charCodeAt(i + 1));
        const lo = hexNibble(payload.charCodeAt(i + 2));
        if (hi < 0 || lo < 0) throw new Error("percent");
        if (out) out[size] = (hi << 4) | lo;
        size += 1;
        i += 2;
        continue;
      }
      let point = code;
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = payload.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          point = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
        } else point = 0xfffd;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        point = 0xfffd;
      }
      size += writeUtf8(out, size, point);
    }
    return size;
  }
  const size = consume(null);
  if (size > maxBytes) return { tooLarge: true, size };
  const bytes = new Uint8Array(size);
  consume(bytes);
  return { tooLarge: false, bytes, size };
}

/**
 * Decode a glTF data URI without any network. Returns {ok:false, message} or
 * {ok:true, bytes, mediaType}. A payload whose decoded bytes exceed maxBytes
 * returns {ok:false, tooLarge:true, size} and does not keep those bytes.
 */
export function decodeDataUri(uri, maxBytes = MAX_FILE_BYTES) {
  const scheme = /^data:/i.exec(uri);
  if (!scheme) return { ok: false, message: "not a data URI" };
  const rest = uri.slice(scheme[0].length);
  const comma = rest.indexOf(",");
  if (comma < 0) return { ok: false, message: "data URI is missing a comma" };
  const meta = rest.slice(0, comma);
  const payload = rest.slice(comma + 1);
  if (/\s/.test(meta) || /\s/.test(payload)) {
    return { ok: false, message: "data URI contains whitespace" };
  }
  const parts = meta.length ? meta.split(";") : [];
  const type = parts.length ? parts[0] : "";
  const params = parts.slice(1);
  if (type !== "" && !/^[\w.+-]+\/[\w.+-]+$/.test(type)) {
    return { ok: false, message: "data URI media type is invalid" };
  }
  const mediaType = (type || "text/plain").toLowerCase();
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_FILE_BYTES;
  const base64 = params.some((part) => part.toLowerCase() === "base64");
  try {
    if (base64) {
      const bytes = decodeBase64(payload);
      if (bytes.byteLength > limit) return { ok: false, tooLarge: true, size: bytes.byteLength, mediaType };
      return { ok: true, bytes, mediaType };
    }
    const decoded = decodePercentBytes(payload, limit);
    if (decoded.tooLarge) return { ok: false, tooLarge: true, size: decoded.size, mediaType };
    return { ok: true, bytes: decoded.bytes, mediaType };
  } catch {
    return {
      ok: false,
      message: base64
        ? "data URI base64 payload is invalid"
        : "data URI payload percent-encoding is invalid",
    };
  }
}
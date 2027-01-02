// @ts-nocheck
/** SHA-256 hex of a byte view. Copies first so a Node Buffer pool slice cannot leak neighbor bytes. */
export async function sha256Hex(bytes) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) hex += view[i].toString(16).padStart(2, "0");
  return hex;
}

export function utf8Bytes(text) {
  return new TextEncoder().encode(text);
}

/** UTF-8 byte length. Matches TextEncoder, including U+FFFD for a lone surrogate. Not string.length. */
export function utf8ByteLength(text) {
  let size = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) size += 1;
    else if (code <= 0x7ff) size += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size += 4;
        i += 1;
      } else size += 3;
    } else size += 3;
  }
  return size;
}

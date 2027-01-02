// @ts-nocheck
import { CODES } from "./codes.mjs";
import { decodeDataUri } from "./data-uri.mjs";

const REMOTE_SCHEMES = new Set(["http", "https", "ws", "wss"]);
const MAX_PATH_URI = 4096;

function rejected(code, message) {
  return { disposition: "rejected", code, message };
}

function shown(uri) {
  return uri.length > 160 ? uri.slice(0, 160) + "…" : uri;
}

/**
 * Classify one buffer.uri or image.uri.
 * Path segments are split on raw "/" before percent-decoding, so "%2f" is a
 * literal slash inside a name and cannot add a directory. "." and contained
 * ".." are normalized. A ".." that would leave the package is PATH_ESCAPE.
 * Nothing is fetched.
 */
export function classifyUri(uri, maxBytes) {
  if (typeof uri !== "string") {
    return rejected(CODES.INVALID_URI, "URI is not a string");
  }
  if (uri.length === 0) return rejected(CODES.EMPTY_URI, "URI is empty");
  if (/^data:/i.test(uri)) {
    const decoded = decodeDataUri(uri, maxBytes);
    if (!decoded.ok) {
      if (decoded.tooLarge) {
        return {
          actualBytes: decoded.size,
          code: CODES.RESOURCE_TOO_LARGE,
          disposition: "data-uri",
          mediaType: decoded.mediaType,
          tooLarge: true,
        };
      }
      return rejected(CODES.BAD_DATA_URI, decoded.message + ": " + shown(uri));
    }
    return {
      disposition: "data-uri",
      bytes: decoded.bytes,
      mediaType: decoded.mediaType,
    };
  }
  if (uri.length > MAX_PATH_URI) {
    return rejected(CODES.UNSAFE_URI, "URI is too long to be a package-relative path");
  }
  if (/[\u0000-\u001F\u007F]/.test(uri) || /[\\]/.test(uri) || /\s/.test(uri)) {
    return rejected(
      CODES.UNSAFE_URI,
      "URI contains a control character, backslash, or whitespace: " + shown(uri),
    );
  }
  if (uri.includes("?") || uri.includes("#")) {
    return rejected(
      CODES.UNSAFE_URI,
      "URI query or fragment is not a local package file: " + shown(uri),
    );
  }
  if (uri.startsWith("//")) {
    return rejected(CODES.REMOTE_URL, "Protocol-relative URL was not requested: " + shown(uri));
  }
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(uri);
  if (scheme) {
    const name = scheme[1];
    if (REMOTE_SCHEMES.has(name.toLowerCase())) {
      return rejected(CODES.REMOTE_URL, "Remote URL was not requested: " + shown(uri));
    }
    if (name.length === 1) {
      return rejected(CODES.ABSOLUTE_PATH, "Drive-letter path was not read: " + shown(uri));
    }
    return rejected(CODES.ABSOLUTE_URL, "Absolute URI was not read: " + shown(uri));
  }
  if (uri.startsWith("/")) {
    return rejected(CODES.ABSOLUTE_PATH, "Absolute path was not read: " + shown(uri));
  }

  const stack = [];
  for (const raw of uri.split("/")) {
    let segment;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return rejected(CODES.BAD_PERCENT_ENCODING, "URI percent-encoding is invalid: " + shown(uri));
    }
    if (segment.length === 0) {
      return rejected(CODES.UNSAFE_URI, "URI has an empty path segment: " + shown(uri));
    }
    if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) {
      return rejected(
        CODES.UNSAFE_URI,
        "Percent-decoded segment contains a separator and was not used as one: " + shown(uri),
      );
    }
    if (segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) {
        return rejected(CODES.PATH_ESCAPE, "URI escapes the package directory: " + shown(uri));
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  if (stack.length === 0) {
    return rejected(CODES.UNSAFE_URI, "URI does not name a file inside the package: " + shown(uri));
  }
  return { disposition: "external-file", relativePath: stack.join("/") };
}

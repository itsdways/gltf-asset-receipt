// @ts-nocheck
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { MAX_FILE_BYTES } from "./codes.mjs";

function contained(rootReal, candidate) {
  const rel = path.relative(rootReal, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function ioMessage(error) {
  const code = error && error.code;
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (code === "ELOOP") return "symlink cycle";
  return "read failed";
}

async function resolveLink(linkPath, rootReal) {
  let target;
  try {
    target = await readlink(linkPath);
  } catch (error) {
    return { status: "error", message: ioMessage(error) };
  }
  const lexical = path.resolve(path.dirname(linkPath), target);
  try {
    const real = await realpath(linkPath);
    if (!contained(rootReal, real)) return { status: "escape", message: "symlink target leaves the package directory" };
    const st = await lstat(real);
    return { status: "ok", real, isFile: st.isFile(), isDirectory: st.isDirectory() };
  } catch (error) {
    if (error && error.code === "ELOOP") return { status: "error", message: "symlink cycle" };
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      if (!contained(rootReal, lexical)) {
        return { status: "escape", message: "symlink target leaves the package directory" };
      }
      return { status: "missing" };
    }
    return { status: "error", message: ioMessage(error) };
  }
}

async function readRegular(filePath, sawSymlink, rootReal, maxFileBytes) {
  if (!contained(rootReal, filePath)) {
    return { status: "escape", symlink: true, message: "symlink target leaves the package directory" };
  }
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0);
  let fh;
  try {
    fh = await open(filePath, flags);
  } catch (error) {
    if (error && (error.code === "ELOOP" || error.code === "EMLINK")) {
      return { status: "escape", symlink: true, message: "symlink target leaves the package directory" };
    }
    if (error && error.code === "ENOENT") return { status: "missing", symlink: sawSymlink };
    return { status: "error", symlink: sawSymlink, message: ioMessage(error) };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { status: "not-file", symlink: sawSymlink };
    if (st.size > maxFileBytes) return { status: "too-large", size: st.size, symlink: sawSymlink };
    const data = Buffer.alloc(st.size);
    let off = 0;
    while (off < data.length) {
      const { bytesRead } = await fh.read(data, off, data.length - off, off);
      if (!bytesRead) return { status: "error", symlink: sawSymlink, message: "short read" };
      off += bytesRead;
    }
    return { status: "ok", bytes: new Uint8Array(data), symlink: sawSymlink };
  } catch (error) {
    return { status: "error", symlink: sawSymlink, message: ioMessage(error) };
  } finally {
    await fh.close();
  }
}

/**
 * Filesystem probe. Package root is realpath(directory of the .gltf).
 * Every path component is lstat'd. A symlink is followed only if its realpath
 * stays inside that root. Messages never include absolute paths.
 *
 * This is a stable tree check, not hostile race protection. A name can be
 * replaced between lstat and the later open. Hard links are not distinguished
 * from ordinary files: nlink and inode identity are not recorded.
 */
export function createNodeProbe(packageRoot, options = {}) {
  const maxFileBytes =
    Number.isSafeInteger(options.maxFileBytes) && options.maxFileBytes > 0
      ? options.maxFileBytes
      : MAX_FILE_BYTES;
  return {
    reader: "node-filesystem",
    symlinkCheck: "realpath-containment",
    async readContained(relativePath) {
      if (typeof relativePath !== "string" || relativePath.length === 0) {
        return { status: "error", message: "empty relative path" };
      }
      const segments = relativePath.split("/");
      if (
        segments.some(
          (segment) =>
            segment === "" ||
            segment === "." ||
            segment === ".." ||
            segment.includes("\\") ||
            segment.includes("\0"),
        )
      ) {
        return {
          status: "escape",
          message: "relative path is not a normalized package path",
        };
      }
      let rootReal;
      try {
        rootReal = await realpath(packageRoot);
      } catch (error) {
        return { status: "error", message: ioMessage(error) };
      }
      let logical = rootReal;
      let sawSymlink = false;
      for (let i = 0; i < segments.length; i++) {
        const next = path.join(logical, segments[i]);
        let st;
        try {
          st = await lstat(next);
        } catch (error) {
          if (error && error.code === "ENOENT") return { status: "missing", symlink: sawSymlink };
          return { status: "error", symlink: sawSymlink, message: ioMessage(error) };
        }
        const isLast = i === segments.length - 1;
        if (st.isSymbolicLink()) {
          sawSymlink = true;
          const resolved = await resolveLink(next, rootReal);
          if (resolved.status !== "ok") return { ...resolved, symlink: true };
          if (isLast && !resolved.isFile) return { status: "not-file", symlink: true };
          if (!isLast && !resolved.isDirectory) return { status: "not-directory", symlink: true };
          logical = resolved.real;
          continue;
        }
        if (!contained(rootReal, next)) {
          return { status: "escape", symlink: sawSymlink, message: "symlink target leaves the package directory" };
        }
        if (isLast) {
          if (!st.isFile()) return { status: "not-file", symlink: sawSymlink };
        } else if (!st.isDirectory()) {
          return { status: "not-directory", symlink: sawSymlink };
        }
        logical = next;
      }
      return readRegular(logical, sawSymlink, rootReal, maxFileBytes);
    },
  };
}

/** Read a regular file the caller named. Does not impose package containment on that explicit path. */
export async function readNamedFile(filePath, maxFileBytes = MAX_FILE_BYTES) {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK;
  let fh;
  try {
    fh = await open(filePath, flags);
  } catch (error) {
    const wrapped = new Error("Unreadable input: " + (error && error.code ? error.code : "read failed"));
    wrapped.code = "USAGE";
    throw wrapped;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      const wrapped = new Error("Expected a regular file");
      wrapped.code = "USAGE";
      throw wrapped;
    }
    if (st.size > maxFileBytes) {
      return { bytes: new Uint8Array(), byteSize: st.size, unread: true };
    }
    const data = Buffer.alloc(st.size);
    let off = 0;
    while (off < data.length) {
      const { bytesRead } = await fh.read(data, off, data.length - off, off);
      if (!bytesRead) {
        const wrapped = new Error("Input shortened while reading");
        wrapped.code = "USAGE";
        throw wrapped;
      }
      off += bytesRead;
    }
    return { bytes: new Uint8Array(data), byteSize: st.size, unread: false };
  } finally {
    await fh.close();
  }
}

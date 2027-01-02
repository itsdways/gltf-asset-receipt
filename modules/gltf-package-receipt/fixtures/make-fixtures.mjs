// @ts-nocheck
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syntheticCases } from "../src/synthetics.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Write synthetic cases plus a Node-only symlink package under `root`. */
export async function writeAllFixtures(root) {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  for (const item of syntheticCases()) {
    const dir = path.join(root, item.id);
    for (const [rel, bytes] of Object.entries(item.files)) {
      const dest = path.join(dir, ...rel.split("/"));
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
    }
  }
  return writeSymlinkCase(root);
}

/**
 * Package root is `root/symlink`. The secret lives in `root/outside` and is
 * referenced only by symlinks that leave the package.
 */
export async function writeSymlinkCase(root) {
  const dir = path.join(root, "symlink");
  const outside = path.join(root, "outside");
  await mkdir(dir, { recursive: true });
  await mkdir(outside, { recursive: true });
  const secret = Buffer.from("OUTSIDE-SECRET-DO-NOT-READ");
  await writeFile(path.join(outside, "secret.bin"), secret);
  await writeFile(path.join(dir, "inside.bin"), Buffer.from("INSIDE"));
  await symlink("inside.bin", path.join(dir, "inside-link.bin"));
  await symlink(path.join("..", "outside", "secret.bin"), path.join(dir, "escape-link.bin"));
  await symlink(path.join("..", "outside"), path.join(dir, "escape-dir"));
  const gltf = {
    asset: { generator: "synthetic-package-receipt", version: "2.0" },
    buffers: [
      { byteLength: 6, uri: "inside-link.bin" },
      { byteLength: secret.length, uri: "escape-link.bin" },
      { byteLength: secret.length, uri: "escape-dir/secret.bin" },
    ],
  };
  await writeFile(path.join(dir, "model.gltf"), JSON.stringify(gltf));
  return { dir, outside, secret };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] || path.join(here, "cases"));
  await writeAllFixtures(root);
  console.log("Wrote synthetic .gltf packages to " + root);
}

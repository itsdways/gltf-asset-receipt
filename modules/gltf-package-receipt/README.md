# glTF Package Resource Receipt

Independent package-receipt module shipped alongside the self-contained GLB gate. It does **not** change the existing GLB `check` / `verify` behavior.

The upstream project is a fail-closed **GLB** acceptance gate. It accepts only a self-contained `.glb` (32 MiB), rejects external buffer and image URIs, and never reads external paths or the network. That behavior is the right gate for a single GLB. It does not tell you whether a multi-file `.gltf` package is actually complete on disk.

This module answers that different question for a `.gltf` JSON package:

- enumerate every `buffers[].uri` and `images[].uri`
- tell data URIs and embedded `bufferView` images apart from files
- resolve only package-relative paths
- check the file exists, is a regular file, matches `buffer.byteLength`, and record SHA-256
- refuse network URLs, absolute paths, path escapes, and symlinks whose real path leaves the package directory

Cited packaging gap: [glTF-Transform #1893](https://github.com/donmccurdy/glTF-Transform/issues/1893) (*NodeIO: option to keep external resources inside one directory*). Missing sibling images and buffers are a `.gltf` package problem. A GLB-only receipt cannot see them.

## Interface

Node 20+, no dependencies. Programmatic:

```js
import { inspectGltfFile, publishPackageReceipt, verifyPackageReceipt } from "./src/index.mjs";

const receipt = await inspectGltfFile("./model.gltf");
// receipt.status is "pass" or "fail"
// receipt.failures[].code is an actionable code
// receipt.limits.symlinkCheck is "realpath-containment"
// receipt.limits.network is "prohibited"

await publishPackageReceipt("./model.gltf", "./model.package-receipt.json");
await verifyPackageReceipt("./model.gltf", "./model.package-receipt.json");
```

Browser and other embeds import `src/browser.mjs` only. That entry has no `node:fs` import. The caller supplies bytes. The receipt then says `symlinkCheck: "unavailable"` because a browser file list cannot prove realpath containment.

```js
import { createMapProbe, inspectGltfPackage } from "./src/browser.mjs";

const receipt = await inspectGltfPackage(gltfBytes, createMapProbe(filesByRelativePath), {
  name: "model.gltf",
});
```

`filesByRelativePath` keys are paths relative to the `.gltf` file, using `/` separators. Do not import `src/index.mjs` from a browser bundle.

This module lives in `modules/gltf-package-receipt/` independently of the root GLB gate. Run the commands below from that directory. The root `src/receipt.mjs` and `src/cli.mjs` remain unchanged: self-contained GLB only, external URIs rejected.

## CLI

```sh
node src/cli.mjs check FILE.gltf --receipt RECEIPT.json
node src/cli.mjs verify FILE.gltf --receipt RECEIPT.json
```

| Exit | Meaning |
|---|---|
| 0 | Inspection passed. `check` wrote a new receipt and read it back. `verify` re-inspected and the saved receipt matched. |
| 1 | A complete failure receipt was written (`check`) or matched (`verify`). Resource or JSON failures use this status. |
| 2 | Usage, unreadable input, or receipt I/O. `.glb` is rejected here on purpose. An existing receipt path is never overwritten. |

`verify` compares a fresh inspection with the saved JSON values. It is not a signature and it is not a claim about hostile concurrent writers. The saved file is opened as a regular file, its size is checked against 8 MiB, and only then are the bytes read. A FIFO is not a regular file and is rejected without a blocking read.

## What is checked

Path segments are split on `/` **before** percent-decoding. `%2f` stays inside one file name and cannot create a directory. Decoding happens once. `.` and a `..` that remains inside the package are normalized. A `..` that would leave the package is `PATH_ESCAPE` and the probe is not called.

Rejected before any read: `http`, `https`, `ws`, `wss`, protocol-relative `//`, other schemes (`file:`, `blob:`), drive letters, leading `/`, backslash, query, fragment, empty segments, bad `%` escapes.

Data URIs are decoded locally. Base64 padding is strict: the payload length must be a multiple of 4 and may end in one or two `=` characters only, so `AAAA=====` is `BAD_DATA_URI`. A non-base64 data URI is percent-decoded into one buffer sized to the decoded bytes. Literal characters are UTF-8. `%FF` is the single byte 255 and is not rejected as invalid UTF-8. The 32 MiB limit is that decoded byte length, not the JavaScript string length. Data URIs are not files. One over 32 MiB is `RESOURCE_TOO_LARGE` and its bytes are not kept. An image with `bufferView` and no `uri` is `embedded-buffer-view` only when that view is an object, its `buffer` index is in range, its byte range fits the buffer, and that buffer's own check passed. Otherwise the image fails and it is still not read as a separate file. A buffer with no `uri` is `GLB_BUFFER_IN_GLTF`: that shape is the GLB BIN chunk, and in a `.gltf` file it means the bytes are missing.

On Node, the package root is `realpath` of the `.gltf` directory. Each component is `lstat`ed. A symlink is accepted only when its real path is still inside that root; the receipt marks `symlink: true`. A link that leaves the root is `SYMLINK_ESCAPE`. The outside bytes are not hashed. This is a stable tree check, not hostile race protection: a name can change between `lstat` and the later open. Hard links are not distinguished from ordinary files. The receipt does not record `nlink` or inode identity, so two names for one inode are two paths. The browser cannot do the symlink check.

Duplicate URIs are legal. Each distinct referenced file is hashed once; the receipt stores that hash, the byte count, and the reference count, not a second copy of the bytes. `duplicates` records the shared path. That is not a failure.

Receipts are deterministic: object keys are sorted, an own `__proto__` key is preserved, resources are sorted by kind then index, and there is no timestamp and no absolute path. Each external file and the `.gltf` itself carry SHA-256. The size limit is 32 MiB per file, counted in bytes. `buffers` plus `images` is limited to 8192 entries, and a receipt is limited to 8 MiB of UTF-8, not JavaScript string length. `verify` stats the receipt first and reads it only when it is a regular file within that limit. A FIFO, directory, or larger file is rejected before the read.

The byte map used in the browser ignores inherited properties. A missing file named `constructor` or `__proto__` is `MISSING_RESOURCE`, not `Object.prototype`.

### Failure codes

| Code | What to fix |
|---|---|
| `INVALID_JSON` | The `.gltf` is not UTF-8 JSON. |
| `NOT_GLTF` | The JSON is not an object with `asset.version`. |
| `UNSUPPORTED_VERSION` | `asset.version` is not 2.x. |
| `INVALID_STRUCTURE` | `buffers`, `images`, or `bufferViews` is not an array, or an entry is not an object. |
| `INVALID_URI` / `EMPTY_URI` | The URI is missing its string value, or it is empty. |
| `BAD_PERCENT_ENCODING` | A `%` escape cannot be decoded. |
| `UNSAFE_URI` | Backslash, query, fragment, empty segment, or a decoded separator. |
| `REMOTE_URL` | `http`, `https`, `ws`, `wss`, or `//`. Not requested. |
| `ABSOLUTE_URL` | Another URI scheme, including `file:`. Not read. |
| `ABSOLUTE_PATH` | Leading `/` or a drive letter. Not read. |
| `PATH_ESCAPE` | Normalized path leaves the package directory. |
| `BAD_DATA_URI` | `data:` payload or media type cannot be decoded. |
| `MISSING_RESOURCE` | The relative file is not there. |
| `NOT_A_FILE` / `NOT_A_DIRECTORY` | A path exists but is the wrong kind. |
| `SYMLINK_ESCAPE` | `realpath` left the package root. Node only. |
| `BYTE_LENGTH_MISMATCH` | `buffer.byteLength` is not the file or data-URI size. The actual SHA-256 is still recorded. |
| `INVALID_BYTE_LENGTH` | `buffer.byteLength` is not a positive integer. |
| `GLB_BUFFER_IN_GLTF` | Buffer has no `uri`. Put the bytes in a sibling file or use a data URI. |
| `AMBIGUOUS_IMAGE` | Image has both `uri` and `bufferView`. No file was read. |
| `DANGLING_BUFFER_VIEW` | `image.bufferView` is not an index in `bufferViews`. |
| `INVALID_BUFFER_VIEW` | The view is null or not an object, `buffer` is not a buffer index, or the byte range does not fit the buffer. |
| `REFERENCED_BUFFER_FAILED` | The view's buffer was not a passing resource. |
| `INCOMPLETE_IMAGE` | Image has neither `uri` nor `bufferView`. |
| `MISSING_MIME_TYPE` | A bufferView image has no `mimeType`. |
| `RESOURCE_TOO_LARGE` / `GLTF_TOO_LARGE` | Over 32 MiB. Not fully accepted. |
| `TOO_MANY_RESOURCES` | More than 8192 buffers and images combined. |
| `RECEIPT_TOO_LARGE` | The receipt would exceed 8 MiB. |
| `READ_ERROR` | The file could not be read (permission, cycle, short read). |

## Fixtures

Synthetic only. No third-party models.

```sh
node fixtures/make-fixtures.mjs
# writes fixtures/cases/<id>/model.gltf and sibling files
```

| Directory | Case |
|---|---|
| `valid` | External buffer, external PNG, data URI, embedded bufferView |
| `missing` | Missing images beside a present buffer |
| `percent` | `%20`, UTF-8, and `%23` file names |
| `escape` | `../`, encoded `..`, and `%2f` |
| `remote` | http(s), `//`, `file:`, absolute paths |
| `duplicate` | One file, three references |
| `invalid-json` | Truncated JSON |
| `bytelength` | Declared 4, file is 8 |
| `symlink` | In-package link plus links that leave the directory |
| `outside` | Secret file used only as a symlink target. It must not appear in a receipt. |

## Tests

```sh
node --test
```

`node:test` covers the fixtures above, symlink realpath containment, CLI exit codes, deterministic JSON, and a source scan that the module does not import a network stack or `gltf-validator`.

## Browser demo limits

A folder picker can only see the files the browser hands back. It cannot observe symlink targets, so this module will not pretend it verified them. Files outside the selection are reported as `MISSING_RESOURCE` even if they exist on disk. Remote URIs still fail closed, and the page does not upload the folder or request those URIs.

## License

MIT. Same terms as the original project code in gltf-asset-receipt. This candidate adds no runtime dependencies.

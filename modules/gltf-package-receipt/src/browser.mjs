// @ts-nocheck
/**
 * Browser entry. No filesystem access and no network. Import this, not ./index.mjs, from a page.
 * Symlink realpath containment is not available here; receipts say so.
 */
export {
  CODES,
  MAX_FILE_BYTES,
  SPEC_NAME,
  SPEC_VERSION,
  classifyUri,
  createMapProbe,
  inspectGltfPackage,
  stableStringify,
} from "./inspect.mjs";
export { syntheticCases, PNG_BASE64 } from "./synthetics.mjs";

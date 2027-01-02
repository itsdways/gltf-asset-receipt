// @ts-nocheck
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  // Null prototype so an own "__proto__" key is stored, not applied as the prototype.
  const out = Object.create(null);
  for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
  return out;
}

/** Deterministic JSON. Object keys are sorted at every level; array order is preserved.
 * An own "__proto__" key is kept. It is not dropped and it does not change the prototype.
 */
export function stableStringify(value, space = 0) {
  const text = JSON.stringify(sortValue(value), null, space);
  return space > 0 ? text + "\n" : text;
}
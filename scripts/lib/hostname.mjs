// A hostname typed by the owner: lowercase, without a scheme or path, or null.
export function normalizeHostname(value) {
  if (typeof value !== "string") return null;
  const raw = value
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (!raw || raw.length > 253) return null;
  const labels = raw.split(".");
  if (labels.length < 2) return null;
  const label = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
  return labels.every((l) => label.test(l)) ? raw : null;
}

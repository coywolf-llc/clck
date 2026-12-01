// Targeted text edits of wrangler.jsonc that keep its comments and layout.
// A small scanner finds where each value starts and ends. An edit replaces that text,
// or inserts a new member into an object. Nothing else in the file changes.

import { parseJsonc } from "../jsonc.mjs";

/** Parses JSONC and returns a tree of nodes with their positions in the text. */
export function scanJsonc(text) {
  let i = 0;

  function skip() {
    for (;;) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") i++;
      else if (ch === "/" && text[i + 1] === "/") {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end === -1) throw new Error("Unclosed comment in wrangler.jsonc");
        i = end + 2;
      } else return;
    }
  }

  function string() {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    if (text[i] !== '"') throw new Error("Unclosed string in wrangler.jsonc");
    i++;
    return JSON.parse(text.slice(start, i));
  }

  function value() {
    skip();
    const start = i;
    const ch = text[i];
    if (ch === "{") {
      i++;
      const members = [];
      for (;;) {
        skip();
        if (text[i] === "}") break;
        const keyStart = i;
        const key = string();
        skip();
        if (text[i] !== ":") throw new Error(`Expected ":" after "${key}" in wrangler.jsonc`);
        i++;
        const node = value();
        members.push({ key, keyStart, node });
        skip();
        if (text[i] === ",") i++;
      }
      i++;
      return { type: "object", start, end: i, members };
    }
    if (ch === "[") {
      i++;
      const items = [];
      for (;;) {
        skip();
        if (text[i] === "]") break;
        items.push(value());
        skip();
        if (text[i] === ",") i++;
      }
      i++;
      return { type: "array", start, end: i, items };
    }
    if (ch === '"') {
      const v = string();
      return { type: "string", start, end: i, value: v };
    }
    const m = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
    if (!m) throw new Error(`Unexpected text in wrangler.jsonc at ${i}`);
    i += m[0].length;
    return { type: "literal", start, end: i, value: JSON.parse(m[0]) };
  }

  const root = value();
  return root;
}

/** The node at a path of keys and array indexes, or null. */
export function nodeAt(root, path) {
  let node = root;
  for (const part of path) {
    if (!node) return null;
    if (typeof part === "number") node = node.type === "array" ? node.items[part] : null;
    else
      node =
        node.type === "object" ? (node.members.find((m) => m.key === part)?.node ?? null) : null;
  }
  return node ?? null;
}

function replaceRange(text, start, end, replacement) {
  return text.slice(0, start) + replacement + text.slice(end);
}

function lineIndent(text, pos) {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))[0];
}

/**
 * Sets a member of the object at `objectPath` to the JSON text `valueText`. A member that
 * exists gets a new value; a new member goes after the last one, with the same indent.
 */
export function setMember(text, objectPath, key, valueText) {
  const root = scanJsonc(text);
  const obj = nodeAt(root, objectPath);
  if (obj?.type !== "object") {
    throw new Error(`wrangler.jsonc has no object at ${objectPath.join(".") || "the top level"}`);
  }
  const existing = obj.members.find((m) => m.key === key);
  if (existing) return replaceRange(text, existing.node.start, existing.node.end, valueText);
  const entry = `${JSON.stringify(key)}: ${valueText}`;
  const last = obj.members.at(-1);
  if (!last) {
    const indent = `${lineIndent(text, obj.start)}  `;
    return replaceRange(
      text,
      obj.start + 1,
      obj.end - 1,
      `\n${indent}${entry}\n${lineIndent(text, obj.start)}`,
    );
  }
  const indent = lineIndent(text, last.keyStart);
  return replaceRange(text, last.node.end, last.node.end, `,\n${indent}${entry}`);
}

export function setTopLevelString(text, key, value) {
  return setMember(text, [], key, JSON.stringify(value));
}

export function setVar(text, name, value) {
  const root = scanJsonc(text);
  if (!nodeAt(root, ["vars"])) text = setMember(text, [], "vars", "{}");
  return setMember(text, ["vars"], name, JSON.stringify(String(value)));
}

export function setDatabaseId(text, databaseId, binding = "DB") {
  const config = parseJsonc(text);
  const index = (config.d1_databases ?? []).findIndex((d) => d.binding === binding);
  if (index === -1)
    throw new Error(`wrangler.jsonc has no D1 database with the binding ${binding}.`);
  return setMember(text, ["d1_databases", index], "database_id", JSON.stringify(databaseId));
}

function renderRoutes(routes, indent) {
  const items = routes.map((r) =>
    typeof r === "string"
      ? JSON.stringify(r)
      : `{ ${Object.entries(r)
          .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
          .join(", ")} }`,
  );
  if (items.length <= 1) return `[${items.join("")}]`;
  return `[\n${items.map((s) => `${indent}  ${s}`).join(",\n")}\n${indent}]`;
}

/** Replaces the routes array. Comments above it stay; the array itself is rewritten. */
export function setRoutes(text, routes) {
  const root = scanJsonc(text);
  const member = root.members.find((m) => m.key === "routes");
  if (!member) return setMember(text, [], "routes", renderRoutes(routes, "  "));
  const indent = lineIndent(text, member.keyStart);
  return replaceRange(text, member.node.start, member.node.end, renderRoutes(routes, indent));
}

export function routePatterns(config) {
  return (config.routes ?? []).map((r) => (typeof r === "string" ? r : r?.pattern));
}

/** Adds `{ pattern, custom_domain: true }` unless the pattern is there. Returns the text. */
export function addCustomDomainRoute(text, hostname) {
  const config = parseJsonc(text);
  if (routePatterns(config).includes(hostname)) return text;
  return setRoutes(text, [...(config.routes ?? []), { pattern: hostname, custom_domain: true }]);
}

export function removeRoute(text, hostname) {
  const config = parseJsonc(text);
  const routes = (config.routes ?? []).filter(
    (r) => (typeof r === "string" ? r : r?.pattern) !== hostname,
  );
  if (routes.length === (config.routes ?? []).length) return text;
  return setRoutes(text, routes);
}

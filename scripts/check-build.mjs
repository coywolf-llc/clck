// Runs after `vite build`. The build must write only dist/admin/, so that no
// static file at the root of dist/ can take the place of a slug.
import { existsSync, readdirSync } from "node:fs";

const dist = new URL("../dist/", import.meta.url);
const top = readdirSync(dist);
const extra = top.filter((name) => name !== "admin");
if (extra.length > 0) {
  console.error(`dist/ must hold only admin/. Found: ${extra.join(", ")}`);
  process.exit(1);
}
if (!existsSync(new URL("admin/index.html", dist))) {
  console.error("dist/admin/index.html is missing.");
  process.exit(1);
}

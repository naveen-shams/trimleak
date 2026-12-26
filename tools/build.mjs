// Packs src/ into one index.html that works from a website, a USB stick or a saved file.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const text = (f) => readFileSync(path.join(root, f), "utf8").replaceAll("\r\n", "\n");
const b64 = (f) => readFileSync(path.join(root, f)).toString("base64");

const engine = text("src/mp4.js").replace(/^export /gm, "");
const app = text("src/app.js").replace(/^import \{[^}]*\} from "\.\/mp4\.js";\n/m, "");
if (/^(import|export) /m.test(engine + app)) throw new Error("an import or export was left over");

const parts = {
  "/*STYLE*/": text("src/style.css").replace("/*FONT*/", () => b64("src/font.woff2")),
  "/*SAMPLE*/": b64("src/sample.mp4"),
  "/*CLIP*/": b64("test-clip.mp4"),
  "/*SCRIPT*/": `\n${engine}\n${app}`,
};
let page = text("src/page.html");
for (const [mark, value] of Object.entries(parts)) {
  if (page.split(mark).length !== 2) throw new Error(`${mark} must appear once`);
  page = page.replace(mark, () => value);
}
writeFileSync(path.join(root, "index.html"), page);
console.log(`index.html, ${Math.round(page.length / 1024)} KB`);

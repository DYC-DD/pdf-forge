import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createCanvas } from "@napi-rs/canvas";
import JSZip from "jszip";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

// Compare two runs on the same host. Report every change for review, including
// changes to samples that already fail the absolute source fidelity checks.
const args = process.argv.slice(2);
if (![3, 5].includes(args.length))
  throw new Error(
    "Usage: node scripts/pdf2docx-compare.mjs manifest.json before after [beforePDF afterPDF]"
  );
const [manifest, before, after, beforePDF = before, afterPDF = after] = args;
const samples = JSON.parse(await readFile(manifest, "utf8"));
if (!Array.isArray(samples) || !samples.length) throw new Error("Empty corpus");
const hash = (data) => createHash("sha256").update(data).digest("hex");

async function parts(path) {
  const zip = await JSZip.loadAsync(await readFile(path));
  if (!zip.file("word/document.xml"))
    throw new Error(`Missing document in ${path}`);
  const result = new Map();
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const bytes = await entry.async("nodebuffer");
    // Ignore ZIP timestamps and only the volatile dates in the core properties.
    result.set(
      entry.name,
      hash(
        entry.name === "docProps/core.xml"
          ? bytes
              .toString()
              .replace(/(<dcterms:(?:created|modified)\b[^>]*>)[^<]*/gu, "$1")
          : bytes
      )
    );
  }
  return result;
}

const assets = (name) =>
  fileURLToPath(
    new URL(`../node_modules/pdfjs-dist/${name}/`, import.meta.url)
  ).replaceAll("\\", "/");
async function pages(path) {
  const task = getDocument({
    data: new Uint8Array(await readFile(path)),
    standardFontDataUrl: assets("standard_fonts"),
    cMapUrl: assets("cmaps"),
    cMapPacked: true,
    wasmUrl: assets("wasm"),
  });
  try {
    const pdf = await task.promise;
    const result = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const { width, height } = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: Math.min(2, 1800 / Math.max(width, height)),
      });
      const canvas = createCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height)
      );
      const ctx = canvas.getContext("2d");
      await page.render({ canvasContext: ctx, viewport }).promise;
      const items = (await page.getTextContent()).items
        .filter((item) => "str" in item)
        .map(({ str, transform, width, height }) => [
          str,
          transform,
          width,
          height,
        ]);
      result.push({
        geometry: hash(JSON.stringify([width, height, items])),
        pixels: hash(ctx.getImageData(0, 0, canvas.width, canvas.height).data),
      });
      page.cleanup();
    }
    return result;
  } finally {
    await task.destroy();
  }
}

let changed = 0;
for (const { id } of samples) {
  if (!/^[a-z0-9-]+$/u.test(id)) throw new Error("Invalid sample ID");
  const a = await parts(resolve(before, id + ".docx"));
  const b = await parts(resolve(after, id + ".docx"));
  const files = [...new Set([...a.keys(), ...b.keys()])].filter(
    (k) => a.get(k) !== b.get(k)
  );
  const oldPages = await pages(resolve(beforePDF, id + ".pdf"));
  const newPages = await pages(resolve(afterPDF, id + ".pdf"));
  const changes = [];
  for (let i = 0; i < Math.max(oldPages.length, newPages.length); i++) {
    const fields = ["geometry", "pixels"].filter(
      (k) => oldPages[i]?.[k] !== newPages[i]?.[k]
    );
    if (fields.length) changes.push({ page: i + 1, fields });
  }
  if (files.length || changes.length) {
    changed++;
    console.log(
      JSON.stringify({
        id,
        files,
        pages: [oldPages.length, newPages.length],
        changes,
      })
    );
  }
}
console.log(
  `${samples.length - changed}/${samples.length} unchanged, ${changed} require review`
);
if (changed) process.exitCode = 1;

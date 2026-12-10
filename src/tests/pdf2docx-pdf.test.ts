import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createCanvas, loadImage } from "@napi-rs/canvas";
import JSZip from "jszip";
import {
  BlendMode,
  clip,
  closePath,
  concatTransformationMatrix,
  degrees,
  drawObject,
  endPath,
  fill,
  lineTo,
  moveTo,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  setTextRenderingMode,
  StandardFonts,
  stroke,
  TextRenderingMode,
  translate,
} from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { analyzePdf } from "../features/pdf2docx/lib/analyzePdf";
import { exportDocx } from "../features/pdf2docx/lib/exportDocx";
import {
  captureFigures,
  extractPage,
  figureRegions,
  renderPage,
} from "../features/pdf2docx/lib/extractPage";
import { DOCX_LIMITS } from "../features/pdf2docx/lib/limits";
import { paragraphText } from "../features/pdf2docx/lib/paragraphs";
import { openPdf } from "../shared/pdf/preview";

vi.mock("pdfjs-dist", () => import("pdfjs-dist/legacy/build/pdf.mjs"));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({
  default: new URL(
    "../../node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
    import.meta.url
  ).href,
}));

beforeEach(() => {
  vi.stubEnv(
    "BASE_URL",
    fileURLToPath(new URL("../../public/", import.meta.url)).replaceAll(
      "\\",
      "/"
    )
  );
  vi.stubGlobal("document", {
    createElement: (tag: string) => {
      expect(tag).toBe("canvas");
      const canvas = createCanvas(1, 1);
      Object.assign(canvas, {
        toBlob: (callback: (blob: Blob) => void, mime = "image/png") =>
          callback(
            new Blob([new Uint8Array(canvas.toBuffer(mime as "image/png"))], {
              type: mime,
            })
          ),
      });
      return canvas;
    },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("recognizes inset foreground stencils as scan ink only on a textless page bitmap", async () => {
  const pdf = await PDFDocument.create();
  const paper = createCanvas(8, 8);
  const context = paper.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, 8, 8);
  const image = await pdf.embedPng(paper.toBuffer("image/png"));
  const mask = pdf.context.stream(new Uint8Array(8).fill(0x55), {
    Type: "XObject",
    Subtype: "Image",
    Width: 8,
    Height: 8,
    ImageMask: true,
    BitsPerComponent: 1,
  });
  const maskRef = pdf.context.register(mask);
  for (const kind of ["scan", "photo", "native", "inset"]) {
    const page = pdf.addPage([300, 400]);
    if (kind !== "inset")
      page.drawImage(image, { x: 0, y: 0, width: 300, height: 400 });
    if (kind === "photo")
      page.drawImage(image, { x: 30, y: 40, width: 240, height: 320 });
    else {
      const name = page.node.newXObject("Ink", maskRef);
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(240, 0, 0, 320, 30, 40),
        drawObject(name),
        popGraphicsState()
      );
    }
    if (kind === "native") page.drawText("Caption", { x: 30, y: 20 });
  }
  const file = new File([new Uint8Array(await pdf.save())], "layers.pdf");
  // Disabling recognition exposes which pages require OCR without a worker.
  const model = await analyzePdf(file, undefined, { ocr: "off" });
  expect(
    model.issues
      .filter((issue) => issue.code === "scan")
      .map((issue) => issue.page)
  ).toEqual([1]);
  expect(model.pages[2].characters).toBe(7);
  expect(model.pages[1].classification?.images).toBe(1);
  expect(model.pages[3].classification?.images).toBe(1);
});

it("replays the paper and vector artwork without a transformed foreground stencil", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([240, 160]);
  const paper = createCanvas(12, 8);
  const ctx = paper.getContext("2d");
  ctx.fillStyle = "#bbddff";
  ctx.fillRect(0, 0, 12, 8);
  page.drawImage(await pdf.embedPng(paper.toBuffer("image/png")), {
    x: 0,
    y: 0,
    width: 240,
    height: 160,
  });
  const mask = pdf.context.stream(new Uint8Array(8).fill(0x0f), {
    Type: "XObject",
    Subtype: "Image",
    Width: 8,
    Height: 8,
    ImageMask: true,
    BitsPerComponent: 1,
  });
  const name = page.node.newXObject("Foreground", pdf.context.register(mask));
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(80, 0, 0, 40, 120, 55),
    drawObject(name),
    popGraphicsState()
  );
  page.drawRectangle({
    x: 5,
    y: 5,
    width: 20,
    height: 20,
    color: rgb(1, 0, 0),
  });
  const file = new File([new Uint8Array(await pdf.save())], "art.pdf");
  const task = await openPdf(file);
  try {
    const source = await (await task.promise).getPage(1);
    const full = await renderPage(source, 1);
    const base = await renderPage(source, 1, undefined, { omitStencils: true });
    const pixel = (c: HTMLCanvasElement, x: number, y: number) =>
      Array.from(c.getContext("2d")!.getImageData(x, y, 1, 1).data);
    expect(pixel(full.canvas, 130, 80)).toEqual([0, 0, 0, 255]);
    expect(pixel(base.canvas, 130, 80)).toEqual([187, 221, 255, 255]);
    expect(pixel(base.canvas, 15, 145)).toEqual([255, 0, 0, 255]);
  } finally {
    await task.destroy();
  }
});

it("isolates image paint after PDF.js optimizes preceding path operations", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([240, 240]);
  // Each save/translate/path/restore quartet is folded by the render optimizer,
  // but remains four operations in getOperatorList().
  for (let i = 0; i < 12; i++)
    page.pushOperators(
      pushGraphicsState(),
      translate(10 + i * 14, 200),
      rectangle(0, 0, 8, 8),
      fill(),
      popGraphicsState()
    );
  const bitmap = createCanvas(10, 10),
    ctx = bitmap.getContext("2d");
  ctx.fillStyle = "#0066ff";
  ctx.fillRect(0, 0, 10, 10);
  const picture = await pdf.embedPng(bitmap.toBuffer("image/png"));
  page.drawImage(picture, { x: 50, y: 100, width: 30, height: 30 });
  page.drawText("Editable body after the picture", { x: 20, y: 50, size: 12 });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "optimized.pdf")
  );
  let isolated: HTMLCanvasElement | undefined;
  try {
    const source = await (await task.promise).getPage(1);
    isolated = (await renderPage(source, 1, undefined, { imagesOnly: true }))
      .canvas;
    const pixels = isolated.getContext("2d")!.getImageData(0, 0, 240, 240);
    const at = (x: number, y: number) =>
      Array.from(pixels.data.slice((y * 240 + x) * 4, (y * 240 + x) * 4 + 4));
    expect(at(65, 120)).toEqual([0, 102, 255, 255]);
    expect(at(12, 35)[3]).toBe(0);
    for (let y = 175; y < 200; y++)
      for (let x = 15; x < 235; x++) expect(at(x, y)[3]).toBe(0);
    const { raw } = await extractPage(source);
    expect(raw.spans.map((s) => s.text).join("")).toContain(
      "Editable body after the picture"
    );
  } finally {
    if (isolated) isolated.width = isolated.height = 0;
    await task.destroy();
  }
});

it.each(["grid", "open", "interior artwork"])(
  "checks all packed filled strips before converting a %s",
  async (mode) => {
    const pdf = await PDFDocument.create();
    const sheet = pdf.addPage([400, 400]);
    for (const [x, y, label] of [
      [60, 265, "North"],
      [190, 265, "South"],
      [60, 205, "East"],
      [190, 205, "West"],
    ] as const)
      sheet.drawText(label, { x, y, size: 12 });
    sheet.pushOperators(
      ...[180, 240, 300].map((y) => rectangle(40, y, 260, 0.5)),
      ...(mode === "interior artwork" ? [rectangle(57, 254, 46, 1)] : []),
      fill()
    );
    if (mode !== "open")
      sheet.pushOperators(
        ...[40, 170, 300].map((x) => rectangle(x, 180, 0.5, 120)),
        fill()
      );
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "grid.pdf")
    );
    expect(model.stats.tables).toBe(mode === "grid" ? 1 : 0);
    expect(model.stats.characters).toBe(18);
    if (mode !== "grid") expect(model.stats.images).toBeGreaterThan(0);
  }
);

it("keeps lettering on a photo in a small table cell while retaining native neighboring cells", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  for (const x of [40, 220, 400])
    page.drawLine({ start: { x, y: 400 }, end: { x, y: 600 }, thickness: 1 });
  for (const y of [400, 500, 600])
    page.drawLine({ start: { x: 40, y }, end: { x: 400, y }, thickness: 1 });
  const bitmap = createCanvas(100, 60);
  const ctx = bitmap.getContext("2d");
  ctx.fillStyle = "#0066aa";
  ctx.fillRect(0, 0, 100, 60);
  const picture = await pdf.embedPng(bitmap.toBuffer("image/png"));
  page.drawImage(picture, { x: 240, y: 520, width: 100, height: 60 });
  page.drawText("PHOTO", { x: 250, y: 540, size: 14, color: rgb(1, 1, 1) });
  page.drawText("Editable neighboring cell", { x: 50, y: 550, size: 12 });
  page.drawText("Editable lower row", { x: 50, y: 450, size: 12 });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "table-photo.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1);
    const { raw, imageBoxes } = await extractPage(source);
    expect(raw.spans.find((s) => s.text === "PHOTO")?.rasterized).toBe(true);
    expect(
      raw.spans.find((s) => s.text === "Editable neighboring cell")?.rasterized
    ).not.toBe(true);
    const crop = imageBoxes.find((box) => box.fullContent && box.x === 220);
    expect(crop).toMatchObject({ width: 180, height: 100, overlay: true });
    await captureFigures(source, raw, imageBoxes);
    const figure = raw.figures.find((f) => f.x === 220)!;
    const decoded = await loadImage(figure.data);
    const canvas = createCanvas(decoded.width, decoded.height);
    const context = canvas.getContext("2d");
    context.drawImage(decoded, 0, 0);
    const scale = canvas.width / figure.width;
    // Inspect only the blue photo, excluding its white cell background.
    const pixels = context.getImageData(
      21 * scale,
      21 * scale,
      98 * scale,
      58 * scale
    ).data;
    let white = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (pixels[i] > 230 && pixels[i + 1] > 230 && pixels[i + 2] > 230)
        white++;
    expect(white).toBeGreaterThan(30);
  } finally {
    await task.destroy();
  }
});

async function makeDocument() {
  const pdf = await PDFDocument.create();
  const normal = await pdf.embedFont(StandardFonts.Helvetica),
    bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([595, 842]);
  page.drawText("Editable document", { x: 50, y: 780, size: 20, font: bold });
  page.drawText("This is a wrapped paragraph with complete source text", {
    x: 50,
    y: 740,
    size: 12,
    font: normal,
  });
  page.drawText("that continues as one editable paragraph.", {
    x: 50,
    y: 724,
    size: 12,
    font: normal,
  });
  page.drawText("1. First item", { x: 50, y: 680, size: 12, font: normal });
  page.drawText("2. Second item", { x: 50, y: 660, size: 12, font: normal });
  for (const [x1, y1, x2, y2] of [
    [50, 590, 530, 590],
    [50, 540, 370, 540],
    [50, 490, 530, 490],
    [50, 440, 530, 440],
    [50, 440, 50, 590],
    [210, 440, 210, 540],
    [370, 440, 370, 590],
    [530, 440, 530, 590],
  ])
    page.drawLine({
      start: { x: x1, y: y1 },
      end: { x: x2, y: y2 },
      thickness: 0.5,
    });
  for (const [text, x, y] of [
    ["Merged header", 60, 565],
    ["Tall cell", 380, 565],
    ["A", 60, 515],
    ["B", 220, 515],
    ["C", 60, 465],
    ["D", 220, 465],
    ["E", 380, 465],
  ] as const)
    page.drawText(text, { x, y, size: 12, font: normal });
  const canvas = createCanvas(80, 50),
    context = canvas.getContext("2d");
  context.fillStyle = "#3268b0";
  context.fillRect(0, 0, 80, 50);
  const image = await pdf.embedPng(canvas.toBuffer("image/png"));
  page.drawImage(image, { x: 50, y: 330, width: 80, height: 50 });
  const second = pdf.addPage([595, 842]);
  second.drawText("Second page", { x: 50, y: 780, size: 20, font: bold });
  second.drawText("Source pages remain in their original reading order.", {
    x: 50,
    y: 740,
    size: 12,
    font: normal,
  });
  return new File([new Uint8Array(await pdf.save())], "editable.pdf", {
    type: "application/pdf",
  });
}

describe("PDF2docx with real PDF.js input", () => {
  it("distinguishes clipping rectangles from colored backgrounds", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([595, 842]);
    page.pushOperators(
      pushGraphicsState(),
      rectangle(0, 0, 595, 842),
      clip(),
      endPath()
    );
    page.drawRectangle({
      x: 50,
      y: 600,
      width: 200,
      height: 30,
      color: rgb(0.2, 0.4, 0.8),
      borderWidth: 0,
    });
    page.drawText("Red amount", {
      x: 55,
      y: 610,
      size: 12,
      color: rgb(1, 0, 0),
    });
    page.pushOperators(popGraphicsState());
    const task = await openPdf(
      new File([new Uint8Array(await pdf.save())], "background.pdf")
    );
    try {
      const { raw } = await extractPage(await (await task.promise).getPage(1));
      expect(raw.fills).toHaveLength(1);
      expect(raw.fills![0]).toMatchObject({
        x: 50,
        y: 212,
        width: 200,
        height: 30,
        color: "3366CC",
      });
      expect(raw.spans[0].color).toBe("FF0000");
    } finally {
      await task.destroy();
    }
  });
  it("retains a diagonal watermark as isolated artwork without changing body text", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([595, 842]);
    const body =
      "Editable body paragraph with enough ordinary content to identify its normal font size.";
    page.drawText(body, { x: 50, y: 760, size: 12 });
    page.drawText("WATERMARK", {
      x: 100,
      y: 300,
      size: 50,
      rotate: degrees(45),
      color: rgb(1, 0, 0),
    });
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "watermark.pdf"),
      [1],
      { ocr: "off", language: "eng" }
    );
    expect(model.issues.some((issue) => issue.code === "coverage")).toBe(false);
    expect(model.pages[0].overlays).toHaveLength(1);
    expect(model.pages[0].overlays![0].behindText).toBe(true);
    const result = await exportDocx(model, { preservePageBreaks: true });
    const zip = await JSZip.loadAsync(await result.arrayBuffer());
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).toContain(body);
    expect(xml).not.toContain(">WATERMARK<");
    expect(xml).toContain('behindDoc="1"');
    const picture = await loadImage(model.pages[0].overlays![0].data);
    const canvas = createCanvas(picture.width, picture.height),
      context = canvas.getContext("2d");
    context.drawImage(picture, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let red = 0,
      black = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (pixels[i + 3] > 128) {
        if (pixels[i] > 150 && pixels[i + 1] < 100) red++;
        if (pixels[i] < 50 && pixels[i + 1] < 50 && pixels[i + 2] < 50) black++;
      }
    expect(red).toBeGreaterThan(100);
    expect(black).toBe(0);
  });
  it.each([undefined, BlendMode.Multiply])(
    "keeps a red stamp transparent over editable text (%s)",
    async (blendMode) => {
      const pdf = await PDFDocument.create(),
        page = pdf.addPage([595, 842]);
      for (const [i, value] of [
        "First line",
        "Second line",
        "Third line",
      ].entries())
        page.drawText(value, { x: 60, y: 730 - i * 20, size: 12 });
      const canvas = createCanvas(200, 100),
        context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, 200, 100);
      context.strokeStyle = "#ee4444";
      context.lineWidth = 8;
      context.strokeRect(10, 10, 180, 80);
      const image = await pdf.embedPng(canvas.toBuffer("image/png"));
      page.drawImage(image, {
        x: 50,
        y: 650,
        width: 200,
        height: 100,
        blendMode,
      });
      const model = await analyzePdf(
        new File([new Uint8Array(await pdf.save())], "stamp.pdf"),
        [1],
        { ocr: "off", language: "eng" }
      );
      expect(model.pages[0].overlays).toHaveLength(1);
      const picture = await loadImage(model.pages[0].overlays![0].data);
      const crop = createCanvas(picture.width, picture.height),
        ctx = crop.getContext("2d");
      ctx.drawImage(picture, 0, 0);
      expect(ctx.getImageData(0, 0, 1, 1).data[3]).toBe(0);
      expect(ctx.getImageData(30, 30, 1, 1).data[0]).toBeGreaterThan(100);
      expect(model.stats.characters).toBe(
        "FirstlineSecondlineThirdline".length
      );
    }
  );
  it("preserves an independent map page as an image in automatic mode", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([842, 595]);
    const canvas = createCanvas(500, 300),
      context = canvas.getContext("2d");
    context.fillStyle = "#ccddaa";
    context.fillRect(0, 0, 500, 300);
    const image = await pdf.embedPng(canvas.toBuffer("image/png"));
    page.drawImage(image, { x: 100, y: 120, width: 500, height: 300 });
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "map.pdf"),
      [1],
      { ocr: "auto", language: "eng" }
    );
    expect(model.stats).toMatchObject({
      images: 1,
      ocrPages: 0,
      characters: 0,
    });
    expect(model.pages[0].classification?.source).toBe("image");
    const blob = await exportDocx(model, { preservePageBreaks: true });
    expect(blob.size).toBeGreaterThan(1000);
  });
  it("clips pictures to the page and unifies overlapping masks and aligned tiles", () => {
    expect(
      figureRegions(
        [
          { x: -10, y: 20, width: 60, height: 40 },
          { x: 40, y: 20, width: 60, height: 40 },
          { x: 100, y: 20, width: 40, height: 40 },
          { x: 180, y: 80, width: 50, height: 30 },
          { x: 0, y: 0, width: 300, height: 400 },
        ],
        300,
        400
      )
    ).toEqual([
      { x: 0, y: 20, width: 140, height: 40 },
      { x: 180, y: 80, width: 50, height: 30 },
    ]);
  });
  it("retains one visible illustration when PDF image operations overlap", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([595, 842]);
    page.drawText("Pictures remain editable objects", {
      x: 50,
      y: 780,
      size: 16,
    });
    const canvas = createCanvas(160, 100),
      context = canvas.getContext("2d");
    context.fillStyle = "#3268b0";
    context.fillRect(0, 0, 160, 100);
    const image = await pdf.embedPng(canvas.toBuffer("image/png"));
    page.drawImage(image, { x: 50, y: 600, width: 80, height: 50 });
    page.drawImage(image, { x: 110, y: 600, width: 80, height: 50 });
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "overlapping.pdf"),
      [1],
      { ocr: "off", language: "eng" }
    );
    expect(model.stats.images).toBe(1);
    const figure = model.pages[0].groups
      .flatMap((group) => group.columns.flat())
      .find((block) => block.kind === "image")!;
    expect(figure).toMatchObject({ x: 50, y: 192, width: 140, height: 50 });
    expect(model.issues.some((issue) => issue.code === "image-overlap")).toBe(
      false
    );
  });
  it("extracts embedded font styles and PDF.js 6 table paths", async () => {
    const task = await openPdf(await makeDocument());
    try {
      const { raw, imageBoxes } = await extractPage(
        await (await task.promise).getPage(1)
      );
      expect(
        raw.spans.find((span) => span.text === "Editable document")
      ).toMatchObject({ bold: true, size: 20 });
      expect(raw.rules).toHaveLength(8);
      expect(imageBoxes[0]).toEqual({
        x: 50,
        y: 462,
        width: 80,
        height: 50,
        bitmapKind: "image",
      });
      expect(raw.issues).not.toContainEqual(
        expect.objectContaining({ code: "path-format" })
      );
    } finally {
      await task.destroy();
    }
  });
  it("preserves text, editable paragraphs, merged table cells and an embedded image", async () => {
    const file = await makeDocument();
    const progress = vi.fn();
    const model = await analyzePdf(file, [2, 1, 1], {
      ocr: "off",
      language: "eng",
      onProgress: progress,
    });
    expect(model.pages.map((page) => page.number)).toEqual([1, 2]);
    expect(model.stats).toMatchObject({ tables: 1, images: 1, ocrPages: 0 });
    expect(model.issues.filter((issue) => issue.severity === "error")).toEqual(
      []
    );
    const paragraphs = model.pages
      .flatMap((page) => page.groups.flatMap((group) => group.columns.flat()))
      .filter((block) => block.kind === "paragraph");
    expect(paragraphs.map(paragraphText)).toContain(
      "This is a wrapped paragraph with complete source text that continues as one editable paragraph."
    );
    expect(progress).toHaveBeenLastCalledWith({
      stage: "layout",
      page: 2,
      total: 2,
    });
    const result = await exportDocx(model, { preservePageBreaks: true });
    const zip = await JSZip.loadAsync(await result.arrayBuffer());
    const document = await zip.file("word/document.xml")!.async("string");
    expect(document).toContain("<w:tbl>");
    expect(document).toContain('<w:gridSpan w:val="2"/>');
    expect(document).toContain("<w:drawing>");
    expect(document).not.toContain("txbxContent");
    expect(document).not.toContain('<w:br w:type="textWrapping"');
    const extracted = document.replace(/<[^>]+>/g, "").replace(/\s/gu, "");
    expect(extracted).toContain(
      "Thisisawrappedparagraphwithcompletesourcetextthatcontinuesasoneeditableparagraph."
    );
    expect(
      Object.keys(zip.files).filter(
        (name) => name.startsWith("word/media/") && !zip.files[name].dir
      )
    ).toHaveLength(1);
    if (process.env.PDF2DOCX_QA_DIR) {
      const directory = resolve(process.env.PDF2DOCX_QA_DIR);
      await mkdir(directory, { recursive: true });
      await writeFile(
        resolve(directory, "editable.pdf"),
        new Uint8Array(await file.arrayBuffer())
      );
      await writeFile(
        resolve(directory, "editable.docx"),
        new Uint8Array(await result.arrayBuffer())
      );
    }
  });
  it.each(["eng", "chi_tra"])(
    "blocks a %s scanned page when OCR is disabled",
    async (language) => {
      const pdf = await PDFDocument.create(),
        page = pdf.addPage([300, 400]);
      const canvas = createCanvas(600, 800),
        context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, 600, 800);
      context.fillStyle = "black";
      context.font = "32px Arial";
      context.fillText("Local OCR 12345", 50, 100);
      if (language === "chi_tra") {
        context.font = '32px "PingFang TC"';
        context.fillText("完全不上傳，純瀏覽器完成。", 50, 160);
        context.fillText("這是可編輯的繁體中文文件。", 50, 210);
      }
      const image = await pdf.embedPng(canvas.toBuffer("image/png"));
      page.drawImage(image, { x: 0, y: 0, width: 300, height: 400 });
      const file = new File([new Uint8Array(await pdf.save())], "scan.pdf");
      const model = await analyzePdf(file, [1], {
        ocr: "off",
        language: "eng",
      });
      expect(model.issues).toContainEqual(
        expect.objectContaining({ code: "scan", severity: "error" })
      );
      await expect(
        exportDocx(model, { preservePageBreaks: false })
      ).rejects.toThrow();
      if (process.env.PDF2DOCX_QA_DIR)
        await writeFile(
          resolve(
            process.env.PDF2DOCX_QA_DIR,
            language === "eng" ? "scan.pdf" : "scan-tra.pdf"
          ),
          new Uint8Array(await file.arrayBuffer())
        );
    }
  );
  it("uses the rotated viewport for page dimensions", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([595, 842]);
    page.drawText("Rotated text", { x: 50, y: 700, size: 12 });
    page.setRotation(degrees(90));
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "rotated.pdf"),
      [1],
      { ocr: "off", language: "eng" }
    );
    expect(model.pages[0]).toMatchObject({ width: 842, height: 595 });
    expect(model.issues).toContainEqual(
      expect.objectContaining({ code: "text-direction", severity: "review" })
    );
  });
  it.each([false, true])(
    "only requires OCR for a checkbox when checked=%s",
    async (checked) => {
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([300, 300]);
      page.drawText("Editable form label", { x: 40, y: 250, size: 12 });
      const box = pdf.getForm().createCheckBox("choice");
      box.addToPage(page, { x: 40, y: 200, width: 12, height: 12 });
      if (checked) box.check();
      const model = await analyzePdf(
        new File([new Uint8Array(await pdf.save())], "checkbox.pdf"),
        undefined,
        { ocr: "off" }
      );
      expect(model.issues.some((issue) => issue.code === "annotations")).toBe(
        checked
      );
      expect(model.stats.ocrPages).toBe(0);
      expect(model.stats.characters).toBeGreaterThan(10);
      if (!checked) {
        expect(model.stats.images).toBeGreaterThanOrEqual(1);
        expect(model.pages[0].overlays).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              overlay: true,
              width: 12,
              height: 12,
            }),
            expect.objectContaining({
              formControl: true,
              x: 39.5,
              y: 87.5,
              width: 13,
              height: 13,
            }),
          ])
        );
      }
    }
  );

  it("keeps white label text editable and anchors only its opaque background", async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    page.drawRectangle({
      x: 36,
      y: 400,
      width: 36,
      height: 12,
      color: rgb(0, 0, 0),
    });
    page.drawText("Part I", { x: 41, y: 402, size: 10, color: rgb(1, 1, 1) });
    page.drawText("Editable section title", { x: 80, y: 402, size: 10 });
    page.drawText(
      "Normal editable prose below the section label stays outside the background.",
      { x: 36, y: 380, size: 10 }
    );
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "label.pdf"),
      undefined,
      { ocr: "off" }
    );
    const background = model.pages[0].overlays!.find(
      (i) => i.textBackgroundFor?.length
    )!;
    expect(background).toMatchObject({
      width: 36,
      height: 12,
      behindText: true,
    });
    const png = await loadImage(background.data);
    const canvas = createCanvas(png.width, png.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(png, 0, 0);
    const pixels = ctx.getImageData(0, 0, png.width, png.height).data;
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (
        pixels[i] < 20 &&
        pixels[i + 1] < 20 &&
        pixels[i + 2] < 20 &&
        pixels[i + 3] > 240
      )
        dark++;
    expect(dark / (png.width * png.height)).toBeGreaterThan(0.95);
    const blob = await exportDocx(model, { preservePageBreaks: true });
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const xml = await zip.file("word/document.xml")!.async("string");
    const paragraph = [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)]
      .map((m) => m[0])
      .find((p) => p.includes("Part I"))!;
    expect(paragraph).toContain('w:color w:val="FFFFFF"');
    expect(paragraph).toContain('behindDoc="1"');
    expect(paragraph).toContain('<wp:positionV relativeFrom="paragraph">');
    expect(xml).toContain("Editable section title");
    expect(xml).toContain("Normal editable prose");
    expect(model.stats.ocrPages).toBe(0);
    expect(model.pages[0].overlays).toContain(background);
  });

  it("anchors an opaque rounded title to its editable line, leaving translucent curves as artwork", async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    const font = await pdf.embedFont(StandardFonts.HelveticaBold);
    const shape = "M 0 8 C 0 4 4 0 8 0 H 136 C 140 0 144 4 144 8 V 18 H 0 Z";
    for (const [text, y, opacity] of [
      ["First section", 680, 1],
      ["Other artwork", 620, 0.5],
    ] as const) {
      page.drawSvgPath(shape, { x: 42, y, color: rgb(0, 0, 0), opacity });
      page.drawText(text, {
        x: 48,
        y: y - 13,
        size: 11,
        color: rgb(1, 1, 1),
        font,
      });
    }
    page.drawText("The form fields remain editable.", { x: 42, y: 500 });
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "rounded-label.pdf"),
      undefined,
      { ocr: "off" }
    );
    expect(model.pages[0].overlays?.filter((i) => i.textBackgroundFor)).toEqual(
      [
        expect.objectContaining({
          x: 42,
          y: 112,
          width: 144,
          height: 18,
          lineAnchoredBackground: true,
        }),
      ]
    );
    const blob = await exportDocx(model, { preservePageBreaks: true });
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const xml = await zip.file("word/document.xml")!.async("string");
    const paragraph = [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/gu)]
      .map((m) => m[0])
      .find((p) => p.includes("First section"))!;
    expect(paragraph).toContain('w:color w:val="FFFFFF"');
    expect(paragraph).toContain('behindDoc="1"');
    expect(paragraph).toContain('<wp:positionV relativeFrom="line">');
    expect(xml).toContain("Other artwork");
    expect(xml).toContain("The form fields remain editable.");
  });

  it("detects visible form values missing from the PDF text layer", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage();
    page.drawText("Form document", { x: 50, y: 700, size: 12 });
    const field = pdf.getForm().createTextField("sample");
    field.setText("Visible form value");
    field.addToPage(page, { x: 50, y: 600, width: 200, height: 30 });
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "form.pdf"),
      [1],
      { ocr: "off", language: "eng" }
    );
    expect(model.issues).toContainEqual(
      expect.objectContaining({ code: "annotations", severity: "error" })
    );
    await expect(
      exportDocx(model, { preservePageBreaks: false })
    ).rejects.toThrow("完整讀取");
  });
  it.each([false, true])(
    "preserves only isolated text-field appearances beside native prose (overlap=%s)",
    async (overlap) => {
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([600, 800]);
      for (let row = 0; row < 4; row++)
        page.drawText(
          `Native editable paragraph ${row} with enough visible text to retain.`,
          { x: 50, y: 700 - row * 20, size: 12 }
        );
      const field = pdf.getForm().createTextField("small-note");
      field.setText("Field value");
      field.addToPage(page, {
        x: 50,
        y: overlap ? 690 : 550,
        width: 120,
        height: 24,
      });
      const model = await analyzePdf(
        new File([new Uint8Array(await pdf.save())], "native-field.pdf"),
        [1],
        { ocr: "off" }
      );
      expect(model.issues.some((issue) => issue.code === "annotations")).toBe(
        overlap
      );
      expect(model.stats.characters).toBeGreaterThan(200);
      if (!overlap) {
        expect(model.issues).toContainEqual(
          expect.objectContaining({
            code: "annotation-region",
            severity: "review",
          })
        );
        expect(model.pages[0].overlays).toContainEqual(
          expect.objectContaining({ overlay: true, width: 121, height: 25 })
        );
        const blob = await exportDocx(model, { preservePageBreaks: true });
        const zip = await JSZip.loadAsync(await blob.arrayBuffer());
        expect(await zip.file("word/document.xml")!.async("string")).toContain(
          "Native editable paragraph 3"
        );
        expect(
          Object.keys(zip.files).some(
            (name) => name.startsWith("word/media/") && !zip.files[name].dir
          )
        ).toBe(true);
      }
    }
  );
  it("rejects oversize input, invalid ranges and already cancelled work", async () => {
    const file = new File(["input"], "large.pdf");
    Object.defineProperty(file, "size", { value: DOCX_LIMITS.fileBytes + 1 });
    const read = vi.spyOn(file, "arrayBuffer");
    await expect(
      analyzePdf(file, [1], { ocr: "off", language: "eng" })
    ).rejects.toThrow("32 MB");
    expect(read).not.toHaveBeenCalled();
    await expect(
      analyzePdf(await makeDocument(), [], { ocr: "off", language: "eng" })
    ).rejects.toThrow("沒有可分析");
    await expect(
      analyzePdf(await makeDocument(), [3], { ocr: "off", language: "eng" })
    ).rejects.toThrow("超出");
    const controller = new AbortController();
    controller.abort();
    await expect(
      analyzePdf(file, [1], {
        ocr: "off",
        language: "eng",
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it("scans every page of a document beyond the old fifty-page selection limit", async () => {
    const pdf = await PDFDocument.create();
    for (let number = 1; number <= 51; number++)
      pdf
        .addPage()
        .drawText(`Document content ${number}`, { x: 50, y: 700, size: 12 });
    const model = await analyzePdf(
      new File([new Uint8Array(await pdf.save())], "whole.pdf")
    );
    expect(model.pages.map((page) => page.number)).toEqual(
      Array.from({ length: 51 }, (_, index) => index + 1)
    );
    expect(model.stats).toMatchObject({ pages: 51, ocrPages: 0 });
    expect(model.issues.filter((issue) => issue.severity === "error")).toEqual(
      []
    );
    const blob = await exportDocx(model, { preservePageBreaks: true });
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).toContain("Document content 51");
    expect(xml.match(/<w:sectPr>/gu)).toHaveLength(51);
  });
  it("can cancel between pages before layout starts", async () => {
    const controller = new AbortController();
    await expect(
      analyzePdf(await makeDocument(), [1, 2], {
        ocr: "off",
        language: "eng",
        signal: controller.signal,
        onProgress: (progress) => {
          if (progress.stage === "read" && progress.page === 2)
            controller.abort();
        },
      })
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("native artwork and paint order regressions", () => {
  it("distinguishes invisible search text from visible text after graphics-state restore", async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([595, 842]);
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    page.pushOperators(
      pushGraphicsState(),
      setTextRenderingMode(TextRenderingMode.Invisible)
    );
    page.drawText("Searchable scan text", { x: 50, y: 700, size: 12, font });
    page.pushOperators(popGraphicsState());
    page.drawText("Visible body text", { x: 50, y: 650, size: 12, font });
    const task = await openPdf(
      new File([new Uint8Array(await pdf.save())], "searchable.pdf")
    );
    try {
      const { raw } = await extractPage(await (await task.promise).getPage(1));
      expect(
        raw.spans.find((s) => s.text === "Searchable scan text")
      ).toMatchObject({ invisible: true, hidden: true });
      expect(
        raw.spans.find((s) => s.text === "Visible body text")?.hidden
      ).toBeFalsy();
    } finally {
      await task.destroy();
    }
  });
  it("recognizes thick filled grid strokes as center lines and keeps cells editable", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([595, 842]);
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    for (const y of [500, 550, 600])
      page.drawRectangle({
        x: 50,
        y: y - 0.96,
        width: 400,
        height: 1.92,
        color: rgb(0, 0, 0),
      });
    for (const x of [50, 250, 450])
      page.drawRectangle({
        x: x - 0.96,
        y: 500,
        width: 1.92,
        height: 100,
        color: rgb(0, 0, 0),
      });
    for (const [text, x, y] of [
      ["A", 60, 570],
      ["B", 260, 570],
      ["C", 60, 520],
      ["D", 260, 520],
    ] as const)
      page.drawText(text, { x, y, size: 12, font });
    const doc = await openPdf(
      new File([new Uint8Array(await pdf.save())], "anonymous.pdf")
    );
    try {
      const { raw } = await extractPage(await (await doc.promise).getPage(1));
      expect(raw.rules).toHaveLength(6);
      const model = (
        await import("../features/pdf2docx/lib/layout")
      ).analyzeLayout([raw]);
      expect(model.stats.tables).toBe(1);
      expect(model.issues.some((issue) => issue.code === "coverage")).toBe(
        false
      );
    } finally {
      await doc.destroy();
    }
  });
  it("omits a hidden template heading covered by a later opaque rectangle", async () => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([595, 842]);
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    page.drawText("Old template", { x: 60, y: 740, size: 12, font });
    page.drawRectangle({
      x: 50,
      y: 730,
      width: 300,
      height: 40,
      color: rgb(0, 0.2, 0.7),
    });
    page.drawText("Visible title", {
      x: 60,
      y: 740,
      size: 12,
      font,
      color: rgb(1, 1, 1),
    });
    page.drawText("Transparent cover", { x: 60, y: 640, size: 12, font });
    page.drawRectangle({
      x: 50,
      y: 630,
      width: 300,
      height: 40,
      color: rgb(1, 1, 1),
      opacity: 0.5,
    });
    const doc = await openPdf(
      new File([new Uint8Array(await pdf.save())], "anonymous.pdf")
    );
    try {
      const { raw } = await extractPage(await (await doc.promise).getPage(1));
      expect(
        raw.spans.find((span) => span.text === "Old template")?.hidden
      ).toBe(true);
      expect(
        raw.spans.find((span) => span.text === "Visible title")?.hidden
      ).toBeFalsy();
      expect(
        raw.spans.find((span) => span.text === "Transparent cover")?.hidden
      ).toBeFalsy();
    } finally {
      await doc.destroy();
    }
  });
});

it("renders isolated vector decorations with a transparent background", async () => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([595, 842]);
  page.drawRectangle({
    x: 0,
    y: 0,
    width: 595,
    height: 842,
    color: rgb(1, 1, 1),
  });
  page.drawRectangle({
    x: 50,
    y: 700,
    width: 400,
    height: 30,
    color: rgb(0.2, 0.5, 0.8),
  });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "art.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1),
      { raw, imageBoxes } = await extractPage(source);
    await (
      await import("../features/pdf2docx/lib/extractPage")
    ).captureFigures(source, raw, imageBoxes);
    expect(raw.figures).toHaveLength(1);
    const im = await loadImage(raw.figures[0].data);
    const canvas = createCanvas(im.width, im.height),
      ctx = canvas.getContext("2d");
    ctx.drawImage(im, 0, 0);
    expect(ctx.getImageData(10, 10, 1, 1).data[2]).toBeGreaterThan(100);
  } finally {
    await task.destroy();
  }
});

it("keeps large photographs and vector bars together without rasterizing native body text", async () => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([595, 842]);
  const font = await pdf.embedFont(StandardFonts.Helvetica),
    c = createCanvas(20, 20),
    ctx = c.getContext("2d");
  ctx.fillStyle = "red";
  ctx.fillRect(0, 0, 20, 20);
  const image = await pdf.embedPng(c.toBuffer("image/png"));
  page.drawImage(image, { x: 0, y: 0, width: 595, height: 800 });
  page.drawRectangle({
    x: 0,
    y: 760,
    width: 595,
    height: 40,
    color: rgb(0, 0, 1),
  });
  page.drawText("Editable title", {
    x: 40,
    y: 770,
    font,
    size: 18,
    color: rgb(1, 1, 1),
  });
  page.drawText("1", { x: 550, y: 20, font, size: 12 });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "illustrated.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1),
      { raw, imageBoxes } = await extractPage(source);
    await (
      await import("../features/pdf2docx/lib/extractPage")
    ).captureFigures(source, raw, imageBoxes);
    expect(raw.figures).toHaveLength(2);
    expect(raw.figures[1].inFooter).toBe(true);
    expect(raw.figures[0].format).toBe("jpg");
    expect([...raw.figures[0].data.slice(0, 2)]).toEqual([255, 216]);
    const im = await loadImage(raw.figures[0].data),
      pixels = createCanvas(im.width, im.height),
      pc = pixels.getContext("2d");
    pc.drawImage(im, 0, 0);
    expect(pc.getImageData(10, 10, 1, 1).data[2]).toBeGreaterThan(200);
    expect(pc.getImageData(10, im.height - 20, 1, 1).data[0]).toBeGreaterThan(
      200
    );
    const model = (
      await import("../features/pdf2docx/lib/layout")
    ).analyzeLayout([raw]);
    const zip = await JSZip.loadAsync(
      await (
        await exportDocx(model, { preservePageBreaks: true })
      ).arrayBuffer()
    );
    const document = await zip.file("word/document.xml")!.async("string");
    expect(document).toContain("Editable title");
    expect(document).not.toContain("txbxContent");
    const footer = await zip.file("word/footer1.xml")!.async("string");
    expect(footer).toContain("<wp:anchor");
    expect(footer).toContain("PAGE");
  } finally {
    await task.destroy();
  }
});

it("flags unassigned Unicode from a broken text mapping for automatic OCR", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 400]).drawText("Mapped text");
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "mapping.pdf")
  );
  try {
    const page = await (await task.promise).getPage(1);
    const content = await page.getTextContent();
    const item = content.items.find((item) => "str" in item);
    if (!item || !("str" in item)) throw new Error("Missing fixture text");
    item.str = "文字\u0d49內容";
    vi.spyOn(page, "getTextContent").mockResolvedValue(content);
    const { raw } = await extractPage(page);
    expect(raw.issues.some((issue) => issue.code === "encoding")).toBe(true);
  } finally {
    await task.destroy();
  }
});

it("does not duplicate a photograph already covered by an OCR region", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 400]);
  const canvas = createCanvas(40, 40);
  canvas.getContext("2d").fillRect(0, 0, 40, 40);
  page.drawImage(await pdf.embedPng(canvas.toBuffer("image/png")), {
    x: 100,
    y: 100,
    width: 40,
    height: 40,
  });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "retained.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1);
    const { raw, imageBoxes } = await extractPage(source);
    raw.source = "ocr";
    raw.figures.push({
      id: "retained",
      x: 90,
      y: 250,
      width: 60,
      height: 60,
      role: "scan-region",
      data: new Uint8Array(canvas.toBuffer("image/png")),
    });
    await captureFigures(source, raw, imageBoxes);
    expect(raw.figures.map((f) => f.id)).toEqual(["retained"]);
  } finally {
    await task.destroy();
  }
});

it("does not discard a retained OCR region when merging its edge image exceeds the background cutoff", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 400]);
  const bitmap = createCanvas(40, 40);
  bitmap.getContext("2d").fillRect(0, 0, 40, 40);
  page.drawImage(await pdf.embedPng(bitmap.toBuffer("image/png")), {
    x: 20,
    y: 100,
    width: 40,
    height: 40,
  });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "edge-image.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1);
    const { raw, imageBoxes } = await extractPage(source);
    raw.source = "ocr";
    raw.figures.push({
      id: "large-crop",
      x: 40,
      y: 0,
      width: 260,
      height: 400,
      role: "scan-region",
      data: new Uint8Array(bitmap.toBuffer("image/png")),
    });
    await captureFigures(source, raw, imageBoxes);
    expect(raw.figures).toHaveLength(1);
    expect(raw.figures[0]).toMatchObject({
      x: 20,
      y: 0,
      width: 280,
      height: 400,
      role: "scan-region",
    });
  } finally {
    await task.destroy();
  }
});

it("retains local bitmap lettering once and merges a partially overlapping OCR crop", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 400]);
  const canvas = createCanvas(100, 40);
  const context = canvas.getContext("2d");
  context.fillStyle = "#0066ff";
  context.fillRect(0, 0, 100, 40);
  const bitmap = await pdf.embedPng(canvas.toBuffer("image/png"));
  page.drawImage(bitmap, { x: 30, y: 300, width: 100, height: 40 });
  page.drawText("Logo lettering", { x: 35, y: 315, size: 10 });
  page.drawImage(bitmap, { x: 30, y: 180, width: 100, height: 40 });
  page.drawText("Callout lettering", { x: 35, y: 195, size: 10 });
  page.drawText("Editable body", { x: 30, y: 120, size: 12 });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "local-lettering.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1);
    const { raw, imageBoxes } = await extractPage(source);
    raw.source = "ocr";
    raw.figures.push({
      id: "partial-callout",
      x: 90,
      y: 175,
      width: 80,
      height: 30,
      role: "scan-region",
      data: new Uint8Array(canvas.toBuffer("image/png")),
    });
    await captureFigures(source, raw, imageBoxes);
    expect(raw.spans.filter((s) => !s.rasterized).map((s) => s.text)).toEqual([
      "Editable body",
    ]);
    expect(raw.figures).toHaveLength(2);
    expect(
      raw.figures.every((f) => f.role === "scan-region" && !f.overlay)
    ).toBe(true);
    const callout = raw.figures.find((f) => f.y > 150)!;
    expect(callout.x).toBeLessThanOrEqual(30);
    expect(callout.x + callout.width).toBeGreaterThanOrEqual(170);
    expect(callout.y + callout.height).toBeGreaterThanOrEqual(220);
    const crop = await loadImage(callout.data!);
    const rendered = createCanvas(crop.width, crop.height);
    rendered.getContext("2d").drawImage(crop, 0, 0);
    // The portion outside the original OCR crop must survive the union.
    const pixel = rendered
      .getContext("2d")
      .getImageData(15, crop.height - 9, 1, 1).data;
    expect(Array.from(pixel)).toEqual([0, 102, 255, 255]);
  } finally {
    await task.destroy();
  }
});

it("keeps chart axes and numeric labels together while body text and cell grids remain editable", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  page.drawText("Editable chart introduction", { x: 50, y: 730, size: 14 });
  const mask = createCanvas(20, 20);
  mask.getContext("2d").fillRect(0, 0, 20, 20);
  // A shadow bitmap protrudes 8 pt below the frame, while 92% remains inside.
  page.drawImage(await pdf.embedPng(mask.toBuffer("image/png")), {
    x: 110,
    y: 392,
    width: 100,
    height: 100,
  });
  page.drawRectangle({
    x: 50,
    y: 400,
    width: 400,
    height: 210,
    borderColor: rgb(0.5, 0.5, 0.5),
    borderWidth: 0.8,
  });
  for (const [i, text] of ["120", "240", "360"].entries()) {
    page.drawText(text, { x: 60, y: 440 + i * 50, size: 12 });
    page.drawRectangle({
      x: 110,
      y: 435 + i * 50,
      width: 100 + i * 70,
      height: 25,
      color: rgb(0.1, 0.4, 0.8),
    });
  }
  page.drawText("Editable chart conclusion", { x: 50, y: 360, size: 14 });
  for (const x of [50, 200, 350])
    page.drawLine({ start: { x, y: 100 }, end: { x, y: 250 }, thickness: 0.8 });
  for (const y of [100, 175, 250])
    page.drawLine({ start: { x: 50, y }, end: { x: 350, y }, thickness: 0.8 });
  for (const [text, x, y] of [
    ["123", 60, 215],
    ["456", 210, 215],
    ["789", 60, 140],
    ["012", 210, 140],
  ] as const)
    page.drawText(text, { x, y, size: 12 });
  const model = await analyzePdf(
    new File([new Uint8Array(await pdf.save())], "chart.pdf")
  );
  expect(model.stats.tables).toBe(1);
  const charts = model.pages[0].groups
    .flatMap((g) => g.columns.flat())
    .filter((b) => b.kind === "image" && b.role === "graphic-region");
  expect(charts).toHaveLength(1);
  expect(charts[0].height).toBeGreaterThanOrEqual(218);
  expect(model.pages[0].overlays ?? []).toHaveLength(0);
  const zip = await JSZip.loadAsync(
    await (await exportDocx(model, { preservePageBreaks: true })).arrayBuffer()
  );
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml).toContain("Editable chart introduction");
  expect(xml).toContain("Editable chart conclusion");
  expect(xml).toContain(">123</w:t>");
  expect(xml).not.toContain(">120</w:t>");
  expect(xml).not.toContain(">240</w:t>");
  expect(xml).not.toContain(">360</w:t>");
});

it("captures an unreadable cell from source pixels while exporting the surrounding native table", async () => {
  const pdf = await PDFDocument.create();
  const sheet = pdf.addPage([600, 800]);
  for (const x of [40, 200, 420])
    sheet.drawLine({ start: { x, y: 500 }, end: { x, y: 600 }, thickness: 1 });
  for (const y of [500, 550, 600])
    sheet.drawLine({ start: { x: 40, y }, end: { x: 420, y }, thickness: 1 });
  sheet.drawText("Visible source glyphs", { x: 50, y: 570, size: 12 });
  sheet.drawText("Native neighboring cell", { x: 210, y: 570, size: 12 });
  sheet.drawText("Native lower cell", { x: 50, y: 520, size: 12 });
  sheet.drawText("Another native cell", { x: 210, y: 520, size: 12 });
  sheet.drawText(
    "Body text outside the table remains editable and is not sent through OCR.",
    { x: 40, y: 450, size: 12 }
  );
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "cell-mapping.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1);
    const content = await source.getTextContent();
    const item = content.items.find(
      (i) => "str" in i && i.str === "Visible source glyphs"
    );
    if (!item || !("str" in item)) throw new Error("Missing fixture text");
    item.str = "Unmapped \uFFFD";
    vi.spyOn(source, "getTextContent").mockResolvedValue(content);
    const { raw, imageBoxes } = await extractPage(source);
    expect(raw.issues.some((i) => i.code === "encoding")).toBe(false);
    expect(
      raw.issues.some(
        (i) => i.code === "encoding-region" && i.severity === "review"
      )
    ).toBe(true);
    expect(
      raw.spans.find((s) => s.text === "Unmapped \uFFFD")?.rasterized
    ).toBe(true);
    await captureFigures(source, raw, imageBoxes);
    expect(raw.figures).toHaveLength(1);
    const figure = raw.figures[0];
    expect(figure).toMatchObject({
      x: 40,
      y: 200,
      width: 160,
      height: 50,
      overlay: true,
    });
    const decoded = await loadImage(figure.data);
    const canvas = createCanvas(decoded.width, decoded.height);
    const context = canvas.getContext("2d");
    context.drawImage(decoded, 0, 0);
    const scale = canvas.width / figure.width;
    // Read the inner ink, excluding the grid: missing mappings must not become blank crops.
    const pixels = context.getImageData(
      5 * scale,
      5 * scale,
      150 * scale,
      40 * scale
    ).data;
    let ink = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (pixels[i] < 100 && pixels[i + 1] < 100 && pixels[i + 2] < 100) ink++;
    expect(ink).toBeGreaterThan(100);
    const { analyzeLayout } = await import("../features/pdf2docx/lib/layout");
    const model = analyzeLayout([raw]);
    expect(model.stats.tables).toBe(1);
    const zip = await JSZip.loadAsync(
      await (
        await exportDocx(model, { preservePageBreaks: true })
      ).arrayBuffer()
    );
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).toContain("Native neighboring cell");
    expect(xml).toContain("Body text outside");
    expect(xml).not.toContain("Unmapped");
    expect(xml).not.toContain("\uFFFD");
  } finally {
    await task.destroy();
  }
});

it.each([false, true])(
  "keeps dense map outlines as artwork and independent grid subpaths editable (closed=%s)",
  async (closed) => {
    const pdf = await PDFDocument.create();
    const sheet = pdf.addPage([400, 500]);
    const coastline = [moveTo(30, 300)];
    for (let i = 1; i <= DOCX_LIMITS.rulesPerPage + 10; i++)
      coastline.push(lineTo(30 + i * 0.1, 300 + (i % 2) * 0.5));
    coastline.push(lineTo(230, 380), lineTo(30, 380));
    if (closed) coastline.push(closePath());
    // A single paint contains the map and a real table; filtering the whole
    // operator would silently discard these independent grid subpaths.
    sheet.pushOperators(
      ...coastline,
      rectangle(30, 80, 200, 100),
      moveTo(130, 80),
      lineTo(130, 180),
      moveTo(30, 130),
      lineTo(230, 130),
      stroke()
    );
    for (const [text, x, y] of [
      ["A", 40, 150],
      ["B", 140, 150],
      ["C", 40, 100],
      ["D", 140, 100],
    ] as const)
      sheet.drawText(text, { x, y, size: 12 });
    sheet.drawText("Editable map caption", { x: 30, y: 270, size: 12 });
    const task = await openPdf(
      new File([new Uint8Array(await pdf.save())], "coastline.pdf")
    );
    try {
      const source = await (await task.promise).getPage(1);
      const { raw, imageBoxes } = await extractPage(source);
      expect(raw.rules.length).toBeLessThan(12);
      expect(raw.spans.every((span) => !span.rasterized)).toBe(true);
      await captureFigures(source, raw, imageBoxes);
      expect(raw.figures.length).toBeGreaterThan(0);
      const figure = raw.figures[0];
      const picture = await loadImage(figure.data!);
      const canvas = createCanvas(picture.width, picture.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(picture, 0, 0);
      const pixels = ctx.getImageData(0, 0, picture.width, picture.height).data;
      let ink = 0;
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i + 3] > 0 && pixels[i] < 100) ink++;
      expect(ink).toBeGreaterThan(100);
      const { analyzeLayout } = await import("../features/pdf2docx/lib/layout");
      const model = analyzeLayout([raw]);
      expect(model.stats.tables).toBe(1);
      expect(model.stats.ocrPages).toBe(0);
      const zip = await JSZip.loadAsync(
        await (
          await exportDocx(model, { preservePageBreaks: true })
        ).arrayBuffer()
      );
      const xml = await zip.file("word/document.xml")!.async("string");
      for (const text of ["A", "B", "C", "D", "Editable map caption"])
        expect(xml).toContain(`>${text}</w:t>`);
    } finally {
      await task.destroy();
    }
  }
);

it("still rejects more than the supported number of independent table rules", async () => {
  const pdf = await PDFDocument.create();
  const sheet = pdf.addPage([400, 500]);
  for (let i = 0; i <= DOCX_LIMITS.rulesPerPage; i++)
    sheet.drawLine({
      start: { x: 30, y: 20 + i * 0.1 },
      end: { x: 300, y: 20 + i * 0.1 },
      thickness: 0.05,
    });
  const task = await openPdf(
    new File([new Uint8Array(await pdf.save())], "many-rules.pdf")
  );
  try {
    const source = await (await task.promise).getPage(1);
    await expect(extractPage(source)).rejects.toThrow("線條過多");
  } finally {
    await task.destroy();
  }
});

it("retains a visibly painted soft hyphen through extraction and editable DOCX export", async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 300]);
  page.drawText("A visibly hyphenated para\u00ad", {
    x: 30,
    y: 240,
    font,
    size: 12,
    color: rgb(0, 0.5, 0),
  });
  page.drawText("graph continues on the next line.", {
    x: 30,
    y: 225,
    font,
    size: 12,
    color: rgb(0, 0.5, 0),
  });
  const file = new File(
    [new Uint8Array(await pdf.save())],
    "painted-hyphen.pdf"
  );
  const task = await openPdf(file);
  try {
    const source = await (await task.promise).getPage(1);
    const { raw } = await extractPage(source);
    const line = raw.spans.find((s) => s.text.startsWith("A visibly"));
    expect(line?.text).toBe("A visibly hyphenated para-");
    expect(line?.width).toBeCloseTo(
      // drawText emits a single unkerned Tj; measure the painted advances.
      Array.from("A visibly hyphenated para-").reduce(
        (sum, char) => sum + font.widthOfTextAtSize(char, 12),
        0
      ),
      2
    );
    expect(line?.color).toBe("008000");
  } finally {
    await task.destroy();
  }
  const model = await analyzePdf(file);
  expect(model.stats.ocrPages).toBe(0);
  const blob = await exportDocx(model, { preservePageBreaks: true });
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml).toContain("A visibly hyphenated para-");
  expect(xml).toContain("graph continues on the next line.");
  expect(xml).not.toContain("<w:drawing");
});

it.each([0, 180, -180, 179.9, -179.9])(
  "keeps the source bounds of near-horizontal text at %s degrees",
  async (angle) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 300]);
    const text = "INVERTED",
      size = 16;
    // drawText emits an unkerned Tj string; sum the actual glyph advances.
    const width = [...text].reduce(
      (total, char) => total + font.widthOfTextAtSize(char, size),
      0
    );
    page.drawText(text, { x: 260, y: 150, size, font, rotate: degrees(angle) });
    const task = await openPdf(
      new File([new Uint8Array(await pdf.save())], "inverted.pdf")
    );
    try {
      const source = await (await task.promise).getPage(1);
      const content = await source.getTextContent();
      const item = content.items.find((entry) => "str" in entry)!;
      const ascent =
        content.styles[(item as { fontName: string }).fontName].ascent;
      const { raw } = await extractPage(source);
      expect(raw.spans).toHaveLength(1);
      const span = raw.spans[0];
      expect(span.text).toBe(text);
      expect(span.baseline).toBeCloseTo(150, 2);
      expect(span.size).toBeCloseTo(size, 2);
      expect(Math.abs(span.width - width)).toBeLessThan(0.04);
      expect(Math.abs(span.height - size)).toBeLessThan(0.2);
      expect(Math.abs(span.x - (angle ? 260 - width : 260))).toBeLessThan(0.04);
      if (angle) {
        // Inversion exchanges the ascender/descender sides of the baseline.
        // Near-180 rotations add at most width * sin(0.1 degrees).
        expect(Math.abs(span.y - (150 - size * (1 - ascent)))).toBeLessThan(
          0.2
        );
        expect(span.x + span.width).toBeLessThan(260.04);
        expect(raw.issues).toContainEqual(
          expect.objectContaining({ code: "text-direction" })
        );
      } else {
        expect(span.y).toBeLessThan(150);
        expect(
          raw.issues.some((issue) => issue.code === "text-direction")
        ).toBe(false);
      }
    } finally {
      await task.destroy();
    }
  }
);

it("preserves oblique line reading order when a longer line has a higher bounding box", async () => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([500, 700]);
  const texts = [
    "First short.",
    "Second significantly longer sentence.",
    "Third short.",
  ];
  texts.forEach((text, index) =>
    page.drawText(text, {
      x: 50 + index * 10,
      y: 600 - index * 20 * Math.cos(Math.PI / 6),
      size: 12,
      rotate: degrees(30),
    })
  );
  const model = await analyzePdf(
    new File([new Uint8Array(await pdf.save())], "oblique.pdf"),
    [1],
    { ocr: "off", language: "eng" }
  );
  const body = model.pages[0].groups
    .flatMap((group) => group.columns.flat())
    .filter((block) => block.kind === "paragraph")
    .map(paragraphText)
    .join(" ");
  expect(body.replace(/\s/gu, "")).toBe(texts.join("").replace(/\s/gu, ""));
  expect(model.stats.images).toBe(0);
  const zip = await JSZip.loadAsync(
    await (await exportDocx(model, { preservePageBreaks: true })).arrayBuffer()
  );
  const xml = await zip.file("word/document.xml")!.async("string");
  expect(xml.indexOf(texts[0])).toBeLessThan(xml.indexOf(texts[1]));
  expect(xml.indexOf(texts[1])).toBeLessThan(xml.indexOf(texts[2]));
  expect(xml).not.toContain("<w:drawing");
});

it.each([
  ["HelveticaNeueLTStd-Bd", true],
  ["HelveticaNeueLTStd-BlkCn", true],
  ["HelveticaNeueLTStd-Blk", true],
  ["HelveticaNeueLTStd-BdIt", true],
  ["Example-BdCond", true],
  ["Example-Bold", true],
  ["HelveticaNeueLTStd-Roman", false],
  ["HelveticaNeueLTStd-BdOu", false],
  ["AbdulSans-Regular", false],
  ["Example-BdCaption", false],
])(
  "retains native weight for %s without changing text or geometry",
  async (name, bold) => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf
      .addPage([300, 400])
      .drawText("Caption", { x: 30, y: 350, size: 14, font });
    const task = await openPdf(
      new File([new Uint8Array(await pdf.save())], "weight.pdf")
    );
    try {
      const page = await (await task.promise).getPage(1);
      await page.getOperatorList();
      const content = await page.getTextContent();
      const item = content.items.find((i) => "str" in i && i.str === "Caption");
      if (!item || !("str" in item)) throw new Error("Missing source text");
      const metadata = page.commonObjs.get(item.fontName);
      vi.spyOn(metadata, "name", "get").mockReturnValue(name);
      const { raw } = await extractPage(page);
      const span = raw.spans.find((s) => s.text === "Caption")!;
      expect(span).toMatchObject({
        text: "Caption",
        font: name,
        bold,
        x: 30,
        size: 14,
        baseline: 50,
      });
      expect(span.width).toBeCloseTo(item.width, 4);
      const { analyzeLayout } = await import("../features/pdf2docx/lib/layout");
      const blob = await exportDocx(analyzeLayout([raw]), {
        preservePageBreaks: true,
      });
      const zip = await JSZip.loadAsync(await blob.arrayBuffer());
      const xml = await zip.file("word/document.xml")!.async("string");
      const run = [...xml.matchAll(/<w:r>[\s\S]*?<\/w:r>/gu)].find(([r]) =>
        r.includes(">Caption</w:t>")
      )?.[0];
      expect(run).toBeDefined();
      expect(run!.includes("<w:b/>")).toBe(bold);
      expect(xml).not.toContain("<w:drawing");
    } finally {
      await task.destroy();
    }
  }
);

it.each([
  ["HelveticaNeueLTStd-It", true],
  ["HelveticaNeueLTStd-BdIt", true],
  ["Example-BlkCnIt", true],
  ["Example-Obl", true],
  ["Example-CnIt", true],
  ["Example-Italic", true],
  ["HelveticaNeueLTStd-Roman", false],
  ["Habit-Regular", false],
  ["Example-ItCaption", false],
  ["HelveticaNeueLTStd-BdOu", false],
])(
  "retains native italic for %s without changing text or geometry",
  async (name, italic) => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf
      .addPage([300, 400])
      .drawText("Caption", { x: 30, y: 350, size: 14, font });
    const task = await openPdf(
      new File([new Uint8Array(await pdf.save())], "italic.pdf")
    );
    try {
      const page = await (await task.promise).getPage(1);
      await page.getOperatorList();
      const content = await page.getTextContent();
      const item = content.items.find((i) => "str" in i && i.str === "Caption");
      if (!item || !("str" in item)) throw new Error("Missing source text");
      const metadata = page.commonObjs.get(item.fontName);
      vi.spyOn(metadata, "name", "get").mockReturnValue(name);
      const { raw } = await extractPage(page);
      const span = raw.spans.find((s) => s.text === "Caption")!;
      expect(span).toMatchObject({
        text: "Caption",
        font: name,
        italic,
        x: 30,
        size: 14,
        baseline: 50,
      });
      expect(span.rotation).toBeUndefined();
      expect(span.oblique).toBeUndefined();
      expect(span.width).toBeCloseTo(item.width, 4);
      const { analyzeLayout } = await import("../features/pdf2docx/lib/layout");
      const blob = await exportDocx(analyzeLayout([raw]), {
        preservePageBreaks: true,
      });
      const zip = await JSZip.loadAsync(await blob.arrayBuffer());
      const xml = await zip.file("word/document.xml")!.async("string");
      const run = [...xml.matchAll(/<w:r>[\s\S]*?<\/w:r>/gu)].find(([r]) =>
        r.includes(">Caption</w:t>")
      )?.[0];
      expect(run).toBeDefined();
      expect(run!.includes("<w:i/>")).toBe(italic);
      expect(xml).not.toContain("<w:drawing");
    } finally {
      await task.destroy();
    }
  }
);

it.each([
  "pink",
  "blue",
  "same-ink",
  "matching-color",
  "thin",
  "below-baseline",
  "offset",
  "too-wide",
  "stroke",
])(
  "preserves baseline color bands without confusing %s with an underline",
  async (kind) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([300, 300]);
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const text = "ABCdefghij",
      width = font.widthOfTextAtSize(text, 10);
    const color =
      kind === "blue"
        ? rgb(0.2, 0.4, 1)
        : kind === "same-ink"
          ? rgb(0, 0, 0)
          : rgb(1, 0.8, 0.8);
    const height = kind === "thin" ? 0.5 : 2;
    const x = kind === "offset" ? 48 : 50;
    const y = 100 - height - (kind === "below-baseline" ? 1.5 : 0);
    if (kind === "stroke")
      page.drawLine({
        start: { x: 50, y: 99 },
        end: { x: 50 + width, y: 99 },
        thickness: 2,
        color,
      });
    else
      page.drawRectangle({
        x,
        y,
        width: width + (kind === "too-wide" ? 3 : 0),
        height,
        color,
        borderWidth: 0,
      });
    page.drawText(text, {
      x: 50,
      y: 100,
      size: 10,
      font,
      color: kind === "matching-color" ? color : rgb(0, 0, 0),
    });
    const task = await openPdf(
      new File([new Uint8Array(await pdf.save())], "band.pdf")
    );
    try {
      const source = await (await task.promise).getPage(1);
      const { raw, imageBoxes } = await extractPage(source);
      const band = ["pink", "blue"].includes(kind);
      expect(raw.rules.length === 0).toBe(band);
      const label = raw.spans.find((s) => s.text === text)!;
      expect(label).toMatchObject({ x: 50, baseline: 200, size: 10 });
      expect(label.width).toBeCloseTo(width);
      if (band) {
        expect(raw.fills).toHaveLength(1);
        expect(raw.fills![0]).toMatchObject({
          y: 200,
          height: 2,
          color: kind === "pink" ? "FFCCCC" : "3366FF",
        });
        await captureFigures(source, raw, imageBoxes);
        expect(raw.figures).toHaveLength(1);
        const figure = raw.figures[0];
        expect(figure.height).toBeLessThan(10);
        const decoded = await loadImage(figure.data),
          canvas = createCanvas(decoded.width, decoded.height);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(decoded, 0, 0);
        const pixel = Array.from(
          ctx.getImageData(
            Math.floor(canvas.width / 2),
            Math.floor(canvas.height / 2),
            1,
            1
          ).data
        );
        expect(pixel).toEqual(
          kind === "pink" ? [255, 204, 204, 255] : [51, 102, 255, 255]
        );
        const { analyzeLayout } =
          await import("../features/pdf2docx/lib/layout");
        const model = analyzeLayout([raw]);
        expect(model.stats.characters).toBe(10);
        const zip = await JSZip.loadAsync(
          await (
            await exportDocx(model, { preservePageBreaks: true })
          ).arrayBuffer()
        );
        const xml = await zip.file("word/document.xml")!.async("string");
        expect(xml).toContain(text);
        expect(xml).not.toContain("<w:u ");
      }
    } finally {
      await task.destroy();
    }
  }
);

it("keeps a dashed word underline and a painted hyphen when PDF.js joins text operations", async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 300]);
  const size = 12,
    y = 240;
  const prefix = "A visible ";
  const x = 30 + font.widthOfTextAtSize(prefix, size);
  page.drawText(prefix, { x: 30, y, font, size });
  page.drawLine({
    start: { x, y: y - 1.5 },
    end: { x: x + font.widthOfTextAtSize("exam-", size), y: y - 1.5 },
    color: rgb(0, 0.5, 0),
    thickness: 0.6,
    dashArray: [3, 2],
  });
  page.drawText("exam\u00ad", { x, y, font, size });
  page.drawText("ple continues here.", { x: 30, y: 225, font, size });
  const file = new File([new Uint8Array(await pdf.save())], "merged.pdf");
  const model = await analyzePdf(file);
  expect(model.stats.ocrPages).toBe(0);
  const blob = await exportDocx(model, { preservePageBreaks: true });
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file("word/document.xml")!.async("string");
  const runs = [...xml.matchAll(/<w:r>.*?<\/w:r>/gu)].map((m) => m[0]);
  expect(runs.find((r) => r.includes(">exam-</w:t>"))).toContain(
    '<w:u w:val="dash" w:color="008000"/>'
  );
  expect(runs.find((r) => r.includes(">A visible </w:t>"))).not.toContain(
    "<w:u "
  );
  expect(xml).toContain("ple continues here.");
  expect(xml).not.toContain("<w:drawing");
});

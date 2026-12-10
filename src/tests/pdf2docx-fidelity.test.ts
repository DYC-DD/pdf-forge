import { createRequire } from "node:module";

import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import JSZip from "jszip";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { exportDocx } from "../features/pdf2docx/lib/exportDocx";
import { figureRegions } from "../features/pdf2docx/lib/extractPage";
import { analyzeLayout } from "../features/pdf2docx/lib/layout";
import { detectPageSetups } from "../features/pdf2docx/lib/pageSetup";
import { buildLines, lineRuns } from "../features/pdf2docx/lib/paragraphs";
import {
  editableScanLines,
  retainUncertainScan,
} from "../features/pdf2docx/lib/scanFallback";
import { createScanFontMatcher } from "../features/pdf2docx/lib/scanFont";
import {
  hasOverprintedInk,
  normalizeScanPaper,
} from "../features/pdf2docx/lib/scanLayers";
import { normalizeOversizedScan } from "../features/pdf2docx/lib/scanPageSize";
import type { RawPage, TextSpan } from "../features/pdf2docx/types";

const span = (
  text: string,
  x: number,
  y: number,
  extra: Partial<TextSpan> = {}
): TextSpan => ({
  id: `${text}:${x}:${y}`,
  text,
  x,
  y,
  width: 180,
  height: 12,
  baseline: y + 10,
  size: 12,
  font: "Arial",
  bold: false,
  italic: false,
  source: "pdf",
  ...extra,
});
const page = (spans: TextSpan[]): RawPage => ({
  number: 1,
  width: 600,
  height: 800,
  spans,
  rules: [],
  figures: [],
  issues: [],
  source: "pdf",
});
const blocks = (raw: RawPage) =>
  analyzeLayout([raw]).pages[0].groups.flatMap((group) => group.columns.flat());

describe("mixed artwork and dense source page fidelity", () => {
  it("keeps a logo beside an editable table without stacking their heights", () => {
    const raw = page([
      span("A", 330, 55, { width: 10 }),
      span("B", 440, 55, { width: 10 }),
      span("C", 330, 75, { width: 10 }),
      span("D", 440, 75, { width: 10 }),
      span("Body below", 50, 120),
    ]);
    raw.figures = [
      {
        id: "logo",
        x: 40,
        y: 50,
        width: 190,
        height: 40,
        data: new Uint8Array(),
      },
    ];
    raw.rules = [
      ...[50, 70, 90].map((y) => ({ x1: 325, x2: 555, y1: y, y2: y })),
      ...[325, 435, 555].map((x) => ({ x1: x, x2: x, y1: 50, y2: 90 })),
    ];
    const model = analyzeLayout([raw]);
    expect(model.stats.tables).toBe(1);
    expect(model.stats.images).toBe(1);
    expect(model.pages[0].overlays?.map((f) => f.id)).toEqual(["logo"]);
    expect(blocks(raw).some((b) => b.kind === "image")).toBe(false);
    raw.spans.push(span("Intervening text", 240, 60, { width: 70 }));
    expect(analyzeLayout([raw]).pages[0].overlays).toHaveLength(0);
  });
  it("keeps aligned OCR crops and logos on one row despite form rules, without swallowing intervening text", () => {
    const raw = page([span("Body below", 50, 120)]);
    raw.figures = [
      {
        id: "logo",
        x: 40,
        y: 50,
        width: 190,
        height: 40,
        data: new Uint8Array(),
      },
      {
        id: "crop",
        x: 325,
        y: 49,
        width: 230,
        height: 39,
        data: new Uint8Array(),
        role: "scan-region",
      },
    ];
    raw.rules = [{ x1: 325, x2: 555, y1: 77, y2: 77, thickness: 0.5 }];
    const result = blocks(raw);
    expect(result.filter((b) => b.kind === "image-row")).toHaveLength(1);
    expect(result.some((b) => b.kind === "rule")).toBe(true);
    raw.spans.push(span("Field", 245, 60, { width: 60 }));
    expect(blocks(raw).some((b) => b.kind === "image-row")).toBe(false);
  });
  it("does not merge an edge stamp and a touching thin address strip into an opaque page-wide rectangle", () => {
    const boxes = [
      { x: 0, y: 390, width: 40, height: 120 },
      { x: 20, y: 405, width: 580, height: 14 },
    ];
    expect(figureRegions(boxes, 600, 800, true)).toEqual(boxes);
    // Contiguous rectangular tiles still need a single image.
    expect(
      figureRegions(
        [
          { x: 20, y: 30, width: 50, height: 50 },
          { x: 69, y: 30, width: 50, height: 50 },
        ],
        600,
        800,
        true
      )
    ).toHaveLength(1);
  });
  it("anchors marginal stamps without adding their height to body flow", () => {
    const raw = page([span("Body", 60, 60), span("Later", 60, 600)]);
    raw.figures.push({
      id: "edge-stamp",
      x: 560,
      y: 500,
      width: 40,
      height: 120,
      data: new Uint8Array(),
    });
    const result = analyzeLayout([raw]);
    expect(result.pages[0].overlays).toHaveLength(1);
    expect(blocks(raw).every((block) => block.kind === "paragraph")).toBe(true);
  });
  it("uses the next row's distance instead of accumulating guessed single-line leading", () => {
    const raw = page([
      span("One.", 50, 50),
      span("Two.", 50, 62),
      span("Three.", 50, 74),
    ]);
    const paragraphs = blocks(raw).filter(
      (block) => block.kind === "paragraph"
    );
    expect(paragraphs).toHaveLength(3);
    expect(
      paragraphs.slice(0, 2).map((paragraph) => paragraph.lineHeight)
    ).toEqual([12, 12]);
  });
  it("keeps form field pairs on shared rows instead of creating narrow Word columns", () => {
    const raw = page([
      span("A full width document header", 50, 30, { width: 500 }),
      span("Date", 50, 70, { width: 120 }),
      span("Reason", 350, 70, { width: 120 }),
      span("Name", 50, 82, { width: 480 }),
      span("Level", 50, 94, { width: 60 }),
      span("Area", 350, 94, { width: 120 }),
      span("Floor", 50, 106, { width: 60 }),
      span("Total", 350, 106, { width: 120 }),
      span("Address", 50, 118, { width: 480 }),
    ]);
    expect(
      analyzeLayout([raw]).pages[0].groups.map((group) => group.columns.length)
    ).toEqual([1]);
  });
  it("reserves bottom space for a centered continuation marker", () => {
    const raw = page([
      span("Dense body", 20, 20, { width: 540 }),
      span("Last body", 20, 760, { width: 540 }),
      span("Continued", 255, 781, { width: 90 }),
    ]);
    const model = analyzeLayout([raw]);
    expect(detectPageSetups(model.pages)[0].margins.bottom).toBeLessThanOrEqual(
      4
    );
  });
  it("preserves a narrow gutter on long rows once surrounding prose establishes columns", () => {
    const raw = page(
      [0, 1, 2, 3].flatMap((row) => [
        span("Left column entry", 30, 50 + row * 20, {
          width: row === 2 ? 270 : 240,
        }),
        span("Right column entry", 325, 50 + row * 20, { width: 245 }),
      ])
    );
    const groups = analyzeLayout([raw]).pages[0].groups;
    expect(groups).toHaveLength(1);
    expect(groups[0].columns).toHaveLength(2);
    expect(
      groups[0].columns[0]
        .filter((block) => block.kind === "paragraph")
        .flatMap((block) => block.runs)
        .every((run) => !run.text.includes("Right"))
    ).toBe(true);
  });
  it("preserves explicit spaces between Chinese source spans", () => {
    const line = buildLines([
      span("設計", 30, 50, { width: 24, spaceAfter: true }),
      span("公司", 58, 50, { width: 24 }),
    ])[0];
    expect(
      lineRuns(line)
        .map((run) => run.text)
        .join("")
    ).toBe("設計 公司");
  });
  it("keeps widely spaced long prose in independent reading columns", () => {
    const raw = page(
      [0, 1, 2].flatMap((row) => [
        span("Left column long chronological entry.", 30, 50 + row * 36, {
          width: 245,
        }),
        span("Right column long chronological entry.", 325, 50 + row * 36, {
          width: 245,
        }),
      ])
    );
    expect(
      analyzeLayout([raw]).pages[0].groups.some(
        (group) => group.columns.length === 2
      )
    ).toBe(true);
  });
  it("preserves Chinese list line boundaries when no Word numbering replaces the marker", async () => {
    const model = analyzeLayout([
      page([
        span("二、這是同一個條款的第一行", 50, 50, { width: 450 }),
        span("第二行內容", 74, 66, { width: 150 }),
      ]),
    ]);
    const zip = await JSZip.loadAsync(
      await (
        await exportDocx(model, { preservePageBreaks: true })
      ).arrayBuffer()
    );
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).toMatch(/<w:br\/><w:t[^>]*>第二行內容/);
  });
});

describe("scan region fidelity", () => {
  beforeAll(() => {
    // Ubuntu has no Arial. Load PDF.js's bundled fonts for the fixture and both
    // generic fallback probes so matching never depends on system fonts.
    const require = createRequire(import.meta.url);
    const fonts = [
      ["LiberationSans-Regular.ttf", "Arial"],
      ["FoxitSerif.pfb", "serif"],
      ["FoxitFixed.pfb", "monospace"],
    ].map(([file, family]) => {
      const font = GlobalFonts.registerFromPath(
        require.resolve(`pdfjs-dist/standard_fonts/${file}`),
        family
      );
      if (!font)
        throw new Error(`Unable to register scan fixture font: ${file}`);
      return font;
    });
    return () => {
      GlobalFonts.removeBatch(fonts);
    };
  });
  afterEach(() => vi.unstubAllGlobals());
  const fixture = () => {
    const canvas = createCanvas(600, 800),
      context = canvas.getContext("2d");
    context.fillStyle = "white";
    context.fillRect(0, 0, 600, 800);
    context.fillStyle = "black";
    context.fillRect(52, 52, 5, 5);
    context.fillRect(52, 102, 5, 5);
    const raw = page([
      span("Reliable row", 50, 50, { source: "ocr", confidence: 98 }),
      span("Uncertain guess", 50, 100, { source: "ocr", confidence: 48 }),
    ]);
    raw.source = "ocr";
    Object.assign(canvas, {
      toBlob: (callback: (blob: Blob) => void) =>
        callback(
          new Blob([new Uint8Array(canvas.toBuffer("image/jpeg"))], {
            type: "image/jpeg",
          })
        ),
    });
    return {
      canvas,
      context,
      raw,
      original: context.getImageData(0, 0, 600, 800),
    };
  };
  it("rejects low-confidence, colored, overlapping and grid-bound text for native replacement", () => {
    const { raw, original, context } = fixture();
    expect(
      editableScanLines(raw, original, 1)
        .flat()
        .map((span) => span.text)
    ).toEqual(["Reliable row"]);
    context.fillStyle = "#8899cc";
    context.fillRect(80, 50, 100, 12);
    expect(
      editableScanLines(raw, context.getImageData(0, 0, 600, 800), 1)
    ).toEqual([]);
    raw.rules = [{ x1: 50, x2: 230, y1: 62, y2: 62 }];
    expect(editableScanLines(raw, original, 1)).toEqual([]);
    raw.rules = [];
    raw.spans.push(
      span("Overlapping", 230, 55, {
        source: "ocr",
        confidence: 98,
        lineId: "other",
        baseline: 65,
      })
    );
    expect(editableScanLines(raw, original, 1)).toEqual([]);
  });
  it("retains uncertain ink and unrecognized artwork once, with reliable text still editable", async () => {
    const { raw, canvas, context } = fixture();
    vi.stubGlobal("document", { createElement: () => createCanvas(1, 1) });
    context.fillStyle = "white";
    context.fillRect(50, 50, 180, 12);
    context.font = "12px Arial";
    context.fillStyle = "black";
    context.fillText("Reliable row", 50, 60);
    const metrics = context.measureText("Reliable row");
    Object.assign(raw.spans[0], {
      width: metrics.width,
      y: 60 - metrics.actualBoundingBoxAscent,
      height:
        metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent,
    });
    const original = context.getImageData(0, 0, 600, 800);
    await retainUncertainScan(
      canvas as unknown as HTMLCanvasElement,
      original as unknown as ImageData,
      1,
      raw
    );
    expect(context.getImageData(53, 53, 1, 1).data[0]).toBe(255);
    expect(context.getImageData(53, 103, 1, 1).data[0]).toBe(0);
    expect(raw.spans.map((span) => span.rasterized)).toEqual([false, true]);
    const model = analyzeLayout([raw]);
    expect(model.stats.images).toBe(1);
    expect(model.issues.some((issue) => issue.severity === "error")).toBe(
      false
    );
    const zip = await JSZip.loadAsync(
      await (
        await exportDocx(model, { preservePageBreaks: true })
      ).arrayBuffer()
    );
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).toContain("Reliable row");
    expect(xml).not.toContain("Uncertain guess");
    expect(xml.match(/<wp:anchor /g)).toHaveLength(1);
    expect(xml).not.toContain("w:txbxContent");
  });
  it.each([
    "closed",
    "open",
    "missing line",
    "crossing seal",
    "continued",
  ] as const)(
    "checks each cell before replacing a %s scan grid",
    async (mode) => {
      const { canvas, context } = fixture();
      vi.stubGlobal("document", {
        createElement: () => {
          const crop = createCanvas(1, 1);
          return Object.assign(crop, {
            toBlob: (callback: (blob: Blob) => void) =>
              callback(new Blob([new Uint8Array(crop.toBuffer("image/png"))])),
          });
        },
      });
      context.fillStyle = "#e2f3d8";
      context.fillRect(0, 0, 600, 800);
      const paper = context.getImageData(
        0,
        0,
        600,
        800
      ) as unknown as ImageData;
      const raw = page([]);
      raw.source = "ocr";
      context.fillStyle = "black";
      for (const y of [100, 130, 160, 190]) {
        const x = y === 160 ? 210 : 90;
        context.fillRect(x, y, 390 - x, 1);
        raw.rules.push({ x1: x, x2: 390, y1: y, y2: y });
      }
      for (const x of [90, 210, 390]) {
        if (mode !== "open" || x !== 390) context.fillRect(x, 100, 1, 90);
        raw.rules.push({ x1: x, x2: x, y1: 100, y2: 190 });
      }
      // Short header divider, a vertically merged label, and an empty input.
      context.fillRect(300, 100, 1, 30);
      if (mode === "missing line") context.fillRect(90, 145, 120, 1);
      if (mode === "continued") {
        context.fillRect(90, 190, 1, 20);
        context.fillRect(390, 190, 1, 20);
      }
      context.fillStyle = "#990000";
      context.fillRect(130, 96, 8, mode === "crossing seal" ? 10 : 5);
      context.fillStyle = "black";
      for (const [text, x, y] of [
        ["Code", 110, 109],
        ["Rate", 224, 109],
        ["Item", 110, 150],
        ["Uncertain", 225, 140],
      ] as const) {
        context.fillRect(x, y, 23, 10);
        raw.spans.push(
          span(text, x, y, {
            width: 24,
            source: "ocr",
            confidence: text === "Uncertain" ? 20 : 98,
          })
        );
      }
      const original = context.getImageData(
        0,
        0,
        600,
        800
      ) as unknown as ImageData;
      const ink = context.getImageData(0, 0, 600, 800) as unknown as ImageData;
      normalizeScanPaper(ink, paper);
      await retainUncertainScan(
        canvas as unknown as HTMLCanvasElement,
        original,
        1,
        raw,
        undefined,
        "layered",
        { paper, ink }
      );
      const model = analyzeLayout([raw]);
      expect(model.stats.tables).toBe(mode === "closed" ? 1 : 0);
      if (mode !== "closed") return;
      expect(model.stats.characters).toBe(12);
      expect(model.stats.images).toBe(2);
      const zip = await JSZip.loadAsync(
        await (
          await exportDocx(model, { preservePageBreaks: true })
        ).arrayBuffer()
      );
      const xml = await zip.file("word/document.xml")!.async("string");
      expect(xml).toContain("<w:tbl>");
      expect(xml).toContain('w:gridSpan w:val="2"');
      expect(xml).toContain('w:vMerge w:val="restart"');
      expect(xml).toContain("Rate");
      expect(xml).not.toContain("Uncertain");
      expect(xml.match(/<wp:inline /g)).toHaveLength(1);
      expect(context.getImageData(115, 113, 1, 1).data[0]).toBe(226);
      expect(context.getImageData(131, 100, 1, 1).data[0]).toBe(153);
    }
  );
  it("keeps an entire row when OCR omitted ink at the end", () => {
    const { raw, context } = fixture();
    context.fillRect(250, 52, 10, 8);
    expect(
      editableScanLines(raw, context.getImageData(0, 0, 600, 800), 1)
    ).toEqual([]);
  });
  it.each([
    [60, 80, "#badfea"],
    [315, 620, "#f1bda8"],
    [115, 260, "#cccccc"],
  ] as const)(
    "restores the actual paper behind ink at %i,%i on %s",
    async (x, y, tint) => {
      const { raw, canvas, context } = fixture();
      const pixels = () =>
        context.getImageData(0, 0, 600, 800) as unknown as ImageData;
      context.fillStyle = "white";
      context.fillRect(0, 0, 600, 800);
      context.fillStyle = tint;
      context.fillRect(x + 12, y - 10, 90, 40);
      const paper = pixels();
      context.fillStyle = "black";
      context.fillRect(x + 20, y + 2, 12, 8);
      context.fillRect(x + 80, y + 2, 12, 8);
      const original = pixels(),
        ink = pixels();
      expect(hasOverprintedInk(original, paper, 1)).toBe(true);
      expect(hasOverprintedInk(original, original, 1)).toBe(false);
      raw.spans = [
        span("Field notes", x, y, { source: "ocr", confidence: 98 }),
      ];
      expect(editableScanLines(raw, original, 1, "layered")).toEqual([]);
      normalizeScanPaper(ink, paper);
      await retainUncertainScan(
        canvas as unknown as HTMLCanvasElement,
        original,
        1,
        raw,
        undefined,
        "layered",
        { paper, ink }
      );
      expect(raw.spans[0].rasterized).toBe(false);
      expect(Buffer.from(pixels().data).equals(Buffer.from(paper.data))).toBe(
        true
      );
    }
  );
  it("detects tint around white knockouts but ignores a distant colored logo", () => {
    const { context } = fixture();
    const pixels = () =>
      context.getImageData(0, 0, 600, 800) as unknown as ImageData;
    context.fillStyle = "white";
    context.fillRect(0, 0, 600, 800);
    context.fillStyle = "#d7b7c9";
    context.fillRect(300, 400, 120, 90);
    const distant = pixels();
    context.fillRect(24, 24, 90, 48);
    context.fillStyle = "white";
    context.fillRect(29, 29, 32, 3);
    const nearby = pixels();
    context.fillStyle = "black";
    context.fillRect(29, 29, 32, 3);
    const full = pixels();
    expect(hasOverprintedInk(full, nearby, 2)).toBe(true);
    expect(hasOverprintedInk(full, distant, 2)).toBe(false);
  });
  it("preserves embedded dark type, colored foreground and doubtful hanging continuations", async () => {
    const { raw, canvas, context } = fixture();
    const pixels = () =>
      context.getImageData(0, 0, 600, 800) as unknown as ImageData;
    context.fillStyle = "#d4ead0";
    context.fillRect(0, 0, 600, 800);
    context.fillStyle = "black";
    context.fillRect(125, 52, 8, 8);
    const paper = pixels();
    for (const y of [100, 150, 168, 220]) context.fillRect(155, y + 2, 8, 8);
    // A tiny colored mark in the restoration padding must also survive.
    context.fillStyle = "red";
    context.fillRect(126, 98, 2, 2);
    const original = pixels(),
      ink = pixels();
    normalizeScanPaper(ink, paper);
    const word = (text: string, x: number, y: number, confidence = 98) =>
      span(text, x, y, { source: "ocr", confidence, width: 140 });
    raw.rules = [{ x1: 100, x2: 100, y1: 10, y2: 300 }];
    raw.spans = [
      word("Printed on paper", 120, 50),
      word("Signed", 120, 100),
      { ...word("Side", 12, 150), width: 30 },
      word("(3) Missing text", 120, 150, 35),
      { ...word("ending.", 150, 168), width: 55 },
      word("Independent", 120, 220),
    ];
    await retainUncertainScan(
      canvas as unknown as HTMLCanvasElement,
      original,
      1,
      raw,
      undefined,
      "layered",
      { paper, ink }
    );
    expect(raw.spans.map((s) => s.rasterized)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(context.getImageData(156, 170, 1, 1).data[0]).toBe(0);
    expect(context.getImageData(126, 98, 1, 1).data[1]).toBe(0);
  });
  it("limits layered scan ink checks to the writing area bounded by full-height rules", () => {
    const { raw, context } = fixture();
    context.fillRect(270, 50, 2, 12);
    context.fillRect(290, 52, 10, 8);
    const image = context.getImageData(0, 0, 600, 800);
    const divider = { x1: 271, x2: 271, y1: 30, y2: 80 };
    raw.rules = [divider];
    expect(editableScanLines(raw, image, 1, "layered")).toEqual([
      [raw.spans[0]],
    ]);
    expect(editableScanLines(raw, image, 1)).toEqual([]);
    raw.rules = [{ ...divider, y2: 55 }];
    expect(editableScanLines(raw, image, 1, "layered")).toEqual([]);
    raw.rules = [divider];
    context.fillRect(245, 52, 10, 8);
    expect(
      editableScanLines(raw, context.getImageData(0, 0, 600, 800), 1, "layered")
    ).toEqual([]);
  });
  it("keeps doubtful characters and incomplete clauses in a single scan background", async () => {
    const { raw, canvas, context } = fixture();
    const recognized = { source: "ocr" as const, confidence: 98 };
    raw.spans = [
      span("完整（文字）", 50, 50, recognized),
      span("未完（下行", 50, 100, recognized),
      span("This long line has a single doubtful digit", 50, 150, recognized),
      span("8", 231, 150, { ...recognized, confidence: 5, width: 8 }),
    ];
    context.fillRect(52, 152, 5, 5);
    context.fillRect(232, 152, 5, 5);
    const image = context.getImageData(0, 0, 600, 800);
    await retainUncertainScan(
      canvas as unknown as HTMLCanvasElement,
      image as unknown as ImageData,
      1,
      raw,
      undefined,
      "layered"
    );
    expect(raw.spans.map((s) => s.rasterized)).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(raw.figures.map((figure) => figure.role)).toEqual([
      "scan-background",
    ]);
    expect(context.getImageData(53, 53, 1, 1).data[0]).toBe(255);
    expect(context.getImageData(53, 103, 1, 1).data[0]).toBe(0);
    expect(context.getImageData(233, 153, 1, 1).data[0]).toBe(0);
  });
  it("keeps paragraphs atomic when using the original page as a background", async () => {
    const { raw, canvas, context } = fixture();
    vi.stubGlobal("document", { createElement: () => createCanvas(1, 1) });
    context.fillStyle = "white";
    context.fillRect(0, 0, 600, 800);
    context.font = "12px Arial";
    context.fillStyle = "black";
    raw.spans = [60, 78, 96, 170].map((baseline, index) => {
      const text =
        index < 3
          ? "A reliable paragraph continues"
          : "Separate reliable paragraph.";
      context.fillText(text, 50, baseline);
      const metrics = context.measureText(text);
      return span(text, 50, baseline - metrics.actualBoundingBoxAscent, {
        id: `paragraph-${index}`,
        source: "ocr",
        confidence: index === 1 ? 48 : 98,
        baseline,
        width: metrics.width,
        height:
          metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent,
      });
    });
    const original = context.getImageData(0, 0, 600, 800);
    expect(createScanFontMatcher(original, 1)([raw.spans[0]])).toBeTruthy();
    await retainUncertainScan(
      canvas as unknown as HTMLCanvasElement,
      original as unknown as ImageData,
      1,
      raw
    );
    expect(raw.spans.map((s) => s.rasterized)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(raw.figures).toHaveLength(1);
  });
  it("keeps visibly different glyphs and missing fonts as original pixels", () => {
    const { raw, context } = fixture();
    vi.stubGlobal("document", { createElement: () => createCanvas(1, 1) });
    const matcher = createScanFontMatcher(
      context.getImageData(0, 0, 600, 800),
      1
    );
    // Rectangles cannot be replaced by the confident but incorrect OCR text.
    expect(matcher([raw.spans[0]])).toBeUndefined();
  });
  it("retains a scanned page even when no words can be recognized", async () => {
    const { raw, canvas, original } = fixture();
    raw.spans = [];
    await retainUncertainScan(
      canvas as unknown as HTMLCanvasElement,
      original as unknown as ImageData,
      1,
      raw
    );
    const model = analyzeLayout([raw]);
    expect(model.stats.characters).toBe(0);
    expect(model.stats.images).toBe(1);
    await expect(
      exportDocx(model, { preservePageBreaks: true })
    ).resolves.toBeInstanceOf(Blob);
    const second = structuredClone(raw);
    second.number = 2;
    const reflow = await exportDocx(analyzeLayout([raw, second]), {
      preservePageBreaks: false,
    });
    const zip = await JSZip.loadAsync(await reflow.arrayBuffer());
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml.match(/<w:type w:val="nextPage"/g)).toHaveLength(2);
  });
  it("scales oversized scan coordinates and type together without changing normal or native pages", () => {
    const { raw } = fixture();
    const copy = structuredClone(raw);
    normalizeOversizedScan(raw);
    expect(raw).toEqual(copy);
    raw.width = 1800;
    raw.height = 2600;
    raw.figures.push({
      id: "scan",
      x: 0,
      y: 0,
      width: 1800,
      height: 2600,
      data: new Uint8Array(),
    });
    raw.rules.push({ x1: 100, y1: 200, x2: 500, y2: 200, thickness: 3 });
    const native = structuredClone(raw);
    native.source = "pdf";
    normalizeOversizedScan(native);
    expect(native.height).toBe(2600);
    normalizeOversizedScan(raw);
    const factor = raw.height / 2600;
    expect(raw.height).toBeCloseTo(841.89, 2);
    expect(raw.width / raw.height).toBeCloseTo(1800 / 2600);
    expect(raw.spans[0].size).toBeCloseTo(12 * factor);
    expect(raw.spans[0].baseline).toBeCloseTo(60 * factor);
    expect(raw.figures[0].height).toBe(raw.height);
    expect(raw.rules[0].thickness).toBeCloseTo(3 * factor);
  });
});

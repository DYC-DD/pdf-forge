import JSZip from "jszip";
import { OPS } from "pdfjs-dist";
import type { Block } from "tesseract.js";
import { describe, expect, it } from "vitest";

import { exportDocx } from "../features/pdf2docx/lib/exportDocx";
import { transparentStamp } from "../features/pdf2docx/lib/imageAppearance";
import { analyzeLayout } from "../features/pdf2docx/lib/layout";
import { ocrSpans } from "../features/pdf2docx/lib/ocrGeometry";
import { classifyPage } from "../features/pdf2docx/lib/pageObjects";
import {
  buildLines,
  groupParagraphs,
} from "../features/pdf2docx/lib/paragraphs";
import { scanRules } from "../features/pdf2docx/lib/scanRules";
import {
  applyTextAppearance,
  pdfFontName,
} from "../features/pdf2docx/lib/textAppearance";
import type { RawPage, TextSpan } from "../features/pdf2docx/types";

let id = 0;
const span = (
  text: string,
  x: number,
  y: number,
  width = 100,
  extra: Partial<TextSpan> = {}
): TextSpan => ({
  id: `${id++}`,
  text,
  x,
  y,
  width,
  height: 12,
  size: 12,
  baseline: y + 10,
  font: "DFKai-SB",
  bold: false,
  italic: false,
  source: "pdf",
  ...extra,
});
const page = (spans: TextSpan[]): RawPage => ({
  number: 1,
  width: 595,
  height: 842,
  spans,
  rules: [],
  figures: [],
  issues: [],
  source: "pdf",
});
const glyphs = (text: string) => [[...text].map((unicode) => ({ unicode }))];
async function xml(raw: RawPage) {
  const blob = await exportDocx(analyzeLayout([raw]), {
    preservePageBreaks: true,
  });
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  return { zip, text: await zip.file("word/document.xml")!.async("string") };
}

describe("PDF2docx object ownership and editable output", () => {
  it("does not turn decimal amounts into numbering or consume their digits", async () => {
    const raw = page([
      span("21.29", 50, 50),
      span("1.58", 50, 80),
      span("440.00%", 50, 110),
    ]);
    const { text } = await xml(raw);
    for (const value of ["21.29", "1.58", "440.00%"])
      expect(text).toContain(value);
    expect(text).not.toContain("<w:numPr>");
  });
  it("applies alignment once so a right-aligned number keeps the full cell width", () => {
    const region = { x: 0, y: 0, width: 60, height: 100 };
    const [p] = groupParagraphs(
      buildLines([span("21.29", 30, 10, 27)]),
      region,
      12
    );
    expect(p).toMatchObject({ align: "right", indent: 0 });
    const [center] = groupParagraphs(
      buildLines([span("Heading", 15, 10, 30)]),
      region,
      12
    );
    expect(center).toMatchObject({ align: "center", indent: 0 });
  });
  it("keeps centered address lines but lets ordinary body wraps flow", () => {
    const region = { x: 0, y: 0, width: 300, height: 100 };
    const centered = groupParagraphs(
      buildLines([span("Company", 100, 10, 100), span("Address", 110, 26, 80)]),
      region,
      12
    );
    expect(centered[0].runs[1].breakBefore).toBe(true);
    const body = groupParagraphs(
      buildLines([
        span("Body continues", 0, 10, 280),
        span("on next line", 0, 26, 100),
      ]),
      region,
      12
    );
    expect(body[0].runs[1].breakBefore).toBeUndefined();
  });
  it("separates underlines from independent rules without mutating source spans", async () => {
    const original = span("Underlined", 50, 50, 100);
    const raw = page([original]);
    raw.rules = [
      { x1: 50, x2: 150, y1: 62, y2: 62 },
      { x1: 50, x2: 500, y1: 100, y2: 100, color: "CC0000", thickness: 1 },
    ];
    const classified = classifyPage(raw);
    expect(classified.text[0].underline).toBe(true);
    expect(original.underline).toBeUndefined();
    expect(classified.lines).toHaveLength(1);
    const { text } = await xml(raw);
    expect(text).toContain('<w:u w:val="single"/>');
    expect(text).toContain('w:color="CC0000"');
    expect(text).not.toContain("txbxContent");
  });
  it("claims grid text once and preserves cell fills and red amounts", async () => {
    const raw = page([
      span("Title", 55, 55, 60),
      span("21.29", 155, 55, 40, { color: "FF0000" }),
      span("Data", 55, 105, 60),
      span("1.58", 155, 105, 40),
    ]);
    raw.rules = [50, 100, 150]
      .map((y) => ({ x1: 50, x2: 250, y1: y, y2: y }))
      .concat([50, 150, 250].map((x) => ({ x1: x, x2: x, y1: 50, y2: 150 })));
    raw.fills = [{ x: 50, y: 50, width: 200, height: 50, color: "ABCDEF" }];
    const classified = classifyPage(raw);
    expect(classified.tables).toHaveLength(1);
    expect(classified.text).toHaveLength(0);
    expect(classified.lines).toHaveLength(0);
    const { text } = await xml(raw);
    expect(text).toContain('w:fill="ABCDEF"');
    expect(text).toContain('w:val="FF0000"');
    expect(text.match(/21\.29/g)).toHaveLength(1);
    expect(text).not.toContain("<w:numPr>");
  });
  it("puts a scan page number in a real footer and preserves its start number", async () => {
    const raw = page([
      span("First clause", 60, 60, 350, { source: "ocr" }),
      span("10", 290, 755, 14, { source: "ocr" }),
    ]);
    raw.source = "ocr";
    const model = analyzeLayout([raw]);
    expect(model.pages[0].footer?.runs[0].text).toBe("10");
    const { zip, text } = await xml(raw);
    expect(text).toContain('<w:pgNumType w:start="10"/>');
    const footer = await zip.file("word/footer1.xml")!.async("string");
    expect(footer).toContain("PAGE");
    expect(footer).toContain('<w:sz w:val="24"/>');
    expect(footer).toContain('w:line="240" w:lineRule="exact"');
    expect(text).toContain('w:footer="1440"');
  });
  it("clears the preceding footer when the next source page has no page number", async () => {
    const numbered = page([
      span("First clause", 60, 60, 350, { source: "ocr" }),
      span("10", 290, 755, 14, { source: "ocr" }),
    ]);
    numbered.source = "ocr";
    const unnumbered = page([
      span("Attachment", 60, 60, 350, { source: "ocr" }),
    ]);
    unnumbered.number = 2;
    unnumbered.source = "ocr";
    const blob = await exportDocx(analyzeLayout([numbered, unnumbered]), {
      preservePageBreaks: true,
    });
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const document = await zip.file("word/document.xml")!.async("string");
    // An absent reference would make Word inherit the preceding section's footer.
    expect(document.match(/<w:footerReference\b/g)).toHaveLength(2);
    expect(await zip.file("word/footer1.xml")!.async("string")).toContain(
      "PAGE"
    );
    expect(await zip.file("word/footer2.xml")!.async("string")).not.toContain(
      "PAGE"
    );
  });
  it("ignores whitespace-only spans for layout while still covering the source", () => {
    const model = analyzeLayout([
      page([span("Value", 50, 50), span(" ", 500, 500)]),
    ]);
    expect(model.issues.some((issue) => issue.code === "coverage")).toBe(false);
    expect(model.stats.paragraphs).toBe(1);
    expect(model.pages[0].margins.bottom).toBeGreaterThan(100);
  });
});

describe("PDF appearance", () => {
  it("removes a pale red stamp backdrop but leaves ordinary pictures intact", () => {
    const pixels = new Uint8ClampedArray(100 * 4).fill(255);
    for (let i = 0; i < 50; i++) {
      pixels[i * 4 + 1] = 220;
      pixels[i * 4 + 2] = 220;
    }
    const untouched = pixels.slice();
    expect(transparentStamp(untouched, false)).toBe(false);
    expect(untouched).toEqual(pixels);
    expect(transparentStamp(pixels, true)).toBe(true);
    expect(pixels[3]).toBe(35);
    expect(pixels[99 * 4 + 3]).toBe(0);
    const photo = new Uint8ClampedArray([80, 150, 40, 255, 160, 200, 70, 255]);
    expect(transparentStamp(photo, true)).toBe(false);
    expect(photo[3]).toBe(255);
  });
  it("decodes subset prefixes and UTF-8 font names without corrupting Latin names", () => {
    expect(pdfFontName("ABCDEF+DFKai-SB")).toBe("DFKai-SB");
    const encoded = [...new TextEncoder().encode("標楷體")]
      .map((x) => String.fromCharCode(x))
      .join("");
    expect(pdfFontName(encoded)).toBe("標楷體");
    expect(pdfFontName("Français")).toBe("Français");
  });
  it("tracks nested paint colors and resumes after a unique omitted paint glyph", () => {
    const spans = [
      span("Alpha", 0, 0),
      span("Total", 0, 20),
      span("Black", 0, 40),
    ];
    applyTextAppearance(spans, {
      fnArray: [
        OPS.showText,
        OPS.save,
        OPS.setFillRGBColor,
        OPS.showText,
        OPS.showText,
        OPS.restore,
        OPS.showText,
      ],
      argsArray: [
        glyphs("Alpha"),
        [],
        ["#ff0000"],
        glyphs("!"),
        glyphs("Total"),
        [],
        glyphs("Black"),
      ],
    });
    expect(spans.map((s) => s.color)).toEqual(["000000", "FF0000", "000000"]);
  });
});

describe("scan geometry", () => {
  it("splits false vertical list markers and borrows the neighboring horizontal baseline", () => {
    const word = (
      text: string,
      x0: number,
      y0: number,
      x1: number,
      y1: number
    ) => ({ text, confidence: 90, bbox: { x0, y0, x1, y1 } });
    const blocks = [
      {
        paragraphs: [
          {
            lines: [
              {
                bbox: { x0: 10, y0: 10, x1: 25, y1: 120 },
                baseline: { x0: 10, y0: 10, x1: 10, y1: 120 },
                words: [
                  word("一", 10, 10, 25, 40),
                  word("二", 10, 70, 25, 100),
                ],
              },
              {
                bbox: { x0: 50, y0: 10, x1: 250, y1: 40 },
                baseline: { x0: 50, x1: 250, y0: 40, y1: 40 },
                words: [word("條文", 50, 10, 120, 40)],
              },
              {
                bbox: { x0: 50, y0: 70, x1: 250, y1: 100 },
                baseline: { x0: 50, x1: 250, y0: 100, y1: 100 },
                words: [word("條文", 50, 70, 120, 100)],
              },
            ],
          },
        ],
      },
    ] as unknown as Block[];
    const spans = ocrSpans(blocks, 3, 1);
    expect(spans.every((s) => s.size < 13)).toBe(true);
    expect(spans[0].lineId).toBe(spans[2].lineId);
    expect(spans[1].baseline).toBeCloseTo(spans[3].baseline);
  });
  it("finds a scan grid with broken pixels without mistaking short text strokes for a table", () => {
    const width = 300,
      height = 300,
      data = new Uint8ClampedArray(width * height * 4).fill(255);
    const ink = (x: number, y: number) => {
      const i = (y * width + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 0;
    };
    for (const p of [20, 140, 260]) {
      for (let v = 20; v <= 260; v++) {
        if (v % 43) {
          ink(v, p);
          ink(p, v);
        }
      }
    }
    const rules = scanRules({ width, height, data }, 1);
    expect(rules.filter((r) => r.y1 === r.y2)).toHaveLength(3);
    expect(rules.filter((r) => r.x1 === r.x2)).toHaveLength(3);
    const blank = new Uint8ClampedArray(width * height * 4).fill(255);
    expect(scanRules({ width, height, data: blank }, 1)).toEqual([]);
  });
});

describe("layout regressions from mixed document types", () => {
  it("splits a painted item number and label across an actual cell boundary", async () => {
    const raw = page([
      span("12 Name", 54, 60, 85, { advances: [6, 6, 10, 15, 15, 15, 18] }),
      span("Value", 160, 60, 45),
      span("Other", 85, 110, 50),
    ]);
    raw.rules = [50, 100, 150]
      .map((y) => ({ x1: 50, x2: 250, y1: y, y2: y }))
      .concat(
        [50, 75, 150, 250].map((x) => ({ x1: x, x2: x, y1: 50, y2: 150 }))
      );
    const model = analyzeLayout([raw]);
    expect(model.issues.some((issue) => issue.code === "coverage")).toBe(false);
    const table = model.pages[0].groups[0].columns[0].find(
      (block) => block.kind === "table"
    )!;
    if (table.kind !== "table") throw Error("Expected table");
    expect(
      table.cells.find((cell) => cell.row === 0 && cell.column === 0)
        ?.paragraphs[0].runs[0].text
    ).toBe("12");
    expect(
      table.cells.find((cell) => cell.row === 0 && cell.column === 1)
        ?.paragraphs[0].runs[0].text
    ).toBe("Name");
    const { text } = await xml(raw);
    expect(text.match(/>12</g)).toHaveLength(1);
    expect(text.match(/>Name</g)).toHaveLength(1);
  });
  it("keeps a negative indent when a long cell label straddles its left border", () => {
    const region = { x: 75, y: 50, width: 100, height: 50 };
    const p = groupParagraphs(
      buildLines([span("12 Long label", 55, 60, 140)]),
      region,
      12,
      true
    )[0];
    expect(p.align).toBe("left");
    expect(p.indent).toBe(-20);
  });
  it("reconstructs stacked fractions as editable Word equations and claims their source text", async () => {
    const raw = page([
      span("Ratio =", 50, 100, 60),
      span("Numerator", 120, 91, 100, { baseline: 101 }),
      span("Denominator", 125, 110, 90, { baseline: 120 }),
      span("Ordinary text", 50, 150, 200),
    ]);
    raw.rules = [{ x1: 120, x2: 220, y1: 107, y2: 107 }];
    const model = analyzeLayout([raw]);
    expect(model.issues.some((issue) => issue.code === "coverage")).toBe(false);
    const { text } = await xml(raw);
    expect(text).toContain("<m:f>");
    expect(text).toContain("<m:num>");
    expect(text).toContain("<m:den>");
    expect(text.match(/Numerator/g)).toHaveLength(1);
    expect(text.match(/Denominator/g)).toHaveLength(1);
    expect(text).not.toContain("txbxContent");
  });
  it("does not turn two centered underlined prose lines into a fraction", () => {
    const raw = page([
      span("A heading", 120, 91, 100, { baseline: 101 }),
      span("Another line", 125, 110, 90, { baseline: 120 }),
    ]);
    raw.rules = [{ x1: 120, x2: 220, y1: 107, y2: 107 }];
    expect(classifyPage(raw).text.every((span) => !span.fraction)).toBe(true);
  });
  it("moves recurring native footer text and its number into a real footer", async () => {
    const pages = [1, 2].map((n) => {
      const raw = page([
        span("Body", 50, 50, 200),
        span("Company", 50, 805, 70),
        span(String(n), 520, 805, 6),
      ]);
      raw.number = n;
      return raw;
    });
    const model = analyzeLayout(pages);
    expect(
      model.pages.every((page) =>
        page.footer?.runs.some((run) => run.pageNumber)
      )
    ).toBe(true);
    const zip = await JSZip.loadAsync(
      await (
        await exportDocx(model, { preservePageBreaks: true })
      ).arrayBuffer()
    );
    const body = await zip.file("word/document.xml")!.async("string");
    expect(body).not.toContain("Company");
    expect(await zip.file("word/footer1.xml")!.async("string")).toContain(
      "Company"
    );
  });
});

describe("scan illustration isolation", () => {
  it("keeps a large residual diagram while leaving OCR body text editable", async () => {
    const { scanGraphics } =
      await import("../features/pdf2docx/lib/scanGraphics");
    const width = 600,
      height = 800,
      data = new Uint8ClampedArray(width * height * 4).fill(255);
    const ink = (x: number, y: number) => {
      const i = (y * width + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 30;
    };
    for (let y = 200; y < 500; y++)
      for (let x = 100; x < 500; x++) if ((x + y) % 12 < 3) ink(x, y);
    for (let x = 50; x < 350; x++) for (let y = 60; y < 70; y++) ink(x, y);
    const spans = [span("Body text", 50, 60, 300, { source: "ocr" })];
    const boxes = scanGraphics({ width, height, data }, 1, spans, []);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].y).toBeGreaterThan(150);
    expect(boxes[0].width).toBeGreaterThan(390);
  });
  it("does not rasterize ordinary OCR text or a small numeric cell residual", async () => {
    const { scanGraphics } =
      await import("../features/pdf2docx/lib/scanGraphics");
    const width = 600,
      height = 800,
      data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let y = 50; y < 100; y++)
      for (let x = 50; x < 100; x++) {
        const i = (y * width + x) * 4;
        data[i] = data[i + 1] = data[i + 2] = 0;
      }
    expect(scanGraphics({ width, height, data }, 1, [], [])).toEqual([]);
  });
});

describe("painted line-end soft hyphens", () => {
  const paint = (mode = 0, width = 300, isInFont = true, spacing = 0) => ({
    fnArray: [
      OPS.setTextRenderingMode,
      OPS.setCharSpacing,
      OPS.setFillRGBColor,
      OPS.showText,
      OPS.showText,
    ],
    argsArray: [
      [mode],
      [spacing],
      ["#008000"],
      [
        [
          ...Array.from("some text", (unicode) => ({
            unicode,
            width: 500,
            isInFont: true,
          })),
          -100,
          { unicode: "\u00ad", width, isInFont },
        ],
      ],
      glyphs("Next"),
    ],
  });
  it("restores a painted hyphen and its advance, keeping subsequent paint aligned", () => {
    const first = { ...span("some text", 10, 20), width: 46 };
    const next = span("Next", 10, 40);
    applyTextAppearance([first, next], paint(), new Set([first.id]));
    expect(first.text).toBe("some text-");
    expect(first.width).toBeCloseTo(49);
    expect(first.advances?.reduce((a, b) => a + b, 0)).toBeCloseTo(49);
    expect([first.color, next.color]).toEqual(["008000", "008000"]);
    expect(first.paintOrder).toBe(3);
    expect(next.paintOrder).toBe(4);
  });
  it.each([
    ["not a line end", 0, 300, true, 0, false],
    ["invisible text", 3, 300, true, 0, true],
    ["clip-only text", 7, 300, true, 0, true],
    ["zero advance", 0, 0, true, 0, true],
    ["missing glyph", 0, 300, false, 0, true],
    ["character spacing", 0, 300, true, 2, true],
  ] as const)(
    "does not invent a hyphen for %s",
    (_, mode, width, present, spacing, lineEnd) => {
      const first = { ...span("some text", 10, 20), width: 46 };
      applyTextAppearance(
        [first],
        paint(mode, width, present, spacing),
        new Set(lineEnd ? [first.id] : [])
      );
      expect(first.text).toBe("some text");
      expect(first.width).toBe(46);
    }
  );
  it("does not add a terminal hyphen to a partial paint run", () => {
    const first = span("text", 10, 20);
    applyTextAppearance([first], paint(), new Set([first.id]));
    expect(first.text).toBe("text");
  });
});

it("does not estimate a hyphen advance from a paint run with omitted leading spaces", () => {
  const first = span("some text", 10, 20);
  applyTextAppearance(
    [first],
    {
      fnArray: [OPS.showText],
      argsArray: [
        [
          Array.from(" some text\u00ad", (unicode) => ({
            unicode,
            width: 500,
            isInFont: true,
          })),
        ],
      ],
    },
    new Set([first.id])
  );
  expect(first.text).toBe("some text");
});

describe("painted soft hyphens after split text items", () => {
  const ops = {
    fnArray: [OPS.showText],
    argsArray: [
      [
        [
          ...Array.from("some text", (unicode) => ({
            unicode,
            width: 500,
            isInFont: true,
          })),
          -100,
          { unicode: "\u00ad", width: 300, isInFont: true },
        ],
      ],
    ],
  };
  it("uses the terminal item's own advance after a verified prefix on the same line", () => {
    const prefix = span("some", 10, 20, 20);
    const tail = span("text", 40, 20, 21);
    applyTextAppearance([prefix, tail], ops, new Set([tail.id]));
    expect(tail.text).toBe("text-");
    expect(tail.width).toBeCloseTo(24);
    expect(prefix.text).toBe("some");
    expect(prefix.width).toBe(20);
  });
  it.each([
    ["different baseline", { baseline: 60 }],
    ["different font", { font: "Arial" }],
    ["different font size", { size: 20 }],
    ["reversed position", { x: 0 }],
  ] as const)("does not infer a continuation with %s", (_, extra) => {
    const prefix = span("some", 10, 20, 20);
    const tail = span("text", 40, 20, 21, extra);
    applyTextAppearance([prefix, tail], ops, new Set([tail.id]));
    expect(tail.text).toBe("text");
    expect(tail.width).toBe(21);
  });
  it("does not recover across unmatched text", () => {
    const prefix = span("some", 10, 20, 20);
    const other = span("unmatched", 32, 20, 2);
    const tail = span("text", 40, 20, 21);
    applyTextAppearance([prefix, other, tail], ops, new Set([tail.id]));
    expect(tail.text).toBe("text");
  });
});

it("only restores the terminal occurrence when a paint run repeats the suffix", () => {
  const first = span("some", 10, 20, 20);
  const middle = span("text", 40, 20, 20);
  const last = span("text", 70, 20, 20);
  const glyphs = Array.from("some text text\u00ad", (unicode) => ({
    unicode,
    width: unicode === "\u00ad" ? 300 : 500,
    isInFont: true,
  }));
  applyTextAppearance(
    [first, middle, last],
    { fnArray: [OPS.showText], argsArray: [[glyphs]] },
    new Set([middle.id, last.id])
  );
  expect([first.text, middle.text, last.text]).toEqual([
    "some",
    "text",
    "text-",
  ]);
  expect(middle.width).toBe(20);
  expect(last.width).toBeCloseTo(23);
});

describe("merged PDF paint operations", () => {
  const paint = (mode = 0, suffix = "word\u00ad") => ({
    fnArray: [
      OPS.setTextRenderingMode,
      OPS.showText,
      OPS.setTextRenderingMode,
      OPS.showText,
      OPS.showText,
    ],
    argsArray: [
      [mode],
      [[...Array.from("First ", (unicode) => ({ unicode, width: 500 })), -100]],
      [0],
      [
        Array.from(suffix, (unicode) => ({
          unicode,
          width: unicode === "\u00ad" ? 300 : 500,
          isInFont: true,
        })),
      ],
      glyphs("Next"),
    ],
  });
  it("measures the whole merged item including TJ and horizontal scaling", () => {
    const line = span("First word", 10, 20, 51, { size: 20, fontScale: 50 });
    const next = span("Next", 10, 45);
    applyTextAppearance([line, next], paint(), new Set([line.id]));
    expect(line.text).toBe("First word-");
    expect(line.width).toBeCloseTo(54);
    expect(line.paintParts).toEqual([
      { text: "First ", width: 31 },
      { text: "word-", width: 23 },
    ]);
    expect(next.paintOrder).toBe(4);
  });
  it.each([
    "hidden prefix",
    "wrong width",
    "different spaces",
    "not terminal",
    "already visible",
    "partial prefix",
  ])("rejects a merged hyphen with %s", (kind) => {
    const original =
      kind === "different spaces"
        ? "First  word"
        : kind === "already visible"
          ? "First word-"
          : kind === "partial prefix"
            ? "irst word"
            : "First word";
    const width = kind === "wrong width" ? 40 : 51;
    const line = span(original, 10, 20, width, { size: 10 });
    applyTextAppearance(
      [line],
      paint(kind === "hidden prefix" ? 3 : 0),
      new Set(kind === "not terminal" ? [] : [line.id])
    );
    expect(line.text).toBe(original);
    expect(line.width).toBe(width);
  });
});

describe("partial native underlines", () => {
  const sample = () => {
    const raw = page([
      span("First word", 10, 20, 60, {
        paintParts: [
          { text: "First ", width: 36 },
          { text: "word", width: 24 },
        ],
      }),
    ]);
    raw.rules = [
      { x1: 46, x2: 70, y1: 31, y2: 31, color: "008000", thickness: 0.6 },
    ];
    return raw;
  };
  it.each(["single", "double", "dash", "thick"])(
    "attaches a colored %s underline to only the measured word",
    async (type) => {
      const raw = sample();
      if (type === "double")
        raw.rules.push({ ...raw.rules[0], y1: 33, y2: 33 });
      if (type === "dash") raw.rules[0].dashed = true;
      if (type === "thick") raw.rules[0].thickness = 1.5;
      const before = structuredClone(raw);
      expect(classifyPage(raw).lines).toHaveLength(0);
      const { text } = await xml(raw);
      const runs = [...text.matchAll(/<w:r>.*?<\/w:r>/gu)].map((m) => m[0]);
      expect(runs.find((r) => r.includes(">First </w:t>"))).not.toContain(
        "<w:u "
      );
      expect(runs.find((r) => r.includes(">word</w:t>"))).toContain(
        `<w:u w:val="${type}" w:color="008000"/>`
      );
      expect(raw).toEqual(before);
    }
  );
  it.each(["frame", "misaligned", "stale text", "different colors"])(
    "leaves %s rules independent",
    async (kind) => {
      const raw = sample();
      if (kind === "frame") raw.rules.push({ x1: 70, x2: 70, y1: 22, y2: 31 });
      if (kind === "misaligned") raw.rules[0].x1 -= 1;
      if (kind === "stale text") raw.spans[0].text = "Other word";
      if (kind === "different colors")
        raw.rules.push({ ...raw.rules[0], y1: 33, y2: 33, color: "FF0000" });
      expect(classifyPage(raw).lines.length).toBeGreaterThan(0);
      expect((await xml(raw)).text).not.toContain("<w:u ");
    }
  );
});

describe("offset fields between aligned rows", () => {
  const sample = () => ({
    ...page(
      [0, 1, 2].flatMap((i) => [
        span("Label " + i, 30, 40 + i * 36, 140),
        span("Value" + i, 215, 40 + i * 36 - (i === 1 ? 4 : 0), 50),
      ])
    ),
    width: 300,
    height: 200,
  });
  it("keeps a lowered label editable on the same row with a measured tab", async () => {
    const raw = sample();
    const before = structuredClone(raw);
    const { text } = await xml(raw);
    const row = [...text.matchAll(/<w:p[ >].*?<\/w:p>/gu)]
      .map((m) => m[0])
      .find((p) => p.includes("Label 1"))!;
    expect(row).toContain("Value1");
    expect(row).toContain('<w:position w:val="8"');
    expect(row).toContain('w:line="380"');
    expect(row).toContain('<w:tab w:val="right"');
    expect(row).toContain('<w:sz w:val="24"');
    expect(raw).toEqual(before);
  });
  it.each([
    "missing neighbor",
    "different tab",
    "large shift",
    "different font",
    "OCR",
    "separate block",
    "math",
  ])("does not combine fields with %s", async (kind) => {
    const raw = sample();
    const value = raw.spans[3];
    if (kind === "missing neighbor") raw.spans.splice(4);
    if (kind === "different tab") raw.spans[5].x += 10;
    if (kind === "large shift") {
      value.baseline -= 4;
      value.y -= 4;
    }
    if (kind === "different font") value.font = "Other";
    if (kind === "OCR") value.source = "ocr";
    if (kind === "separate block") value.blockId = "other";
    if (kind === "math") value.text = "x=y";
    const { text } = await xml(raw);
    const row = [...text.matchAll(/<w:p[ >].*?<\/w:p>/gu)]
      .map((m) => m[0])
      .find((p) => p.includes("Label 1"))!;
    expect(row).not.toContain(value.text);
    expect(row).not.toContain("<w:position ");
  });
});

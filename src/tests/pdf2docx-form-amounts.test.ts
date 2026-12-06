import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import { exportDocx } from "../features/pdf2docx/lib/exportDocx";
import { analyzeLayout } from "../features/pdf2docx/lib/layout";
import type { RawPage, Rule, TextSpan } from "../features/pdf2docx/types";

const box = (x1: number, y1: number, x2: number, y2: number): Rule => ({
  x1,
  y1,
  x2,
  y2,
  color: "000000",
  thickness: 0.5,
});

function makeForm(): RawPage {
  const rules: Rule[] = [
    ...[50, 75, 100, 480].map((y) => box(20, y, 580, y)),
    box(20, 50, 20, 480),
    box(580, 50, 580, 480),
    box(300, 50, 300, 100),
  ];
  const text = (value: string, x: number, y: number): TextSpan => ({
    id: value,
    text: value,
    x,
    y,
    width: 90,
    height: 8,
    baseline: y + 7,
    size: 8,
    font: "Helvetica",
    bold: false,
    italic: false,
    source: "pdf",
  });
  const spans = [text("Field A", 27, 54), text("Field B", 308, 79)];
  for (const [i, y] of [128, 155, 182, 209].entries()) {
    rules.push(box(26, y, 474, y), box(490, y, 575, y));
    spans.push(text("Description " + i, 27, y - 19));
  }
  rules.push(
    box(490, 184, 575, 184),
    box(490, 184, 490, 209),
    box(575, 184, 575, 209)
  );
  return {
    number: 1,
    width: 612,
    height: 792,
    source: "pdf",
    issues: [],
    figures: [],
    rules,
    spans,
  };
}

function analyze(page: RawPage) {
  const model = analyzeLayout([page]);
  const table = model.pages[0].groups
    .flatMap((g) => g.columns.flat())
    .find((b) => b.kind === "table");
  if (!table) throw new Error("Expected original header table");
  return { model, table };
}

describe("editable form amount rows", () => {
  it("restores disconnected amount lines and a closing box as native cell borders", async () => {
    const page = makeForm();
    const { model, table } = analyze(page);
    expect(table.rows).toEqual([25, 25, 28, 27, 27, 27, 271]);
    const paragraphs = table.cells.flatMap((cell) => cell.paragraphs);
    expect(paragraphs.flatMap((p) => p.ids)).toEqual(
      page.spans.map((s) => s.id)
    );
    expect(model.stats.images).toBe(0);

    const amountCells = table.cells.filter((c) => {
      const x =
        table.x + table.columns.slice(0, c.column).reduce((a, b) => a + b, 0);
      return x === 490 && c.row >= 2 && c.row <= 5;
    });
    expect(amountCells).toHaveLength(4);
    expect(
      amountCells.every(
        (c) => c.inputStyle?.size === 8 && c.verticalAlign === "bottom"
      )
    ).toBe(true);
    expect(
      amountCells.every(
        (c) => !c.paragraphs.length && c.borders?.bottom?.color === "000000"
      )
    ).toBe(true);
    expect(amountCells[0].borders?.left).toBeNull();
    expect(amountCells[3].borders?.left).toMatchObject({ color: "000000" });
    const docx = await exportDocx(model, { preservePageBreaks: true });
    const zip = await JSZip.loadAsync(await docx.arrayBuffer());
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml.match(/<w:tbl>/g)).toHaveLength(1);
    expect(xml).toContain("<w:tcBorders>");
    expect(xml.match(/<w:vAlign w:val="bottom"\/>/gu)).toHaveLength(4);
    expect(xml).toContain('w:lineRule="atLeast"');
    expect(xml).toContain("Description 3");
    expect(xml).not.toContain("<w:drawing");
  });

  it.each<[string, (raw: RawPage) => void]>([
    [
      "missing amount line",
      (raw) => {
        raw.rules = raw.rules.filter((r) => !(r.x1 === 490 && r.y1 === 128));
      },
    ],
    [
      "description crossing a line",
      (raw) => {
        raw.spans[2].y = 124;
        raw.spans[2].baseline = 131;
      },
    ],
    [
      "text occupying the amount column",
      (raw) => {
        raw.spans[2].x = 476;
      },
    ],
    [
      "uneven amount line width",
      (raw) => {
        raw.rules.find((r) => r.x1 === 490 && r.y1 === 128)!.x2 = 563;
      },
    ],
  ])("retains the existing merged row for %s", (_, change) => {
    const page = makeForm();
    change(page);
    const { table } = analyze(page);
    expect(table.rows).toEqual([25, 25, 380]);
    expect(table.cells.every((c) => c.borders === undefined)).toBe(true);
  });
});

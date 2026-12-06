import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import { exportDocx } from "../features/pdf2docx/lib/exportDocx";
import { analyzeLayout } from "../features/pdf2docx/lib/layout";
import type { RawPage, Rule, TextSpan } from "../features/pdf2docx/types";

const line = (x1: number, y1: number, x2: number, y2: number): Rule => ({
  x1,
  y1,
  x2,
  y2,
  color: "000000",
  thickness: 0.5,
});

function form(): RawPage {
  const rules = [
    ...[50, 80, 105].map((y) => line(20, y, 180, y)),
    ...[20, 95, 180].map((x) => line(x, 50, x, 105)),
    ...[35, 50, 65, 80].map((x, i) => line(x, i === 2 ? 68 : 70, x, 80)),
  ];
  const spans: TextSpan[] = [
    ["Code", 24, 53],
    ["Name", 99, 54],
    ["Notes", 24, 84],
  ].map(([text, x, y]) => ({
    id: String(text),
    text: String(text),
    x: Number(x),
    y: Number(y),
    width: 28,
    height: 8,
    size: 8,
    font: "Helvetica",
    bold: false,
    italic: false,
    baseline: Number(y) + 7,
    source: "pdf",
  }));
  return {
    number: 1,
    width: 216,
    height: 288,
    source: "pdf",
    rules,
    spans,
    figures: [],
    issues: [],
  };
}

function analyze(raw: RawPage) {
  const model = analyzeLayout([raw]);
  const table = model.pages[0].groups
    .flatMap((g) => g.columns.flat())
    .find((b) => b.kind === "table");
  if (!table) throw new Error("Expected a table");
  return { model, table };
}

describe("editable digit cells", () => {
  it("makes repeated bottom ticks into a row of editable slots", async () => {
    const raw = form();
    const { model, table } = analyze(raw);
    expect(table.rows).toHaveLength(3);
    expect(table.rows.reduce((a, b) => a + b, 0)).toBe(55);
    const slots = table.cells.filter((c) => c.inputStyle?.align === "center");
    expect(slots).toHaveLength(5);
    expect(
      slots.every((c) => c.paragraphs.length === 0 && c.borders?.top === null)
    ).toBe(true);
    const neighbor = table.cells.find((c) =>
      c.paragraphs.some((p) => p.ids.includes("Name"))
    );
    expect(neighbor?.rowSpan).toBe(2);
    expect(
      table.cells.flatMap((c) => c.paragraphs.flatMap((p) => p.ids))
    ).toEqual(raw.spans.map((s) => s.id));
    const docx = await exportDocx(model, { preservePageBreaks: true });
    const zip = await JSZip.loadAsync(await docx.arrayBuffer());
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).toContain('<w:vMerge w:val="restart"/>');
    expect(xml.match(/<w:vAlign w:val="bottom"\/>/gu)).toHaveLength(5);
    expect(xml).not.toContain("<w:drawing");
  });

  it.each<[string, (page: RawPage) => void]>([
    [
      "a short mark is missing",
      (p) => {
        p.rules.splice(8, 1);
      },
    ],
    [
      "ticks are irregular",
      (p) => {
        p.rules[8].x1 = p.rules[8].x2 = 59;
      },
    ],
    [
      "ticks are detached from the bottom",
      (p) => {
        p.rules[8].y2 = 78;
      },
    ],
    [
      "the label reaches into the tick row",
      (p) => {
        p.spans[0].y = 65;
        p.spans[0].baseline = 72;
      },
    ],
  ])("keeps the existing table when %s", (_, modify) => {
    const raw = form();
    modify(raw);
    const { table } = analyze(raw);
    expect(table.rows).toHaveLength(2);
    expect(table.cells.some((c) => c.inputStyle)).toBe(false);
  });
});

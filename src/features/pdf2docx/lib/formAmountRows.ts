import type { Rule, TableCellModel, TableModel } from "../types";
import { bottom, horizontal, right, vertical } from "./geometry";

const near = (a: number, b: number) => Math.abs(a - b) <= 0.5;

// Some forms have a ruled header and a large body cell containing paired,
// inset lines. The longer lines delimit editable descriptions. The shorter
// lines delimit an otherwise blank figure column without vertical dividers.
export function splitFormAmountRows(
  table: TableModel,
  rules: Rule[]
): TableModel {
  const start = table.rows.length - 1;
  const body = table.cells.find(
    (cell) =>
      cell.row === start &&
      cell.column === 0 &&
      cell.columnSpan === table.columns.length
  );
  if (
    !body ||
    start < 2 ||
    table.borderless ||
    body.rotation ||
    body.fill ||
    body.paragraphs.length < 4 ||
    body.paragraphs.some((p) => p.source !== "pdf")
  )
    return table;

  const xEnd = right(table),
    yEnd = bottom(table),
    yStart = yEnd - table.rows[start];
  const inside = (r: Rule) =>
    Math.min(r.x1, r.x2) > table.x + 1 &&
    Math.max(r.x1, r.x2) < xEnd - 1 &&
    Math.min(r.y1, r.y2) > yStart + 1 &&
    Math.max(r.y1, r.y2) < yEnd - 1;
  const strokes = rules.filter((r) => !r.dashed && inside(r));
  const lines = strokes
    .filter(horizontal)
    .map((r) => ({
      left: Math.min(r.x1, r.x2),
      right: Math.max(r.x1, r.x2),
      y: (r.y1 + r.y2) / 2,
      color: r.color ?? "000000",
      thickness: r.thickness ?? 0.5,
    }))
    .sort((a, b) => a.y - b.y);
  const long = lines.filter((l) => l.right - l.left >= table.width * 0.65);
  if (long.length < 4) return table;
  const matched = long.map((l) =>
    lines.filter(
      (r) =>
        near(r.y, l.y) &&
        r.left >= l.right + 3 &&
        r.right - r.left >= table.width * 0.07 &&
        r.right - r.left <= table.width * 0.25
    )
  );
  if (matched.some((rs) => rs.length !== 1)) return table;
  const pairs = matched.map((rs) => rs[0]);
  const [description] = long,
    [amount] = pairs;
  const consistent = (rs: typeof lines, reference: typeof description) =>
    rs.every(
      (r) => near(r.left, reference.left) && near(r.right, reference.right)
    );
  if (!consistent(long, description) || !consistent(pairs, amount))
    return table;

  // Allow a closing box, with its top on or just below the preceding boundary.
  const unmatched = lines.filter(
    (l) => !long.includes(l) && !pairs.includes(l)
  );
  const last = pairs.at(-1)!,
    previous = pairs.at(-2)!;
  const sides = strokes.filter(vertical);
  const boxTop = unmatched[0];
  const closingBox =
    unmatched.length === 1 &&
    consistent(unmatched, amount) &&
    boxTop.y >= previous.y - 0.5 &&
    boxTop.y <= previous.y + 4 &&
    [amount.left, amount.right].every((x) =>
      sides.some(
        (r) =>
          near(r.x1, x) &&
          near(Math.min(r.y1, r.y2), boxTop.y) &&
          near(Math.max(r.y1, r.y2), last.y)
      )
    );
  if (
    closingBox
      ? sides.length !== 2
      : unmatched.length !== 0 || sides.length !== 0
  )
    return table;

  const boundaries = [yStart, ...long.map((l) => l.y), yEnd];
  const fieldRows = long.map((line, i) => {
    const top = boundaries[i];
    return body.paragraphs.filter(
      (p) =>
        p.y >= top - 0.5 &&
        bottom(p) <= line.y + 0.5 &&
        p.x >= description.left - 0.5 &&
        right(p) <= description.right + 0.5
    );
  });
  // A rule that cuts through prose is not a row boundary.
  if (
    fieldRows.some((row) => !row.length) ||
    fieldRows.flat().length !== body.paragraphs.length ||
    new Set(fieldRows.flat()).size !== body.paragraphs.length
  )
    return table;

  const original = [table.x];
  table.columns.forEach((width) => original.push(original.at(-1)! + width));
  const edges = [...original];
  const formEdges = [
    table.x,
    description.left,
    description.right,
    amount.left,
    amount.right,
    xEnd,
  ].map((x) => {
    const existing = edges.find((edge) => near(edge, x));
    if (existing !== undefined) return existing;
    edges.push(x);
    return x;
  });
  edges.sort((a, b) => a - b);
  if (
    edges.length > 42 ||
    formEdges.some((x, i) => i > 0 && x <= formEdges[i - 1])
  )
    return table;
  const columnIndex = (x: number) => edges.indexOf(x);
  const cells: TableCellModel[] = table.cells
    .filter((c) => c !== body)
    .map((c) => {
      const from = columnIndex(original[c.column]),
        to = columnIndex(original[c.column + c.columnSpan]);
      return { ...c, column: from, columnSpan: to - from };
    });
  const outline = table.border ?? { color: "000000", thickness: 0.5 };
  for (let i = 0; i < boundaries.length - 1; i++) {
    for (let j = 0; j < formEdges.length - 1; j++) {
      const field = j === 3,
        prose = j === 1;
      const previousBorder = prose
        ? long[i - 1]
        : field
          ? pairs[i - 1]
          : undefined;
      const nextBorder = prose ? long[i] : field ? pairs[i] : undefined;
      const boxed = field && closingBox && i === long.length - 1;
      const paragraphs = prose ? (fieldRows[i] ?? []) : [];
      const inputRun = field && fieldRows[i]?.[0]?.runs[0];
      const leftPad = body.padding?.left ?? 3;
      let cursor = boundaries[i];
      cells.push({
        row: start + i,
        column: columnIndex(formEdges[j]),
        rowSpan: 1,
        columnSpan: columnIndex(formEdges[j + 1]) - columnIndex(formEdges[j]),
        padding: inputRun ? { left: 2, right: 2 } : { left: 0, right: 0 },
        ...(prose && { preserveParagraphSpacing: true }),
        ...(inputRun && {
          inputStyle: { font: inputRun.font, size: inputRun.size },
          verticalAlign: "bottom" as const,
        }),
        paragraphs: paragraphs.map((p) => {
          const before = Math.max(0, p.y - cursor);
          cursor =
            Math.max(cursor, p.y) +
            (p.lineCount ?? 1) *
              Math.max(p.lineHeight, ...p.runs.map((r) => r.size));
          return {
            ...p,
            indent: p.indent + table.x + leftPad - formEdges[j],
            before,
          };
        }),
        borders: {
          top: i === 0 ? outline : (previousBorder ?? null),
          bottom: i === long.length ? outline : (nextBorder ?? null),
          left: j === 0 ? outline : boxed ? last : null,
          right: j === formEdges.length - 2 ? outline : boxed ? last : null,
        },
      });
    }
  }
  return {
    ...table,
    columns: edges.slice(1).map((x, i) => x - edges[i]),
    rows: [
      ...table.rows.slice(0, start),
      ...boundaries.slice(1).map((y, i) => y - boundaries[i]),
    ],
    cells,
  };
}

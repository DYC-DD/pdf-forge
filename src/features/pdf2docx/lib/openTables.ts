import type { Rule, TableModel, TextSpan } from "../types";
import {
  bottom,
  bounds,
  horizontal,
  median,
  right,
  vertical,
} from "./geometry";
import { buildLines, groupParagraphs } from "./paragraphs";
import { detectTables } from "./tables";

// Some borderless forms draw a separate horizontal segment under every
// cell. Repeated joins identify the columns even under a multiline header.
function segmentedTables(rules: Rule[], spans: TextSpan[], size: number) {
  const tables: TableModel[] = [];
  const used = new Set<string>();
  const rows = new Map<number, Rule[]>();
  for (const rule of rules.filter(horizontal)) {
    const y = Math.round(rule.y1 * 2);
    if (!rows.has(y)) rows.set(y, []);
    rows
      .get(y)!
      .push(rule.x1 < rule.x2 ? rule : { ...rule, x1: rule.x2, x2: rule.x1 });
  }
  const groups = new Map<string, Rule[][]>();
  for (const row of rows.values()) {
    if (row.length < 3 || row.length > 40) continue;
    row.sort((a, b) => a.x1 - b.x1);
    if (
      row.some(
        (r, i) =>
          r.x2 - r.x1 < size * 2 ||
          (i > 0 && Math.abs(row[i - 1].x2 - r.x1) > 1)
      )
    )
      continue;
    const key = [...row.map((r) => r.x1), row[row.length - 1].x2]
      .map(Math.round)
      .join(",");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  for (const group of groups.values()) {
    if (group.length < 4 || group.length > 100) continue;
    group.sort((a, b) => a[0].y1 - b[0].y1);
    const first = group[0],
      left = first[0].x1,
      end = first[first.length - 1].x2;
    const top = first[0].y1,
      last = group[group.length - 1][0].y1;
    const xs = [...first.map((r) => r.x1), end];
    const within = spans.filter(
      (s) =>
        s.source === "pdf" &&
        !used.has(s.id) &&
        s.x >= left - 1 &&
        right(s) <= end + 1
    );
    let start = top;
    for (const span of within
      .filter((s) => s.y < top - 1)
      .sort((a, b) => b.y - a.y)) {
      if (start - bottom(span) > size * 0.85) break;
      start = Math.min(start, span.y);
    }
    if (
      top - start < size * 0.7 ||
      rules.some(
        (r) =>
          vertical(r) &&
          r.x1 >= left - 1 &&
          r.x1 <= end + 1 &&
          Math.max(r.y1, r.y2) >= start &&
          Math.min(r.y1, r.y2) <= last
      )
    )
      continue;
    const content = within.filter(
      (s) => s.y >= start - 1 && bottom(s) <= last + 1
    );
    if (
      spans.some(
        (s) =>
          s.x < end - 1 &&
          right(s) > left + 1 &&
          s.y < last - 1 &&
          bottom(s) > start + 1 &&
          (s.x < left - 1 ||
            right(s) > end + 1 ||
            s.y < start - 1 ||
            bottom(s) > last + 1 ||
            used.has(s.id))
      ) ||
      content.some(
        (s) =>
          xs.some((x) => s.x < x - 1 && right(s) > x + 1) ||
          group.some(([r]) => s.y < r.y1 - 1 && bottom(s) > r.y1 + 1)
      )
    )
      continue;
    // Supply virtual edges only for cell assignment. Export exactly the
    // horizontal strokes present in the source.
    const grid = detectTables(
      [
        { x1: left, x2: end, y1: start, y2: start },
        ...group.flat(),
        ...xs.map((x) => ({ x1: x, x2: x, y1: start, y2: last })),
      ],
      content,
      size
    );
    const table = grid.tables[0];
    if (
      !table ||
      grid.used.size !== content.length ||
      table.cells.length !== first.length * group.length ||
      table.cells.some((cell) => !cell.paragraphs.length) ||
      table.rows.some(
        (_, row) =>
          row > 0 &&
          table.cells.filter(
            (c) =>
              c.row === row &&
              c.paragraphs.some((p) => p.runs.some((r) => /\d/u.test(r.text)))
          ).length < 2
      )
    )
      continue;
    table.borderless = true;
    table.horizontalBorders = group.map(([rule], i) => ({
      boundary: i + 1,
      color: rule.color ?? "000000",
      thickness: rule.thickness ?? 0.5,
    }));
    tables.push(table);
    grid.used.forEach((id) => used.add(id));
  }
  return { tables, used };
}

// Academic numeric tables often have a header separator and a bottom rule,
// but no vertical grid. Require repeated, aligned numeric rows between both
// rules so ordinary columns, captions, and underlined prose remain text.
export function detectOpenTables(
  rules: Rule[],
  spans: TextSpan[],
  bodySize: number
) {
  const { tables, used } = segmentedTables(rules, spans, bodySize);
  const separators = rules
    .filter(horizontal)
    .filter((rule) => Math.abs(rule.x2 - rule.x1) > bodySize * 8)
    .sort((a, b) => a.y1 - b.y1);
  const numeric = /^(?:[-−–—]|[+−-]?\d[\d,.]*(?:[%x×])?)$/u;
  for (const top of separators) {
    const left = Math.min(top.x1, top.x2),
      end = Math.max(top.x1, top.x2);
    const lower = separators.find(
      (rule) =>
        rule.y1 > top.y1 + bodySize * 2 &&
        Math.abs(Math.min(rule.x1, rule.x2) - left) < bodySize * 2 &&
        Math.abs(Math.max(rule.x1, rule.x2) - end) < bodySize * 2
    );
    if (
      !lower ||
      rules.some(
        (rule) =>
          vertical(rule) &&
          rule.x1 >= left - 2 &&
          rule.x1 <= end + 2 &&
          Math.min(rule.y1, rule.y2) < lower.y1 &&
          Math.max(rule.y1, rule.y2) > top.y1
      )
    )
      continue;
    const content = spans.filter(
      (span) =>
        !used.has(span.id) &&
        span.source === "pdf" &&
        span.y >= top.y1 - 1 &&
        bottom(span) <= lower.y1 + 1 &&
        span.x >= left - 1 &&
        right(span) <= end + 1
    );
    const rows = buildLines(content, true);
    if (rows.length < 3 || rows.length > 100) continue;
    const size = median(content.map((span) => span.size));
    if (
      rows.some(
        (row, index) =>
          row.spans.length < 3 ||
          row.spans.filter((span) => numeric.test(span.text.trim())).length <
            Math.max(2, row.spans.length * 0.6) ||
          (index > 0 && row.baseline - rows[index - 1].baseline > size * 1.8)
      )
    )
      continue;
    const header = buildLines(
      spans.filter(
        (span) =>
          !used.has(span.id) &&
          span.source === "pdf" &&
          span.x >= left - 1 &&
          right(span) <= end + 1 &&
          bottom(span) <= top.y1 + 1 &&
          span.y >= top.y1 - size * 1.8
      ),
      true
    );
    if (header.length !== 1 || header[0].spans.length < 2) continue;
    const allRows = [...header, ...rows];
    const allSpans = allRows.flatMap((row) => row.spans);
    const intervals: { x: number; end: number }[] = [];
    for (const span of [...allSpans].sort((a, b) => a.x - b.x)) {
      const previous = intervals[intervals.length - 1];
      if (previous && span.x - previous.end < size * 0.5)
        previous.end = Math.max(previous.end, right(span));
      else intervals.push({ x: span.x, end: right(span) });
    }
    if (intervals.length < 3 || intervals.length > 20) continue;
    const xs = [
      left,
      ...intervals
        .slice(1)
        .map((interval, index) => (interval.x + intervals[index].end) / 2),
      end,
    ];
    const cellIndex = (span: TextSpan) =>
      xs.findIndex(
        (x, index) =>
          index < xs.length - 1 &&
          span.x >= x - 1 &&
          right(span) <= xs[index + 1] + 1
      );
    // Every data row must populate the same columns. Sparse forms and prose
    // with coincidental whitespace are deliberately left to the normal flow.
    if (
      allSpans.some((span) => cellIndex(span) < 0) ||
      rows.some(
        (row) => new Set(row.spans.map(cellIndex)).size !== intervals.length
      )
    )
      continue;
    const ys = [
      header[0].y,
      top.y1,
      ...rows.slice(1).map((row, index) => (row.y + bottom(rows[index])) / 2),
      lower.y1,
    ];
    const table: TableModel = {
      kind: "table",
      x: left,
      y: ys[0],
      width: end - left,
      height: lower.y1 - ys[0],
      before: 0,
      columns: xs.slice(1).map((x, index) => x - xs[index]),
      rows: ys.slice(1).map((y, index) => y - ys[index]),
      borderless: true,
      horizontalBorders: [
        {
          boundary: 1,
          color: top.color ?? "000000",
          thickness: top.thickness ?? 0.5,
        },
        {
          boundary: allRows.length,
          color: lower.color ?? "000000",
          thickness: lower.thickness ?? 0.5,
        },
      ],
      cells: [],
    };
    allRows.forEach((row, rowIndex) => {
      intervals.forEach((_, column) => {
        const entries = row.spans.filter((span) => cellIndex(span) === column);
        const region = {
          x: xs[column],
          y: ys[rowIndex],
          width: table.columns[column],
          height: table.rows[rowIndex],
        };
        const textBox = bounds(entries);
        const padding = {
          left: Math.max(0, Math.min(3, textBox.x - region.x)),
          right: Math.max(0, Math.min(3, right(region) - right(textBox))),
        };
        table.cells.push({
          row: rowIndex,
          column,
          rowSpan: 1,
          columnSpan: 1,
          padding,
          verticalAlign: "center",
          paragraphs: groupParagraphs(
            buildLines(entries, true),
            {
              ...region,
              x: region.x + padding.left,
              width: region.width - padding.left - padding.right,
            },
            bodySize,
            true
          ).map((paragraph) => ({
            ...paragraph,
            role: "body",
            before: 0,
            lineHeight: Math.max(
              size,
              Math.min(paragraph.lineHeight, region.height - 0.5)
            ),
          })),
        });
      });
    });
    tables.push(table);
    allSpans.forEach((span) => used.add(span.id));
  }
  return { tables, used };
}

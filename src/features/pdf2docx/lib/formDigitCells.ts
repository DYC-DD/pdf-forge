import type { Rule, TableCellModel, TableModel } from "../types";
import { bottom, median, vertical } from "./geometry";

const near = (a: number, b: number) => Math.abs(a - b) <= 0.75;

function boundaries(origin: number, sizes: number[]) {
  const result = [origin];
  for (const size of sizes) result.push(result.at(-1)! + size);
  return result;
}

// Short vertical strokes attached to a cell's bottom do not extend far
// enough to split it during grid detection. Restore the blank digit cells
// below the label while allowing neighboring cells to span the new row.
export function splitFormDigitCells(
  table: TableModel,
  rules: Rule[]
): TableModel {
  const outline = table.border;
  if (table.borderless || !outline) return table;
  const xs = boundaries(table.x, table.columns);
  const ys = boundaries(table.y, table.rows);
  const candidates = table.cells.flatMap((cell) => {
    if (
      cell.rotation ||
      cell.fill ||
      cell.borders ||
      cell.paragraphs.length !== 1
    )
      return [];
    const [label] = cell.paragraphs;
    if (
      label.source !== "pdf" ||
      label.lineCount !== 1 ||
      !label.runs.length ||
      label.runs.some((run) => run.tabBefore !== undefined || run.fraction)
    )
      return [];
    const columnEnd = cell.column + cell.columnSpan;
    const end = cell.row + cell.rowSpan;
    const x = xs[cell.column],
      right = xs[columnEnd],
      y = ys[cell.row],
      lower = ys[end];
    const ticks = rules
      .filter(
        (r) =>
          vertical(r) &&
          !r.dashed &&
          r.x1 > x + 1 &&
          r.x1 < right - 1 &&
          near(Math.max(r.y1, r.y2), lower) &&
          Math.min(r.y1, r.y2) >= bottom(label) - 0.5 &&
          Math.abs(r.y2 - r.y1) >= 5 &&
          Math.abs(r.y2 - r.y1) <= (lower - y + 1) / 2
      )
      .sort((a, b) => a.x1 - b.x1);
    if (ticks.length < 4 || ticks.length > 14) return [];
    const columns = [
      cell.column,
      ...ticks.map((r) =>
        xs.findIndex(
          (v, i) => i > cell.column && i < columnEnd && near(v, r.x1)
        )
      ),
      columnEnd,
    ];
    if (columns.slice(1).some((col, i) => col <= columns[i])) return [];
    const widths = columns.slice(1).map((col, i) => xs[col] - xs[columns[i]]);
    const typical = median(widths);
    if (
      typical < 7 ||
      typical > 25 ||
      widths.some((w) => Math.abs(w - typical) > typical * 0.16)
    )
      return [];
    const tops = ticks.map((r) => Math.min(r.y1, r.y2));
    if (Math.max(...tops) - Math.min(...tops) > 6.5) return [];
    const paint = ticks.map((r) => ({
      color: r.color ?? outline.color,
      thickness: r.thickness ?? outline.thickness,
    }));
    return [
      {
        cell,
        end,
        columns,
        tops,
        label,
        edges: [outline, ...paint, outline],
      },
    ];
  });

  const splits = new Map<number, number>();
  for (const end of new Set(candidates.map((c) => c.end))) {
    const group = candidates.filter((c) => c.end === end);
    const tops = group.flatMap((c) => c.tops);
    const earliest = Math.min(...tops),
      latest = Math.max(...tops);
    if (latest - earliest > 6.5) continue;
    // The minimum-height row must accommodate a glyph after typing.
    const inputHeight =
      Math.max(...group.flatMap((c) => c.label.runs.map((r) => r.size))) * 1.2;
    const split = Math.min((earliest + latest) / 2, ys[end] - inputHeight);
    if (
      split <= ys[end - 1] + 2 ||
      group.some((c) => split < bottom(c.label) + 1)
    )
      continue;
    splits.set(end, split);
  }
  if (!splits.size || table.rows.length + splits.size > 200) return table;
  const expanded = ys.flatMap((y, i) =>
    splits.has(i) ? [splits.get(i)!, y] : [y]
  );
  const cells = table.cells.flatMap<TableCellModel>((cell) => {
    const row = expanded.indexOf(ys[cell.row]);
    const end = cell.row + cell.rowSpan;
    const lastRow = expanded.indexOf(ys[end]);
    const tickCell = candidates.find((c) => c.cell === cell && splits.has(end));
    if (!tickCell) return [{ ...cell, row, rowSpan: lastRow - row }];
    const { columns, edges, label } = tickCell;
    const [run] = label.runs;
    return [
      {
        ...cell,
        row,
        rowSpan: lastRow - row - 1,
        verticalAlign: "top",
        borders: { top: outline, bottom: null, left: outline, right: outline },
      },
      ...columns.slice(1).map((col, index): TableCellModel => ({
        row: lastRow - 1,
        column: columns[index],
        rowSpan: 1,
        columnSpan: col - columns[index],
        paragraphs: [],
        padding: { left: 1, right: 1 },
        verticalAlign: "bottom",
        inputStyle: { font: run.font, size: run.size, align: "center" },
        borders: {
          top: null,
          bottom: outline,
          left: edges[index],
          right: edges[index + 1],
        },
      })),
    ];
  });
  return {
    ...table,
    rows: expanded.slice(1).map((y, i) => y - expanded[i]),
    cells,
  };
}

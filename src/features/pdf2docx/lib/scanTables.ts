import type { Box, RawPage, Rule, TableModel, TextSpan } from "../types";
import { bottom, containsBox, containsCenter, median, right } from "./geometry";
import { checkAbort, DOCX_LIMITS } from "./limits";
import { canRestore, type ScanLayers } from "./scanLayers";
import { cellBounds, detectTables } from "./tables";

function interior(box: Box, scale: number): Box {
  const inset = Math.ceil(scale);
  const x = Math.ceil(box.x * scale) + inset;
  const y = Math.ceil(box.y * scale) + inset;
  return {
    x,
    y,
    width: Math.floor(right(box) * scale) - inset - x,
    height: Math.floor(bottom(box) * scale) - inset - y,
  };
}

function dark(image: ImageData, x: number, y: number) {
  const i = (y * image.width + x) * 4;
  return image.data[i] + image.data[i + 1] + image.data[i + 2] < 480;
}

function colored(image: ImageData, x: number, y: number) {
  const i = (y * image.width + x) * 4;
  const r = image.data[i],
    g = image.data[i + 1],
    b = image.data[i + 2];
  return Math.max(r, g, b) - Math.min(r, g, b) > 45;
}

function hasMarks(area: Box, ink: ImageData) {
  for (let y = area.y; y < bottom(area); y++)
    for (let x = area.x; x < right(area); x++) {
      const i = (y * ink.width + x) * 4;
      if (Math.min(ink.data[i], ink.data[i + 1], ink.data[i + 2]) < 220)
        return true;
    }
  return false;
}

// A short divider within a single row can be below the page-wide stroke
// threshold. Require ink all the way between the two existing row edges.
function shortDividers(table: TableModel, ink: ImageData, scale: number) {
  const rules: Rule[] = [];
  for (const cell of table.cells) {
    const box = cellBounds(table, cell);
    if (box.height >= 38 || box.height < 10) continue;
    const area = interior(box, scale);
    let start = -1;
    for (let x = area.x; x <= right(area); x++) {
      let hits = 0;
      for (let y = area.y; y < bottom(area); y++) if (dark(ink, x, y)) hits++;
      if (hits >= area.height * 0.94) {
        if (start < 0) start = x;
      } else if (start >= 0) {
        const mid = (start + x) / (2 * scale);
        if (mid > box.x + 8 && mid < right(box) - 8 && x - start <= 2 * scale)
          rules.push({ x1: mid, x2: mid, y1: box.y, y2: bottom(box) });
        start = -1;
      }
    }
  }
  return rules;
}

// Only replace a cell if the reading accounts for its ink. This also catches
// missed continuation lines, detached punctuation and partial OCR amounts.
function reliableCell(spans: TextSpan[], lineHeight: number) {
  if (
    !spans.length ||
    spans.some(
      (s) =>
        s.sourceMismatch ||
        s.rotation ||
        s.height > lineHeight ||
        (s.confidence ?? 0) < 70
    )
  )
    return false;
  const chars = spans.reduce((n, s) => n + s.text.length, 0);
  return (
    spans.reduce((n, s) => n + s.text.length * (s.confidence ?? 0), 0) >=
    chars * 88
  );
}

function coveredInk(
  area: Box,
  spans: TextSpan[],
  ink: ImageData,
  scale: number
) {
  const boxes = spans.map((s) => {
    // OCR boxes for Han glyphs can cover only the central radical.
    const pad = s.size * (/\p{Script=Han}/u.test(s.text) ? 0.55 : 0.25);
    return {
      left: (s.x - pad) * scale,
      right: (right(s) + pad) * scale,
      top: (s.y - s.size * 0.2) * scale,
      bottom: (bottom(s) + s.size * 0.2) * scale,
    };
  });
  const columns = new Uint8Array(area.width);
  const rows = new Uint32Array(area.height);
  let count = 0,
    missed = 0;
  for (let y = area.y; y < bottom(area); y++)
    for (let x = area.x; x < right(area); x++) {
      if (!dark(ink, x, y)) continue;
      count++;
      columns[x - area.x] = 1;
      rows[y - area.y]++;
      if (
        !boxes.some(
          (b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom
        )
      )
        missed++;
    }
  // Reject an OCR box that swallowed a second line. Numeric identifiers
  // also need one distinct ink band per digit (a missed underscore is ink).
  const text = spans
    .map((s) => s.text)
    .join("")
    .replace(/\s/gu, "");
  if (/^\d+$/u.test(text)) {
    const bands = columns.reduce(
      (n, v, i) => n + Number(v && !columns[i - 1]),
      0
    );
    if (bands !== text.length) return false;
  }
  let last = -1;
  const gap = Math.max(2, median(spans.map((s) => s.height)) * scale * 0.16);
  for (let y = 0; y < rows.length; y++) {
    if (!rows[y]) continue;
    if (last >= 0 && y - last > gap) return false;
    last = y;
  }
  return count > 0 && missed <= Math.max(2, count * 0.005);
}

async function cellImage(
  original: ImageData,
  area: Box,
  scale: number,
  id: string
) {
  const crop = document.createElement("canvas");
  crop.width = area.width;
  crop.height = area.height;
  try {
    crop
      .getContext("2d")!
      .putImageData(
        original,
        -area.x,
        -area.y,
        area.x,
        area.y,
        area.width,
        area.height
      );
    const blob = await new Promise<Blob | null>((resolve) =>
      crop.toBlob(resolve, "image/png")
    );
    if (!blob) throw new Error("無法保留掃描表格的儲存格影像。");
    return {
      kind: "image" as const,
      id,
      before: 0,
      x: area.x / scale,
      y: area.y / scale,
      width: area.width / scale,
      height: area.height / scale,
      data: new Uint8Array(await blob.arrayBuffer()),
    };
  } finally {
    crop.width = crop.height = 0;
  }
}

// Only promote closed grids. An outer frame, an open form and a single
// decorative rule cannot justify clearing a rectangle from the page.
function closedGrid(table: TableModel, ink: ImageData, scale: number) {
  if (
    table.cells.length > 256 ||
    Math.min(...table.rows, ...table.columns) < 9 ||
    !containsBox(
      {
        x: 2,
        y: 2,
        width: ink.width / scale - 4,
        height: ink.height / scale - 4,
      },
      table
    )
  )
    return false;
  const edge = (a: number, b: number, position: number, vertical: boolean) => {
    const p = Math.round(position * scale),
      radius = Math.ceil(scale * 0.7);
    let gaps = 0;
    for (let i = Math.ceil(a * scale); i < b * scale; i++) {
      // Preserve a seal touching a border. If color crosses the line,
      // splitting the mark between movable cells would damage it.
      const before = p - radius,
        after = p + radius;
      if (
        vertical
          ? colored(ink, before, i) && colored(ink, after, i)
          : colored(ink, i, before) && colored(ink, i, after)
      )
        return false;
      let hit = false;
      for (let j = p - radius; j <= p + radius; j++) {
        const x = vertical ? j : i,
          y = vertical ? i : j;
        if (x < 0 || y < 0 || x >= ink.width || y >= ink.height) continue;
        if (dark(ink, x, y)) hit = true;
      }
      if (!hit && ++gaps > (b - a) * scale * 0.05) return false;
    }
    return true;
  };
  // Continuing uprights indicate a partial grid whose next horizontal
  // separator was too faint to detect. Keep the connected form together.
  for (const y of [table.y, bottom(table)]) {
    const end = y === table.y ? y - 7 : y + 7;
    if (
      [table.x, right(table)].every((x) =>
        edge(Math.min(y, end), Math.max(y, end), x, true)
      )
    )
      return false;
  }
  return table.cells.every((cell) => {
    const box = cellBounds(table, cell);
    // A missed interior ruling would combine two different records.
    const area = interior(box, scale);
    const columns = new Uint32Array(area.width);
    for (let y = area.y; y < bottom(area); y++) {
      let hits = 0;
      for (let x = area.x; x < right(area); x++)
        if (dark(ink, x, y)) {
          hits++;
          columns[x - area.x]++;
        }
      if (
        y > area.y + scale &&
        y < bottom(area) - scale &&
        hits > area.width * 0.9
      )
        return false;
    }
    if (
      columns.some(
        (hits, x) =>
          x > scale && x < area.width - scale && hits > area.height * 0.9
      )
    )
      return false;
    return (
      edge(box.x, right(box), box.y, false) &&
      edge(box.x, right(box), bottom(box), false) &&
      edge(box.y, bottom(box), box.x, true) &&
      edge(box.y, bottom(box), right(box), true)
    );
  });
}

/** Transfer confirmed text and uncertain source crops into the same native
 * grid. Commit the background change only after the entire table is ready. */
export async function restoreScanTables(
  page: RawPage,
  layers: ScanLayers,
  original: ImageData,
  context: CanvasRenderingContext2D,
  scale: number,
  editable: Set<string>,
  signal?: AbortSignal
) {
  const spans = page.spans.map((span) => ({ ...span, matchScanWidth: true }));
  const size = median(spans.map((span) => span.size));
  const initial = detectTables(page.rules, spans, size).tables;
  const extra = initial.flatMap((table) =>
    shortDividers(table, layers.ink, scale)
  );
  if (extra.length + page.rules.length > DOCX_LIMITS.rulesPerPage) return [];
  const tables = extra.length
    ? detectTables([...page.rules, ...extra], spans, size).tables
    : initial;
  const accepted: TableModel[] = [];
  for (const table of tables) {
    if (!closedGrid(table, layers.ink, scale)) continue;
    const inside = spans.filter((s) => containsCenter(table, s));
    const byId = new Map(inside.map((s) => [s.id, s]));
    const ids = new Set<string>();
    const rows = new Set<number>(),
      columns = new Set<number>();
    for (const cell of table.cells) {
      const box = cellBounds(table, cell),
        area = interior(box, scale);
      const words = cell.paragraphs.flatMap((p) =>
        p.ids.map((id) => byId.get(id)!)
      );
      const p = cell.paragraphs[0];
      if (
        cell.paragraphs.length !== 1 ||
        p.lineCount !== 1 ||
        p.lineHeight > box.height - 1 ||
        !words.every((s) => containsBox(box, s, 0.5)) ||
        !reliableCell(words, p.lineHeight) ||
        !canRestore(area, layers) ||
        !coveredInk(area, words, layers.ink, scale)
      ) {
        cell.paragraphs = [];
        continue;
      }
      rows.add(cell.row);
      columns.add(cell.column);
      words.forEach((s) => ids.add(s.id));
      cell.verticalAlign = "center";
    }
    if (
      rows.size < 2 ||
      columns.size < 2 ||
      inside.some((s) => editable.has(s.id) && !ids.has(s.id))
    )
      continue;
    // Flowing text or another promoted grid beside this one would stack
    // vertically in Word and displace the fixed background below it.
    if (
      spans.some(
        (s) =>
          editable.has(s.id) &&
          !byId.has(s.id) &&
          s.y < bottom(table) &&
          bottom(s) > table.y
      ) ||
      accepted.some(
        (other) => other.y < bottom(table) && bottom(other) > table.y
      )
    )
      continue;
    for (const cell of table.cells) {
      if (cell.paragraphs.length) continue;
      checkAbort(signal);
      const area = interior(cellBounds(table, cell), scale);
      // Keep empty form fields available for typing, including their paper.
      if (canRestore(area, layers) && !hasMarks(area, layers.ink)) continue;
      cell.scanImage = await cellImage(
        original,
        area,
        scale,
        [page.number, "cell", accepted.length, cell.row, cell.column].join(":")
      );
      cell.padding = { left: 0, right: 0 };
      cell.verticalAlign = "center";
    }
    const x = Math.floor((table.x - 1) * scale),
      y = Math.floor((table.y - 1) * scale);
    const width = Math.ceil((right(table) + 1) * scale) - x;
    const height = Math.ceil((bottom(table) + 1) * scale) - y;
    // Erase neutral ruling ink, retaining color along the frame and joins.
    // Each interior below is then supplied by either paper or an inline crop.
    const frame = context.getImageData(x, y, width, height);
    for (let j = 0; j < height; j++)
      for (let i = 0; i < width; i++) {
        if (colored(layers.ink, x + i, y + j)) continue;
        const offset = (j * width + i) * 4;
        frame.data.fill(255, offset, offset + 4);
      }
    context.putImageData(frame, x, y);
    for (const cell of table.cells) {
      const area = interior(cellBounds(table, cell), scale);
      if (cell.scanImage) {
        context.fillRect(area.x, area.y, area.width, area.height);
        continue;
      }
      context.putImageData(
        layers.paper,
        0,
        0,
        area.x,
        area.y,
        area.width,
        area.height
      );
    }
    ids.forEach((id) => editable.add(id));
    accepted.push(table);
  }
  return accepted;
}

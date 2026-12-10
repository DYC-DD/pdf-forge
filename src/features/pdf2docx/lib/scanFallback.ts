import type { RawPage, TextSpan } from "../types";
import { bottom, bounds, median, right } from "./geometry";
import { checkAbort } from "./limits";
import { buildLines } from "./paragraphs";
import { createScanFontMatcher } from "./scanFont";
import { canRestore, replacementBox, type ScanLayers } from "./scanLayers";
import { scanParagraphs } from "./scanParagraphs";
import { restoreScanTables } from "./scanTables";

type ScanMode = "strict" | "layered";
// A side label may share an OCR line with a numbered clause across a
// vertical divider. Group paragraphs within each column so its indented
// continuation cannot be promoted on its own when the clause is rejected.
function layeredParagraphs(page: RawPage) {
  const dividers = page.rules.filter((r) => Math.abs(r.x1 - r.x2) <= 2);
  const columns = new Map<number, TextSpan[]>();
  for (const span of page.spans) {
    let left = -Infinity;
    for (const rule of dividers)
      if (
        rule.x1 < span.x &&
        Math.min(rule.y1, rule.y2) <= span.y &&
        Math.max(rule.y1, rule.y2) >= bottom(span)
      )
        left = Math.max(left, rule.x1);
    const column = columns.get(left) ?? [];
    column.push(span);
    columns.set(left, column);
  }
  return Array.from(columns.values()).flatMap((spans) =>
    scanParagraphs(buildLines(spans, true), page.rules)
  );
}

/** Keep uncertain recognition and artwork as pixels; clear only reliable rows.
 * The retained layer is page anchored, so it cannot add height to Word's flow.
 * Confidence is a selection heuristic, never a claim of text correctness.
 */
export function editableScanLines(
  page: RawPage,
  image: { data: Uint8ClampedArray; width: number; height: number },
  scale: number,
  mode: ScanMode = "strict"
): TextSpan[][] {
  const lines = buildLines(
    page.spans.filter((span) => !span.rasterized),
    true
  );
  const size = median(lines.map((line) => line.size));
  return lines
    .filter((line) => {
      let weight = 0,
        confidence = 0,
        uncertain = 0;
      for (const span of line.spans) {
        if (span.sourceMismatch) return false;
        const count = Array.from(span.text.trim()).length;
        weight += count;
        confidence += count * (span.confidence ?? 0);
        if ((span.confidence ?? 0) < 60) {
          // Without strict glyph matching, a single misread letter or digit
          // can pass the weighted average on a long line.
          if (mode === "layered" && /[\p{L}\p{N}]/u.test(span.text))
            return false;
          uncertain += count;
        }
      }
      if (
        !weight ||
        confidence / weight < 88 ||
        uncertain / weight > 0.05 ||
        line.size < size * 0.65 ||
        line.size > size * 1.8 ||
        line.height > line.size * 1.6
      )
        return false;
      // A crop must never erase a neighboring row, grid, underline, or artwork.
      if (
        lines.some(
          (other) =>
            other !== line &&
            Math.min(bottom(line), bottom(other)) - Math.max(line.y, other.y) >
              Math.min(line.height, other.height) * 0.25
        )
      )
        return false;
      if (
        page.rules.some(
          (rule) =>
            Math.min(rule.y1, rule.y2) <= bottom(line) + 2 &&
            Math.max(rule.y1, rule.y2) >= line.y - 2 &&
            Math.min(rule.x1, rule.x2) <= right(line) + 2 &&
            Math.max(rule.x1, rule.x2) >= line.x - 2
        )
      )
        return false;
      const x0 = Math.max(0, Math.floor(line.x * scale)),
        y0 = Math.max(0, Math.floor(line.y * scale)),
        x1 = Math.min(image.width, Math.ceil(right(line) * scale)),
        y1 = Math.min(image.height, Math.ceil(bottom(line) * scale));
      let colored = 0,
        paper = 0,
        samples = 0;
      for (let y = y0; y < y1; y += 2)
        for (let x = x0; x < x1; x += 2) {
          const i = (y * image.width + x) * 4;
          const r = image.data[i],
            g = image.data[i + 1],
            b = image.data[i + 2];
          samples++;
          if (Math.max(r, g, b) - Math.min(r, g, b) > 28) colored++;
          if (Math.min(r, g, b) > 215) paper++;
        }
      if (!samples || colored / samples >= 0.002 || paper / samples <= 0.6)
        return false;
      // Detect ink omitted by OCR (a clause marker or the last word). Never
      // erase a partial row and leave fragments beside replacement text.
      let ink = 0,
        unclaimed = 0;
      let left = image.width * 0.04,
        end = image.width * 0.96;
      if (mode === "layered") {
        left = 0;
        end = image.width;
        // Check the entire writing area between enclosing vertical rules.
        // Ink in an adjacent column belongs to a different field.
        for (const rule of page.rules) {
          if (
            Math.abs(rule.x1 - rule.x2) > 2 ||
            Math.min(rule.y1, rule.y2) > line.y ||
            Math.max(rule.y1, rule.y2) < bottom(line)
          )
            continue;
          const gap = (rule.thickness ?? 1) / 2 + 2;
          if (rule.x1 < line.x) left = Math.max(left, (rule.x1 + gap) * scale);
          if (rule.x1 > right(line))
            end = Math.min(end, (rule.x1 - gap) * scale);
        }
      }
      // CJK word boxes often cover only the central strokes. Allow narrow
      // gaps inside a run, but never claim ink beyond the area we clear.
      const cjk =
        mode === "layered" &&
        line.spans.some((span) => /\p{Script=Han}/u.test(span.text));
      const padding = cjk ? Math.max(3, line.size * scale * 0.35) : 3;
      for (let y = y0; y < y1; y += 2)
        for (let x = Math.floor(left); x < end; x += 2) {
          const i = (y * image.width + x) * 4;
          if (image.data[i] + image.data[i + 1] + image.data[i + 2] >= 480)
            continue;
          ink++;
          if (
            x < x0 - 3 ||
            x > x1 + 3 ||
            !line.spans.some(
              (span) =>
                x >= span.x * scale - padding &&
                x <= right(span) * scale + padding
            )
          )
            unclaimed++;
        }
      return (
        (mode === "strict" || ink > 0) && unclaimed <= Math.max(4, ink * 0.025)
      );
    })
    .map((line) => line.spans);
}

export async function retainUncertainScan(
  canvas: HTMLCanvasElement,
  original: ImageData,
  scale: number,
  page: RawPage,
  signal?: AbortSignal,
  mode: ScanMode = "strict",
  layers?: ScanLayers
): Promise<void> {
  const context = canvas.getContext("2d");
  if (!context) return;
  const input = layers?.ink ?? original;
  const matchFont = createScanFontMatcher(input, scale, mode === "strict");
  const candidates = editableScanLines(page, input, scale, mode).filter(
    (spans) => {
      if (layers && !canRestore(replacementBox(bounds(spans), scale), layers))
        return false;
      const font = matchFont(spans);
      if (!font && mode === "strict") return false;
      if (font)
        spans.forEach((span) => {
          span.font = font;
        });
      return true;
    }
  );
  const candidateIds = new Set(candidates.flat().map((span) => span.id));
  // The background route must honor the same complete-paragraph decision as
  // local crops. A reliable line cannot revive part of a rejected paragraph.
  const paragraphs = layers
    ? layeredParagraphs(page)
    : scanParagraphs(buildLines(page.spans, true), page.rules);
  const editable = paragraphs
    .filter(({ lines }) => {
      if (mode !== "layered") return true;
      // A hanging continuation can be split off by an adjacent vertical
      // label. Keep the original if a parenthetical clause is incomplete.
      const text = lines
        .flatMap((line) => line.spans.map((span) => span.text))
        .join("")
        .normalize("NFKC");
      return (
        (text.match(/\(/gu)?.length ?? 0) === (text.match(/\)/gu)?.length ?? 0)
      );
    })
    .filter((paragraph) =>
      paragraph.lines.every((line) =>
        line.spans.every((span) => candidateIds.has(span.id))
      )
    )
    .flatMap((paragraph) => paragraph.lines.map((line) => line.spans));
  const ids = new Set(editable.flat().map((span) => span.id));
  context.putImageData(original, 0, 0);
  context.fillStyle = "#ffffff";
  for (const spans of editable) {
    // Clear contiguous text, including antialiasing around its word boxes.
    // Leave wide gaps between fields intact (signatures/checkboxes may live there).
    for (const line of buildLines(spans)) {
      const box = bounds(line.spans);
      if (layers) {
        const { x, y, width, height } = replacementBox(box, scale);
        context.putImageData(layers.paper, 0, 0, x, y, width, height);
        continue;
      }
      context.fillRect(
        box.x * scale - 3,
        box.y * scale - 3,
        box.width * scale + 6,
        box.height * scale + 6
      );
    }
  }
  if (layers) {
    const tables = await restoreScanTables(
      page,
      layers,
      original,
      context,
      scale,
      ids,
      signal
    );
    if (tables.length) {
      page.scanTables = tables;
      const cells = tables.flatMap((table) => table.cells);
      const pictures = cells.filter((cell) => cell.scanImage).length;
      page.issues.push({
        page: page.number,
        code: "scan-table",
        severity: "review",
        message: `已重建 ${tables.length} 個表格，${cells.length - pictures} 格可輸入文字，${pictures} 格保留原圖。請核對金額和欄位。`,
      });
    }
  }
  checkAbort(signal);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.96)
  );
  if (!blob) throw new Error("無法保留掃描原稿影像。");
  checkAbort(signal);
  page.spans.forEach((span) => {
    span.rasterized = !ids.has(span.id);
    if (mode === "layered" && !span.rasterized) span.matchScanWidth = true;
  });
  // Accepted grids own their cells. All other rules remain in the background.
  page.rules = [];
  // The full original layer also contains previously retained local crops.
  page.figures = [];
  page.issues = page.issues.filter(
    (issue) =>
      ![
        "scan-regions",
        "scan-graphics",
        "scan-editable",
        "scan-fallback",
      ].includes(issue.code)
  );
  page.figures.push({
    id: `${page.number}:scan-background`,
    x: 0,
    y: 0,
    width: page.width,
    height: page.height,
    data: new Uint8Array(await blob.arrayBuffer()),
    format: "jpg",
    overlay: true,
    behindText: true,
    role: "scan-background",
  });
  page.issues.push({
    page: page.number,
    code: "scan-fallback",
    severity: "review",
    message: page.scanTables?.length
      ? "已重建掃描表格，無法可靠辨識的區域保留原稿影像。請核對可編輯文字。"
      : editable.length
        ? `已保留 ${editable.length} 行可編輯文字；其餘無法可靠重建的文字、表格與圖像保留原稿影像。可編輯文字仍需核對。`
        : "此頁未找到能可靠重建的文字行，已完整保留原稿影像；本頁文字無法直接編輯。",
  });
}

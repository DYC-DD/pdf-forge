import type { RawPage, Rule, RuleBlock, TextSpan } from "../types";
import { splitFormAmountRows } from "./formAmountRows";
import { splitFormDigitCells } from "./formDigitCells";
import { reconstructFractions } from "./fractions";
import { containsCenter, horizontal, median, vertical } from "./geometry";
import { detectOpenTables } from "./openTables";
import { buildLines } from "./paragraphs";
import { detectTables } from "./tables";

// A rule inside a merged text item belongs to a word only when both ends
// match a measured paint run. Keep connected frame edges as graphics.
function matchPartialUnderlines(spans: TextSpan[], rules: Rule[]) {
  const consumed = new Set<Rule>();
  const verticals = rules.filter(vertical);
  for (const span of spans) {
    if (
      span.source !== "pdf" ||
      span.fraction ||
      !span.paintParts ||
      span.paintParts.map((p) => p.text).join("") !== span.text
    )
      continue;
    const nearby = rules.filter(
      (r) =>
        horizontal(r) &&
        Math.abs(r.y1 - r.y2) <= 0.5 &&
        (r.thickness ?? 0.5) <= span.size * 0.2 &&
        r.y1 > span.baseline &&
        r.y1 - span.baseline <= span.size * 0.32 &&
        Math.abs(r.x2 - r.x1) < span.width - 1
    );
    if (!nearby.length) continue;
    let x = span.x;
    span.paintParts = span.paintParts.map((part) => {
      const left = x;
      x += part.width;
      const matches = nearby.filter(
        (r) =>
          Math.abs(Math.min(r.x1, r.x2) - left) <= 0.5 &&
          Math.abs(Math.max(r.x1, r.x2) - x) <= 0.5
      );
      const [first, second] = matches;
      if (
        !first ||
        matches.length > 2 ||
        part.text !== part.text.trim() ||
        matches.some(
          (r) =>
            consumed.has(r) ||
            verticals.some(
              (v) =>
                (Math.abs(v.x1 - left) <= 0.5 || Math.abs(v.x1 - x) <= 0.5) &&
                r.y1 >= Math.min(v.y1, v.y2) - 0.5 &&
                r.y1 <= Math.max(v.y1, v.y2) + 0.5
            )
        )
      )
        return part;
      if (
        second &&
        (first.color !== second.color ||
          first.dashed ||
          second.dashed ||
          Math.abs(first.y1 - second.y1) < 0.5)
      )
        return part;
      for (const rule of matches) consumed.add(rule);
      return {
        ...part,
        underline: {
          type: second
            ? "double"
            : first.dashed
              ? "dash"
              : (first.thickness ?? 0) >= span.size * 0.1
                ? "thick"
                : "single",
          color: first.color ?? "000000",
        },
      };
    });
  }
  return consumed;
}

// Classify primitives before reading order or paragraph reconstruction. Each
// text span is claimed once; a grid owns its cells, and decoration stays out of
// body flow. This shared stage handles native PDFs and OCR geometry alike.
export function recurringFooterIds(pages: readonly RawPage[]): Set<string> {
  const groups = new Map<string, { pages: Set<number>; ids: string[] }>();
  for (const [index, page] of pages.entries())
    for (const span of page.spans) {
      if (
        span.hidden ||
        span.decorative ||
        !span.text.trim() ||
        span.y < page.height * 0.92
      )
        continue;
      const key = `${Math.round(page.width)}:${Math.round(page.height)}:${Math.round(span.x / 5)}:${Math.round(span.y / 5)}:${span.text.trim()}`;
      const group = groups.get(key) ?? { pages: new Set<number>(), ids: [] };
      group.pages.add(index);
      group.ids.push(span.id);
      groups.set(key, group);
    }
  return new Set(
    [...groups.values()]
      .filter((group) => group.pages.size >= 2)
      .flatMap((group) => group.ids)
  );
}

export function classifyPage(
  page: RawPage,
  recurring: ReadonlySet<string> = new Set()
) {
  const spans = page.spans
    .map((span) => ({ ...span }))
    .filter(
      (span) =>
        span.text.trim().length > 0 &&
        !span.decorative &&
        !span.hidden &&
        !span.rasterized &&
        Number.isFinite(span.x) &&
        Number.isFinite(span.y) &&
        span.size > 0
    );
  const bodySize = median(spans.map((span) => span.size));
  // A grid claims its text before footer detection so a bottom-row amount
  // cannot be mistaken for a page number.
  const { tables, used } = detectTables(
    page.rules,
    spans,
    bodySize,
    page.fills
  );
  for (let index = 0; index < tables.length; index++)
    tables[index] = splitFormDigitCells(
      splitFormAmountRows(tables[index], page.rules),
      page.rules
    );
  for (const table of page.scanTables ?? []) {
    tables.push(table);
    for (const cell of table.cells)
      for (const paragraph of cell.paragraphs)
        paragraph.ids.forEach((id) => used.add(id));
  }
  const openTables = detectOpenTables(
    page.rules,
    spans.filter((span) => !used.has(span.id)),
    bodySize
  );
  tables.push(...openTables.tables);
  openTables.used.forEach((id) => used.add(id));
  const unclaimed = spans.filter((span) => !used.has(span.id));
  // A publication date can put its month and year on separate footer lines.
  // Keep the year literal: a PAGE field would increment it after overflow.
  const months = unclaimed.filter((span) =>
    /^(?:January|February|March|April|May|June|July|August|September|October|November|December)$/iu.test(
      span.text.trim()
    )
  );
  const dateYears = new Set(
    unclaimed
      .filter(
        (year) =>
          /^\d{4}$/u.test(year.text.trim()) &&
          months.some(
            (month) =>
              month.y + month.height <= year.y + 0.5 &&
              year.y - month.y - month.height <= year.size &&
              Math.min(month.x + month.width, year.x + year.width) >
                Math.max(month.x, year.x)
          )
      )
      .map((span) => span.id)
  );
  const footerLine =
    page.source === "ocr"
      ? buildLines(unclaimed, true).find(
          (line) =>
            !line.spans.some((span) => dateYears.has(span.id)) &&
            /^\d{1,4}$/u.test(
              line.spans
                .map((span) => span.text)
                .join("")
                .trim()
            ) &&
            line.y > page.height * 0.88 &&
            line.width < page.width * 0.08 &&
            Math.abs(line.x + line.width / 2 - page.width / 2) <
              page.width * 0.08
        )
      : buildLines(unclaimed, true).find(
          (line) =>
            !line.spans.some((span) => dateYears.has(span.id)) &&
            line.y > page.height * 0.92 &&
            (/^\s*(?:第\s*\d{1,4}\s*頁(?:[，,]?\s*共\s*\d{1,4}\s*頁)?|page\s+\d{1,4}(?:\s+of\s+\d{1,4})?|\d{1,4}\s*[\/／]\s*\d{1,4})\s*$/iu.test(
              line.spans.map((span) => span.text).join("")
            ) ||
              line.spans.every(
                (span) =>
                  recurring.has(span.id) ||
                  (/^\d{1,4}$/u.test(span.text.trim()) &&
                    span.width < page.width * 0.08 &&
                    span.size <= bodySize * 1.4)
              ))
        );
  const footerIds = new Set(footerLine?.spans.map((span) => span.id));
  const outsideTables = page.rules.filter(
    (rule) =>
      !tables.some((table) =>
        containsCenter(
          table,
          {
            x: rule.x1,
            y: rule.y1,
            width: rule.x2 - rule.x1,
            height: rule.y2 - rule.y1,
          },
          4
        )
      )
  );
  const fractions = reconstructFractions(
    spans.filter((span) => !used.has(span.id) && !footerIds.has(span.id)),
    outsideTables
  );
  const body = [
    ...spans.filter((span) => used.has(span.id)),
    ...fractions.spans,
  ];
  const lines: RuleBlock[] = [];
  const partialUnderlines = matchPartialUnderlines(
    fractions.spans.filter((span) => span.paintParts),
    outsideTables.filter((rule) => !fractions.consumed.has(rule))
  );
  for (const rule of page.rules) {
    if (fractions.consumed.has(rule) || partialUnderlines.has(rule)) continue;
    if (!horizontal(rule)) continue;
    if (page.source === "pdf" && rule.y1 > page.height * 0.92) continue;
    const box = {
      x: Math.min(rule.x1, rule.x2),
      y: (rule.y1 + rule.y2) / 2,
      width: Math.abs(rule.x2 - rule.x1),
      height: rule.thickness ?? 0.5,
    };
    if (tables.some((table) => containsCenter(table, box, 4))) continue;
    const underlined = body.filter(
      (span) =>
        span.baseline < box.y + 1 &&
        box.y - span.baseline < span.size * 0.25 &&
        span.x >= box.x - 2 &&
        span.x + span.width <= box.x + box.width + 2
    );
    if (underlined.length) {
      underlined.forEach((span) => {
        span.underline = true;
      });
      continue;
    }
    if (
      box.width < 24 ||
      lines.some(
        (line) =>
          Math.abs(line.y - box.y) < 2 &&
          Math.abs(line.x - box.x) < 2 &&
          Math.abs(line.width - box.width) < 4
      )
    )
      continue;
    lines.push({
      ...box,
      kind: "rule",
      before: 0,
      color: rule.color ?? "000000",
      thickness: rule.thickness ?? 0.5,
    });
  }
  const overlay = (figure: RawPage["figures"][number]) =>
    figure.overlay ||
    (page.source === "pdf" &&
      figure.width < page.width * 0.1 &&
      figure.height > figure.width * 1.5 &&
      (figure.x < page.width * 0.035 ||
        figure.x + figure.width > page.width * 0.965)) ||
    (page.source === "pdf" &&
      (tables.some((table) => containsCenter(table, figure)) ||
        (figure.width * figure.height > page.width * page.height * 0.15 &&
          body.some(
            (span) =>
              span.y < figure.y + figure.height &&
              span.y + span.height > figure.y
          )))) ||
    (page.source === "pdf" &&
      figure.y < page.height * 0.15 &&
      figure.width < page.width * 0.2 &&
      body.some(
        (span) =>
          span.size > bodySize * 1.2 &&
          span.y < figure.y + figure.height &&
          span.y + span.height > figure.y
      ));
  const figures = page.figures.filter((figure) => !overlay(figure));
  const overlays = page.figures
    .filter(overlay)
    .map((figure) =>
      figure.inFooter && !footerLine ? { ...figure, inFooter: false } : figure
    );
  return {
    spans,
    bodySize,
    footerLine,
    footerIds,
    tables,
    lines,
    figures,
    overlays,
    text: body.filter((span) => !used.has(span.id)),
  };
}

import type { Box, Paragraph, Rule, RuleBlock, TextSpan } from "../types";
import { bottom, bounds, right } from "./geometry";
import { buildLines, makeParagraph, type TextLine } from "./paragraphs";

// A ruled form can have a narrow label spanning several independent body
// lines. Isolate the stack before grouping body lines with similar baselines.
export function formSideLabels(
  spans: TextSpan[],
  heading: TextLine,
  region: Box,
  size: number,
  rules: RuleBlock[],
  strokes: Rule[]
): { labels: Paragraph[]; bodyTop: number; remaining: TextSpan[] } | undefined {
  const text = spans.filter((s) => s.text.trim());
  if (
    text.some(
      (s) =>
        s.source !== "pdf" ||
        s.rotation ||
        s.oblique ||
        s.fraction ||
        /[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(s.text)
    )
  )
    return;

  const edge = text
    .filter((s) => Math.abs(s.x - region.x) < 1)
    .sort((a, b) => a.y - b.y);
  const labels: Paragraph[] = [];
  function frame(lines: TextLine[], limit: number) {
    const box = bounds(lines);
    const label = makeParagraph(lines, box, size, true);
    label.align = "left";
    label.indent = box.x - region.x;
    // Leave a little room for substituted fonts without entering the body.
    label.frameWidth = Math.min(limit - box.x, box.width + size / 2);
    labels.push(label);
  }
  for (let i = 0; i < edge.length; i++) {
    const first = edge[i];
    if (
      !first.bold ||
      first.size < size * 0.9 ||
      first.y < bottom(heading) ||
      !rules.some(
        (r) =>
          r.x <= first.x + 1 &&
          right(r) > right(first) &&
          first.y >= r.y &&
          first.y - r.y < first.size / 2
      )
    )
      continue;
    const stack = [first];
    for (let j = i + 1; j < edge.length; j++) {
      const s = edge[j];
      const gap = s.baseline - stack[stack.length - 1].baseline;
      if (
        !s.bold ||
        s.font !== first.font ||
        s.size !== first.size ||
        gap < first.size ||
        gap > first.size * 1.6
      )
        break;
      stack.push(s);
    }
    if (stack.length < 3) continue;
    const box = bounds(stack);
    if (
      box.width > region.width * 0.18 ||
      rules.some(
        (r) =>
          r.x < right(box) &&
          right(r) > box.x &&
          r.y > box.y &&
          r.y < bottom(box)
      )
    )
      continue;
    const peers = text.filter(
      (s) => !stack.includes(s) && s.y < bottom(box) && bottom(s) > box.y
    );
    const limit = Math.min(...peers.map((s) => s.x));
    if (
      limit < right(box) + first.size / 2 ||
      !peers.some((s) => s.width > first.size * 4)
    )
      continue;
    frame(buildLines(stack), limit);
    i += stack.length - 1;
  }
  if (labels.length < 2) return;

  // Require a separated three-part header. Splitting only the labels while
  // leaving stacked header rows in flow would displace the body below them.
  const dividers = strokes
    .filter(
      (r) =>
        Math.abs(r.x1 - r.x2) < 0.5 &&
        Math.min(r.y1, r.y2) < bottom(heading) &&
        Math.max(r.y1, r.y2) > heading.y
    )
    .map((r) => r.x1);
  const left = Math.min(...dividers.filter((x) => x > right(heading)));
  const end = Math.max(...dividers.filter((x) => x < right(region)));
  if (
    left >= end ||
    left > region.x + region.width * 0.25 ||
    end < right(region) - region.width * 0.25
  )
    return;
  const bodyTop = labels[0].y;
  const header = text.filter(
    (s) => bottom(s) <= bodyTop && !heading.spans.includes(s)
  );
  if (
    header.some((s) => [left, end].some((x) => s.x < x && right(s) > x)) ||
    !header.some((s) => s.x >= left && right(s) <= end)
  )
    return;
  for (const line of buildLines(header.filter((s) => right(s) <= left)))
    frame([line], left);
  for (const line of buildLines(header.filter((s) => s.x >= end)))
    frame([line], right(region));
  const claimed = new Set([
    ...heading.spans.map((s) => s.id),
    ...labels.flatMap((label) => label.ids),
  ]);
  const remaining = spans.filter(
    (s) => !(s.ids ?? [s.id]).some((id) => claimed.has(id))
  );
  return {
    labels: labels.sort((a, b) => a.y - b.y || a.x - b.x),
    bodyTop,
    remaining,
  };
}

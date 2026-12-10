import type { TextRun } from "../types";

type MeasureContext = Pick<CanvasRenderingContext2D, "font" | "measureText">;
export type WordFonts = { ascii: string; hAnsi: string; eastAsia: string };
const eastAsian =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2e80-\u303f\u31a0-\u33ff\ufe10-\ufe6f\uff01-\uff60≦≧]/u;
const kai = /DFKai|KaiShu|BiauKai|標楷|Kaiti|KaiTi/iu;
const ming = /ming|song|宋|明體|serif/iu;

export function fontName(font: string): string {
  if (
    /times|serif|NimbusRom|^CM(?:R|MI|SY)\d/iu.test(font) &&
    !/sans/iu.test(font)
  )
    return "Times New Roman";
  if (/courier|mono|^CMTT\d/iu.test(font)) return "Courier New";
  if (/^(?:sans-serif|Arial|Helvetica|NimbusSans|Noto Sans CJK)/iu.test(font))
    return "Arial";
  return (
    font
      .replace(/^[A-Z]{6}\+/, "")
      .replace(
        /[-,]?(BoldItalic|Bold|Italic|Regular|Oblique|Roman|PSMT|MT)$/iu,
        ""
      ) || "Arial"
  );
}

function context(): MeasureContext | undefined {
  try {
    if (typeof OffscreenCanvas !== "undefined")
      return new OffscreenCanvas(1, 1).getContext("2d") ?? undefined;
    if (typeof document !== "undefined")
      return document.createElement("canvas").getContext("2d") ?? undefined;
  } catch {
    // Geometry and editable text remain available without font measurement.
  }
}

export function createFontResolver(ctx = context()) {
  const availability = new Map<string, boolean>();
  const fonts = new Map<string, WordFonts>();
  const available = (family: string) => {
    if (!ctx) return false;
    const cached = availability.get(family);
    if (cached !== undefined) return cached;
    const probe = (name: string) => {
      ctx.font = `12px ${name}`;
      return ["國語標點，。", "MWil0123"].map(
        (text) => ctx.measureText(text).width
      );
    };
    const serif = probe("serif"),
      mono = probe("monospace");
    const first = probe(`"${family}", serif`),
      second = probe(`"${family}", monospace`);
    const equal = (a: number[], b: number[]) =>
      a.every((value, i) => Math.abs(value - b[i]) < 0.01);
    const found =
      equal(first, second) && (!equal(first, serif) || !equal(second, mono));
    availability.set(family, found);
    return found;
  };
  const choose = (families: string[]) =>
    families.find(available) ?? families[0];
  const resolve = (source: string): WordFonts => {
    const cached = fonts.get(source);
    if (cached) return cached;
    const isKai = kai.test(source),
      isMing = ming.test(source) && !/sans/iu.test(source);
    const eastAsia = choose(
      isKai
        ? ["DFKai-SB", "BiauKai", "Kaiti TC", "KaiTi", "Noto Serif TC"]
        : isMing
          ? ["PMingLiU", "Songti TC", "SimSun", "Noto Serif TC"]
          : ["Microsoft JhengHei", "PingFang TC", "Heiti TC", "Noto Sans TC"]
    );
    const ascii = isKai
      ? eastAsia
      : isMing
        ? "Times New Roman"
        : fontName(source);
    const resolved = { ascii, hAnsi: ascii, eastAsia };
    fonts.set(source, resolved);
    return resolved;
  };
  const measure = (run: TextRun, face: WordFonts) => {
    if (!ctx || run.fraction || run.pageNumber) return undefined;
    if (
      !available(face.ascii) ||
      (eastAsian.test(run.text) && !available(face.eastAsia))
    )
      return undefined;
    let width = 0,
      text = "",
      asian: boolean | undefined;
    const flush = () => {
      if (!text) return;
      ctx.font = `${run.italic ? "italic " : ""}${run.bold ? "bold " : ""}${Math.round(run.size * 2) / 2}px "${asian ? face.eastAsia : face.ascii}"`;
      width += ctx.measureText(text).width;
      text = "";
    };
    for (const char of run.text) {
      const next = eastAsian.test(char);
      if (asian !== undefined && asian !== next) flush();
      asian = next;
      text += char;
    }
    flush();
    return Number.isFinite(width) && width > 0 ? width : undefined;
  };
  return { resolve, measure };
}

/** OCR measures visible ink. A final full-width stop has about half an em
 * of trailing space. Keep that advance when the line has room for it. */
export function scanCharacterSpacing(
  run: TextRun,
  available: number,
  measured: number | undefined
): number | undefined {
  if (
    !run.width ||
    !/^[\p{Script=Han}、。，：（）(): ,.%A-Za-z0-9]+$/u.test(run.text)
  )
    return;
  const chars = Array.from(run.text);
  if (chars.filter((c) => /\p{Script=Han}/u.test(c)).length < 4) return;
  const em = Math.round(run.size * 2) / 2;
  // Estimate advances in em units when a substitute font cannot be measured.
  const natural =
    measured ??
    chars.reduce((width, c) => {
      const advance = eastAsian.test(c)
        ? 1
        : /[0-9]/u.test(c)
          ? 0.5
          : /[A-Za-z%]/u.test(c)
            ? 0.65
            : 1 / 3;
      return width + advance * em;
    }, 0);
  const trailing = /[。、，：]$/u.test(run.text) ? em / 2 : 0;
  const target = Math.min(available, run.width + trailing);
  const extra = (target - natural) / chars.length;
  // Latin and digit widths vary more between substitute fonts. Leave more
  // room for that variation, especially in long amounts and identifiers.
  const limit = /[A-Za-z0-9]/u.test(run.text) ? 0.1 : 0.2;
  if (extra <= 0 || extra > em * limit) return;
  return Math.floor(extra * 20) || undefined;
}

export function measuredScale(
  run: TextRun,
  width: number,
  measured: number | undefined
): number | undefined {
  if (!measured || width <= 0) return undefined;
  const scale = Math.floor((width / measured) * 100);
  // Reject implausible measurements rather than squeezing corrupt metadata.
  const original = run.fontScale ?? 100;
  return scale >= original * 0.5 && scale <= original * 2
    ? Math.max(10, Math.min(original, 300, scale))
    : undefined;
}

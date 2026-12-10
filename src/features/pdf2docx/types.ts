export type Box = { x: number; y: number; width: number; height: number };
type Underline =
  boolean | { type: "single" | "double" | "dash" | "thick"; color: string };
export type TextSpan = Box & {
  id: string;
  text: string;
  baseline: number;
  size: number;
  font: string;
  bold: boolean;
  italic: boolean;
  source: "pdf" | "ocr";
  confidence?: number;
  /** Align replacement text with the original ink on a fixed scan background. */
  matchScanWidth?: boolean;
  blockId?: string;
  paragraphId?: string;
  lineId?: string;
  color?: string;
  fontScale?: number;
  underline?: Underline;
  /** Complete PDF paint runs merged by the text extractor, in source order. */
  paintParts?: { text: string; width: number; underline?: Underline }[];
  decorative?: boolean;
  hidden?: boolean;
  /** PDF text rendering mode 3 or 7: searchable/clipping text, not painted. */
  invisible?: boolean;
  /** OCR and the existing searchable layer disagree; preserve the source pixels. */
  sourceMismatch?: boolean;
  rotation?: -90 | 90;
  /** Native oblique text baseline origin in viewport coordinates. */
  oblique?: { angle: number; baselineX: number };
  paintOrder?: number;
  rasterized?: boolean;
  advances?: number[];
  ids?: string[];
  fraction?: { numerator: string; denominator: string };
  spaceAfter?: boolean;
};
export type Rule = {
  packedBorder?: boolean;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color?: string;
  thickness?: number;
  dashed?: boolean;
};
export type Fill = Box & {
  color: string;
  paintOrder?: number;
  opaque?: boolean;
};
export type Issue = {
  page: number;
  code: string;
  message: string;
  severity: "info" | "review" | "error";
};
export type Figure = Box & {
  /** Small PDF widget appearance that can follow its text label. */
  formControl?: boolean;
  /** Editable source span IDs whose rectangular background follows the text. */
  textBackgroundFor?: string[];
  /** Keep a label background aligned to the text line across column breaks. */
  lineAnchoredBackground?: boolean;
  id: string;
  data: Uint8Array;
  overlay?: boolean;
  behindText?: boolean;
  format?: "png" | "jpg";
  inFooter?: boolean;
  role?: "scan-background" | "scan-region" | "graphic-region";
};
export type RawPage = {
  number: number;
  width: number;
  height: number;
  spans: TextSpan[];
  rules: Rule[];
  figures: Figure[];
  issues: Issue[];
  source: "pdf" | "ocr";
  fills?: Fill[];
  /** Grids already separated from a scan while its pixels were available. */
  scanTables?: TableModel[];
};
export type TextRun = {
  text: string;
  matchScanWidth?: boolean;
  size: number;
  font: string;
  bold: boolean;
  italic: boolean;
  breakBefore?: boolean;
  tabBefore?: number;
  color?: string;
  fontScale?: number;
  underline?: Underline;
  pageNumber?: boolean;
  fraction?: { numerator: string; denominator: string };
  width?: number;
  /** Positive values raise the original-size glyph above the line baseline. */
  baselineShift?: number;
  sourceLineStart?: boolean;
  /** Absolute start of a variably indented native monospaced source line. */
  sourceLineX?: number;
  lineSeparator?: string;
};
export type Paragraph = Box & {
  /** Upper-left title sharing a header band; promoted to an editable frame at export. */
  sideHeading?: boolean;
  /** Width of an independent editable label beside the flowing form body. */
  frameWidth?: number;
  kind: "paragraph";
  /** Source reading axis; its line spacing is not a page-vertical gap. */
  sourceTextAngle?: number;
  role: "body" | "heading" | "list";
  runs: TextRun[];
  ids: string[];
  align: "left" | "center" | "right" | "justify";
  before: number;
  lineHeight: number;
  indent: number;
  firstIndent: number;
  /** Measured native monospaced label-to-body distance on a single list line. */
  listMarkerWidth?: number;
  lastLineWidth: number;
  source?: "pdf" | "ocr";
  lineCount?: number;
  allowCellWrap?: boolean;
  offsetFields?: boolean;
  rightIndent?: number;
  floatingImages?: ImageBlock[];
  controlImages?: ImageBlock[];
  backgroundImages?: ImageBlock[];
};
export type TableCellModel = {
  scanImage?: ImageBlock;
  rotation?: -90 | 90;
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
  paragraphs: Paragraph[];
  fill?: string;
  verticalAlign?: "top" | "center" | "bottom";
  borders?: Record<
    "top" | "bottom" | "left" | "right",
    { color: string; thickness: number } | null
  >;
  preserveParagraphSpacing?: boolean;
  /** Initial typing style for an empty form cell. */
  inputStyle?: Pick<TextRun, "font" | "size"> & { align?: "center" };
  padding?: { left: number; right: number };
};
export type TableModel = Box & {
  kind: "table";
  before: number;
  columns: number[];
  rows: number[];
  cells: TableCellModel[];
  border?: { color: string; thickness: number };
  borderless?: boolean;
  horizontalBorders?: { boundary: number; color: string; thickness: number }[];
};
export type ImageBlock = Figure & { kind: "image"; before: number };
export type ImageRow = Box & {
  kind: "image-row";
  before: number;
  images: ImageBlock[];
};
export type RuleBlock = Box & {
  positioned?: boolean;
  kind: "rule";
  before: number;
  color: string;
  thickness: number;
};
export type FlowBlock =
  Paragraph | TableModel | ImageBlock | ImageRow | RuleBlock;
export type FlowGroup = {
  columns: FlowBlock[][];
  gap: number;
  /** Individual gutters for layouts with unequal column spacing. */
  gaps?: number[];
  widths?: number[];
};
export type PageModel = {
  number: number;
  width: number;
  height: number;
  margins: { top: number; bottom: number; left: number; right: number };
  groups: FlowGroup[];
  source: "pdf" | "ocr";
  characters: number;
  footer?: Paragraph;
  /** Editable large initials positioned beside independently flowing body lines. */
  dropCaps?: Paragraph[];
  /** Editable side title sharing the first header band with other text. */
  sideHeadings?: Paragraph[];
  overlays?: ImageBlock[];
  classification?: {
    source: "native" | "scan" | "image";
    text: number;
    tables: number;
    rules: number;
    images: number;
  };
};
export type DocumentModel = {
  pages: PageModel[];
  issues: Issue[];
  stats: {
    pages: number;
    characters: number;
    paragraphs: number;
    tables: number;
    images: number;
    ocrPages: number;
    rules?: number;
  };
};
export type OcrMode = "auto" | "off" | "always";
export type OcrLanguage = "chi_tra+eng" | "eng";
export type ConversionProgress = {
  stage: "read" | "ocr" | "layout" | "export";
  page: number;
  total: number;
  detail?: string;
};
export type AnalyzeOptions = {
  ocr: OcrMode;
  language: OcrLanguage;
  /** Retain uncertain scan regions as pixels instead of exporting OCR guesses. */
  preserveUncertainScan?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ConversionProgress) => void;
};
export type PaperSize = "a4" | "a3" | "a5" | "letter" | "source";
export type MarginPreset = "narrow" | "standard";
export type ExportOptions = {
  preservePageBreaks: boolean;
};

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

/**
 * `read_pdf`: pi's read tool returns a PDF's raw bytes, so a run given PDFs (house plans, Nov 16) read "%PDF-1.7 …" twice and
 * worked around them. Uses macOS's own PDFKit through osascript: nothing to install, and it works inside the Seatbelt sandbox.
 * Splash also takes PDFs directly, but on the one paper tried it answered "#N/A" for a table it read perfectly as a page image.
 */

const MAX_PAGES = 20;
const MAX_IMAGES = 4; // about 2,000 tokens each on Splash
const MAX_TEXT = 30_000;
/** Long side of a page image: about 2 MP for an A4 page. Splash shrinks anything above 4.2 MP. */
const IMAGE_PX = 1600;
/** A page whose text is shorter than this is a drawing or a scan. */
const LITTLE_TEXT = 40;

// argv: file, first page, last page, folder for the images ("" = none), long side in pixels, region as JSON ("" = whole page).
const SCRIPT = String.raw`
ObjC.import('Quartz');
ObjC.import('AppKit');
function run(argv) {
  const [file, from, to, dir, px, region] = argv;
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(file));
  if (doc.isNil()) return JSON.stringify({ error: 'it is not a readable PDF' });
  if (doc.isLocked) return JSON.stringify({ error: 'it is protected by a password' });
  const pages = Number(doc.pageCount);
  const items = [];
  for (let i = Number(from) - 1; i < Math.min(Number(to), pages); i++) {
    const page = doc.pageAtIndex(i);
    const item = { page: i + 1, text: ObjC.unwrap(page.string) || '' };
    if (dir) {
      const box = page.boundsForBox($.kPDFDisplayBoxCropBox);
      const turned = Math.abs(Number(page.rotation)) % 180 === 90;
      const w = turned ? box.size.height : box.size.width;
      const h = turned ? box.size.width : box.size.height;
      const r = region ? JSON.parse(region) : [0, 0, 1, 1];
      const k = Math.min(Number(px) / Math.max(w * (r[2] - r[0]), h * (r[3] - r[1])), 6000 / Math.max(w, h));
      const img = page.thumbnailOfSizeForBox($.NSMakeSize(w * k, h * k), $.kPDFDisplayBoxCropBox);
      let rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
      if (region) {
        const W = Number(rep.pixelsWide);
        const H = Number(rep.pixelsHigh);
        rep = $.NSBitmapImageRep.alloc.initWithCGImage($.CGImageCreateWithImageInRect(rep.CGImage, $.CGRectMake(r[0] * W, r[1] * H, (r[2] - r[0]) * W, (r[3] - r[1]) * H)));
      }
      const name = 'p' + (i + 1) + '.png';
      rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(dir + '/' + name, true);
      item.image = name;
    }
    items.push(item);
  }
  return JSON.stringify({ pages, items });
}`;

/** Fractions of the page from its top left corner: left, top, right, bottom. */
export type Region = [number, number, number, number];

export interface PdfPages {
  /** Pages in the whole file. */
  pages: number;
  /** `image`: base64 PNG. */
  items: Array<{ page: number; text: string; image?: string }>;
}
export type PdfReader = (file: string, from: number, to: number, o: { images: boolean; region?: Region; signal?: AbortSignal }) => Promise<PdfPages>;

export const readPdfPages: PdfReader = async (file, from, to, o) => {
  const dir = o.images ? fs.mkdtempSync(path.join(os.tmpdir(), 'ira-pdf-')) : '';
  try {
    const args = ['-l', 'JavaScript', '-e', SCRIPT, file, String(from), String(to), dir, String(IMAGE_PX), o.region ? JSON.stringify(o.region) : ''];
    const out = await new Promise<string>((resolve, reject) =>
      execFile('/usr/bin/osascript', args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024, signal: o.signal }, (err, stdout) => (err ? reject(err.name === 'AbortError' ? err : new Error(err.killed ? 'it took longer than 60 s' : 'macOS could not open it')) : resolve(stdout))),
    );
    const r = JSON.parse(out);
    if (r.error) throw new Error(r.error);
    return { pages: r.pages, items: r.items.map((i: any) => ({ page: i.page, text: i.text, ...(i.image ? { image: fs.readFileSync(path.join(dir, i.image)).toString('base64') } : {}) })) };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** "3", "2-5" or "4-" as [first, last]; undefined when it is none of these. */
export function parsePages(pages: string | undefined, fallback: number): [number, number] | undefined {
  if (pages === undefined || pages.trim() === '') return [1, fallback];
  const m = /^\s*(\d+)\s*(?:(-)\s*(\d*))?\s*$/.exec(pages);
  if (!m) return undefined;
  const from = Number(m[1]);
  const to = !m[2] ? from : m[3] ? Number(m[3]) : from + fallback - 1;
  return from >= 1 && to >= from ? [from, to] : undefined;
}

const validRegion = (r: unknown): r is Region => Array.isArray(r) && r.length === 4 && r.every((x) => typeof x === 'number' && x >= 0 && x <= 1) && r[2] - r[0] >= 0.02 && r[3] - r[1] >= 0.02;

/** The tool, for every role that reads files; none where PDFKit does not exist. */
export function pdfTools(cwd: string, read: PdfReader = readPdfPages, platform: string = process.platform): ToolDefinition[] {
  if (platform !== 'darwin') return [];
  const tool = defineTool({
    name: 'read_pdf',
    label: 'Read PDF',
    description: `Read a PDF file: the text of its pages (default: the first 5), or with images: true the pages as images (default: the first 2, at most ${MAX_IMAGES} per call). region zooms into part of one page.`,
    promptSnippet: 'Read the pages of a PDF file as text or images',
    promptGuidelines: [
      'Use read_pdf for PDF files; read would return their raw bytes.',
      "A PDF's text can come out in the wrong order: table cells under other rows, labels away from what they name. For tables, figures, drawings and scans use read_pdf with images: true, and region to zoom in on small print.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: 'Path of the PDF file (relative or absolute)' }),
      pages: Type.Optional(Type.String({ description: `Which pages: "3", "2-5" or "4-" (at most ${MAX_PAGES} per call)` })),
      images: Type.Optional(Type.Boolean({ description: 'See the pages as images instead of their text' })),
      region: Type.Optional(Type.Array(Type.Number(), { minItems: 4, maxItems: 4, description: 'Part of one page to see enlarged (implies images): [left, top, right, bottom] as fractions of the page, e.g. [0, 0.5, 0.5, 1] for its bottom left quarter' })),
    }),
    async execute(_id, p, signal, _update, ctx) {
      const say = (t: string) => ({ content: [{ type: 'text' as const, text: t }], details: {} });
      const file = path.resolve(cwd, p.path.replace(/^~(?=$|\/)/, os.homedir()));
      if (p.region !== undefined && !validRegion(p.region)) throw new Error('region must be four fractions of the page between 0 and 1, [left, top, right, bottom], with right and bottom larger.');
      const images = !!p.images || p.region !== undefined;
      const range = parsePages(p.pages, p.region ? 1 : images ? 2 : 5);
      if (!range) throw new Error('pages must be "3", "2-5" or "4-".');
      const [from, wanted] = range;
      if (p.region && wanted > from) throw new Error('region shows one page at a time: give one page, e.g. pages: "3".');
      const to = Math.min(wanted, from + (images ? MAX_IMAGES : MAX_PAGES) - 1);
      if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
      if (images && ctx?.model && !ctx.model.input.includes('image')) return say('This model cannot see images; read the text instead (without images or region).');
      let doc: PdfPages;
      try {
        doc = await read(file, from, to, { images, region: p.region as Region | undefined, signal });
      } catch (err: any) {
        if (err?.name === 'AbortError') throw err;
        throw new Error(`Could not read ${p.path}: ${err?.message ?? err}.`);
      }
      if (from > doc.pages) throw new Error(`${p.path} has ${doc.pages} page${doc.pages === 1 ? '' : 's'}.`);
      const more = (next: number) => (next <= doc.pages ? ` Continue with pages: "${next}-".` : '');
      const name = path.basename(file);
      if (images) {
        const last = doc.items.at(-1)?.page ?? from;
        const what = p.region ? `part of page ${from} [${p.region.join(', ')}]` : doc.items.length === 1 ? `page ${from}` : `pages ${from}-${last}`;
        return {
          content: [{ type: 'text' as const, text: `${name}: ${what} of ${doc.pages}.${p.region ? '' : more(last + 1)}` }, ...doc.items.flatMap((i) => (i.image ? [{ type: 'image' as const, data: i.image, mimeType: 'image/png' }] : []))],
          details: {},
        };
      }
      const out: string[] = [];
      let used = 0;
      let shown = from - 1;
      for (const i of doc.items) {
        const text = i.text.trim();
        // always at least the first page, cut if it alone is too long
        if (used > 0 && used + text.length > MAX_TEXT) break;
        const body = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[page cut at ${MAX_TEXT} of ${text.length} characters]` : text;
        const note = text.length < LITTLE_TEXT ? `\n(almost no text on this page: a drawing or a scan? See it with images: true, pages: "${i.page}")` : '';
        out.push(`--- page ${i.page} ---\n${body}${note}`);
        used += text.length;
        shown = i.page;
      }
      return say(`${name}: ${shown === from ? `page ${from}` : `pages ${from}-${shown}`} of ${doc.pages}.${more(shown + 1)}\n\n${out.join('\n\n')}`);
    },
  });
  return [tool as unknown as ToolDefinition];
}

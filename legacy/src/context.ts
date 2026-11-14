import fs from 'node:fs';
import path from 'node:path';
import type { ContextEntry } from './types.js';
import { atomicWriteJson } from './state.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.state',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
  '.DS_Store',
  'runs',
  '.pi',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.webp',
  '.bmp',
  '.tiff',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.bin',
  '.exe',
  '.dll',
  '.dylib',
  '.so',
  '.wasm',
  '.node',
  '.pyc',
  '.pyo',
  '.class',
  '.jar',
  '.mp3',
  '.mp4',
  '.wav',
  '.mov',
  '.avi',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.dmg',
  '.iso',
]);

const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_HEADINGS_PER_FILE = 40;

function isBinaryFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return true;
  }

  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(512);
    const bytesRead = fs.readSync(fd, buffer, 0, 512, 0);
    fs.closeSync(fd);

    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] === 0) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

const MARKDOWN_HEADING_REGEX = /^(#{1,6}\s+.+)$/;
const CODE_SIGNATURE_REGEX =
  /^(?:\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z0-9_$]+)|(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>|def\s+([A-Za-z0-9_]+)\s*\(|class\s+([A-Za-z0-9_]+)|func\s+(?:\([^)]+\)\s*)?([A-Za-z0-9_]+)\s*\(|type\s+([A-Za-z0-9_]+)\s+(?:struct|interface)|(?:pub\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z0-9_]+))/;

function extractHeadings(content: string, isMarkdown: boolean): Array<{ line: number; text: string }> {
  const lines = content.split(/\r?\n/);
  const headings: Array<{ line: number; text: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    if (headings.length >= MAX_HEADINGS_PER_FILE) {
      break;
    }

    const lineText = lines[i];
    const trimmed = lineText.trim();
    if (!trimmed) continue;

    if (isMarkdown) {
      const match = trimmed.match(MARKDOWN_HEADING_REGEX);
      if (match) {
        headings.push({ line: i + 1, text: match[1] });
      }
    } else {
      const match = trimmed.match(CODE_SIGNATURE_REGEX);
      if (match) {
        headings.push({ line: i + 1, text: trimmed.slice(0, 100) });
      }
    }
  }

  return headings;
}

export function indexSingleFile(filePath: string): ContextEntry | null {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return null;
    if (stats.size > MAX_FILE_SIZE_BYTES) return null;
    if (isBinaryFile(filePath)) return null;

    const content = fs.readFileSync(filePath, 'utf-8');
    const lineCount = content.split(/\r?\n/).length;
    const isMarkdown = /\.(md|markdown|mdx)$/i.test(filePath);
    const headings = extractHeadings(content, isMarkdown);

    return {
      path: path.resolve(filePath),
      sizeBytes: stats.size,
      lineCount,
      headings,
    };
  } catch {
    return null;
  }
}

export async function buildContextIndex(contextPaths: string[]): Promise<ContextEntry[]> {
  const entries: ContextEntry[] = [];
  const visitedPaths = new Set<string>();

  function walk(currentPath: string) {
    let resolvedPath: string;
    try {
      resolvedPath = fs.realpathSync(currentPath);
    } catch {
      return;
    }

    if (visitedPaths.has(resolvedPath)) {
      return;
    }
    visitedPaths.add(resolvedPath);

    let stats: fs.Stats;
    try {
      stats = fs.statSync(resolvedPath);
    } catch {
      return;
    }

    if (stats.isFile()) {
      const entry = indexSingleFile(resolvedPath);
      if (entry) {
        entries.push(entry);
      }
    } else if (stats.isDirectory()) {
      let dirEntries: fs.Dirent[];
      try {
        dirEntries = fs.readdirSync(resolvedPath, { withFileTypes: true });
      } catch {
        return;
      }

      for (const dirent of dirEntries) {
        if (IGNORED_DIRS.has(dirent.name) || dirent.name.startsWith('.')) {
          continue;
        }

        const childPath = path.join(resolvedPath, dirent.name);
        walk(childPath);
      }
    }
  }

  for (const cp of contextPaths) {
    if (cp && fs.existsSync(cp)) {
      walk(cp);
    }
  }

  // Sort deterministically by path
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

export function formatContextManifest(entries: ContextEntry[], maxTokens = 1500): string {
  if (entries.length === 0) {
    return '(No local context files provided via -c/--context)';
  }

  // Estimate max character budget: 1 token ≈ 4 characters
  const maxChars = maxTokens * 4;

  const lines: string[] = ['Local Context Files:'];
  let currentChars = lines[0].length;
  let totalHeadingsOmitted = 0;

  for (const entry of entries) {
    const fileHeader = `- ${entry.path} (${entry.lineCount} lines, ${formatBytes(entry.sizeBytes)})`;
    lines.push(fileHeader);
    currentChars += fileHeader.length + 1;

    for (const heading of entry.headings) {
      const headingLine = `    L${heading.line}: ${heading.text}`;
      if (currentChars + headingLine.length + 100 > maxChars) {
        totalHeadingsOmitted++;
      } else {
        lines.push(headingLine);
        currentChars += headingLine.length + 1;
      }
    }
  }

  if (totalHeadingsOmitted > 0) {
    lines.push(`  ... [${totalHeadingsOmitted} structural headings omitted to preserve prompt token budget]`);
  }

  return lines.join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function writeContextIndex(filePath: string, entries: ContextEntry[]): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteJson(filePath, entries);
}

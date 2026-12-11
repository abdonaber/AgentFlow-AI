import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
import { extractText, getDocumentProxy } from 'unpdf';
import { API_ERROR_CODES } from '@agentflow/shared';
import { ApiError } from '../errors.js';

/**
 * Upload validation + text extraction for RAG ingestion.
 *
 * Library choices (documented): `unpdf` (pdf.js build for serverless/Node,
 * no native deps) for PDF text; `fflate` (tiny pure-JS unzip) + direct
 * `word/document.xml` parsing for DOCX — a .docx is a zip of XML, so no
 * heavy converter is needed for plain text extraction. TXT is decoded as
 * strict UTF-8. Type is decided by magic bytes + extension agreement, never
 * by the client-declared content type alone.
 */
export type SupportedFileKind = 'pdf' | 'txt' | 'docx';

export const MIME_BY_KIND: Record<SupportedFileKind, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

/** Extracted text kept for reprocessing is bounded (chars). */
export const MAX_EXTRACTED_CHARS = 2_000_000;

/**
 * Hard cap on the decompressed size of a DOCX `word/document.xml` part.
 * Only that part is ever decompressed (streaming, see extractDocxText);
 * every other entry is skipped untouched, so media-heavy documents are
 * fine while a zip bomb in the document part is refused after at most
 * roughly this many bytes plus one bounded inflate chunk.
 */
export const MAX_DOCX_DOCUMENT_XML_BYTES = 32 * 1024 * 1024;

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

const startsWith = (buf: Buffer, bytes: number[]) =>
  bytes.every((b, i) => buf[i] === b);

/** Decide the real file kind from magic bytes; extension must agree. */
export function detectFileKind(filename: string, buf: Buffer): SupportedFileKind {
  const ext = extensionOf(filename);
  const isPdf = startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
  const isZip = startsWith(buf, [0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04
  // Executable / script magic is always refused, whatever the name says.
  const isExecutable =
    startsWith(buf, [0x4d, 0x5a]) || // MZ (Windows PE)
    startsWith(buf, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
    startsWith(buf, [0x23, 0x21]); // #! shebang
  if (isExecutable) {
    throw new ApiError(422, API_ERROR_CODES.UNSUPPORTED_FILE_TYPE,
      'Executable or script files are not accepted.');
  }
  if (ext === 'pdf' && isPdf) return 'pdf';
  if (ext === 'docx' && isZip) return 'docx';
  if (ext === 'txt' && !isPdf && !isZip && !buf.includes(0)) return 'txt';
  throw new ApiError(422, API_ERROR_CODES.UNSUPPORTED_FILE_TYPE,
    'Only PDF, TXT and DOCX files are supported, and the file content must match its extension.');
}

export function sanitizeFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? 'file';
  const cleaned = [...base].filter((ch) => ch >= ' ' && ch !== '\u007f').join('').trim().slice(0, 255);
  return cleaned || 'file';
}

async function extractPdfText(buf: Buffer): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: true });
  return Array.isArray(text) ? text.join('\n') : text;
}

/**
 * Bounded DOCX extraction. The previous implementation used `unzipSync`,
 * which expands EVERY entry fully before any size check could run — a
 * small zip bomb could allocate unbounded memory/CPU. Instead this
 * streams the archive with fflate's Unzip, starts only the
 * `word/document.xml` entry (all other entries are skipped without
 * decompression), feeds the compressed input in small slices, and
 * accumulates the document part under a hard cumulative cap
 * (MAX_DOCX_DOCUMENT_XML_BYTES). Feeding 1 KiB slices bounds a single
 * inflate chunk to roughly 1 MiB even at DEFLATE's maximum compression
 * ratio, so memory stays within about cap + 1 MiB. A declared
 * `originalSize` over the cap is refused before decompressing at all;
 * the streaming cap still applies when the header understates the size.
 */
function extractDocxText(buf: Buffer): string {
  const parts: Uint8Array[] = [];
  let total = 0;
  let sawAnyEntry = false;
  let foundDocument = false;
  let finishedDocument = false;
  let tooLarge = false;
  let unreadable = false;

  const unzip = new Unzip((file) => {
    sawAnyEntry = true;
    // Only the document part is started; every other entry (media,
    // embeddings, a second document.xml, …) is never decompressed.
    if (file.name !== 'word/document.xml' || foundDocument) return;
    foundDocument = true;
    if (file.originalSize !== undefined && file.originalSize > MAX_DOCX_DOCUMENT_XML_BYTES) {
      tooLarge = true;
      return;
    }
    file.ondata = (err, data, final) => {
      if (tooLarge || unreadable) return;
      if (err) {
        unreadable = true;
        return;
      }
      total += data.byteLength;
      if (total > MAX_DOCX_DOCUMENT_XML_BYTES) {
        // Stop accumulating and stop feeding input (checked in the loop
        // below). Throwing here would not help: fflate catches handler
        // errors and reports them back through ondata.
        tooLarge = true;
        parts.length = 0;
        return;
      }
      parts.push(data);
      if (final) finishedDocument = true;
    };
    try {
      file.start();
    } catch {
      unreadable = true; // e.g. unsupported compression method
    }
  });
  unzip.register(UnzipInflate); // DEFLATE entries
  unzip.register(UnzipPassThrough); // stored (uncompressed) entries

  const input = new Uint8Array(buf);
  const SLICE = 1024;
  try {
    for (let offset = 0; offset < input.byteLength && !tooLarge && !unreadable; offset += SLICE) {
      const end = Math.min(offset + SLICE, input.byteLength);
      unzip.push(input.subarray(offset, end), end === input.byteLength);
    }
    if (input.byteLength === 0) unzip.push(input, true);
  } catch {
    if (!tooLarge) unreadable = true;
  }

  if (tooLarge) throw new Error('DOCX uncompressed content is too large');
  if (unreadable || !sawAnyEntry || (foundDocument && !finishedDocument)) {
    throw new Error('DOCX file is not a readable zip archive');
  }
  if (!foundDocument) throw new Error('DOCX file has no word/document.xml part');

  const documentXml = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    documentXml.set(part, offset);
    offset += part.byteLength;
  }
  const xml = new TextDecoder('utf-8').decode(documentXml);
  return xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&');
}

function extractTxtText(buf: Buffer): string {
  // Fatal decoding: invalid UTF-8 is rejected, not silently mangled.
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}

/** Extract plain text; throws a plain Error with a safe message on failure. */
export async function extractDocumentText(kind: SupportedFileKind, buf: Buffer): Promise<string> {
  let text: string;
  if (kind === 'pdf') text = await extractPdfText(buf);
  else if (kind === 'docx') text = extractDocxText(buf);
  else text = extractTxtText(buf);
  const cleaned = text.split('\u0000').join('').trim();
  if (!cleaned) throw new Error('No extractable text found in the file');
  return cleaned.slice(0, MAX_EXTRACTED_CHARS);
}

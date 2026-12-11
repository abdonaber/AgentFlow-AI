/** Pure retrieval utilities: text chunking and cosine similarity. */

/** Split text into overlapping chunks on paragraph/sentence boundaries where
 *  possible. Deterministic and dependency-free; bounds are documented so
 *  ingestion cost stays predictable. */
export function chunkText(
  text: string,
  options: { maxChars?: number; overlapChars?: number } = {},
): string[] {
  const maxChars = options.maxChars ?? 1200;
  const overlap = Math.min(options.overlapChars ?? 200, Math.floor(maxChars / 2));
  const normalized = text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(start + maxChars, normalized.length);
    if (end < normalized.length) {
      // Prefer a paragraph, then sentence, then word boundary in the back half.
      const window = normalized.slice(start + Math.floor(maxChars / 2), end);
      const para = window.lastIndexOf('\n\n');
      const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('؟ '), window.lastIndexOf('! '));
      const space = window.lastIndexOf(' ');
      const cut = para >= 0 ? para + 2 : sentence >= 0 ? sentence + 2 : space >= 0 ? space + 1 : -1;
      if (cut > 0) end = start + Math.floor(maxChars / 2) + cut;
    }
    const chunk = normalized.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= normalized.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

/** Cosine similarity in [-1, 1]; 0 for mismatched/zero vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0; let normA = 0; let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Keyword-overlap relevance in [0, 1] — the documented fallback ranking when
 *  no embedding provider is configured. Never presented as semantic search. */
export function keywordScore(query: string, content: string): number {
  const terms = new Set(tokenize(query));
  if (terms.size === 0) return 0;
  const words = new Set(tokenize(content));
  let hits = 0;
  for (const term of terms) if (words.has(term)) hits += 1;
  return hits / terms.size;
}

export function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
}

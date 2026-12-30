import { createHash } from 'node:crypto';
import net from 'node:net';
import { isPublicIp } from './http.js';
import {
  createExpansionBudget, expandRepresentations,
  type Representation, type SurfaceKind,
} from './representation.js';

/**
 * Hardening PR4 egress policy. Permanent security checks run before
 * classification and approval: human approval can authorize an escalated
 * public request, but it can never authorize SSRF/internal/metadata
 * destinations, URL credentials, or secret-shaped outbound data.
 */
export type EgressDecisionKind = 'allow_auto' | 'require_approval' | 'deny';
export type TaintSourceKind =
  | 'knowledge' | 'memory' | 'web' | 'http' | 'tool_output'
  | 'workflow_input' | 'trigger_input' | 'llm_output' | 'conversation_history'
  | 'user_input';

export interface TaintSource {
  id: string;
  kind: TaintSourceKind;
  /** Bounded content used only for granular overlap checks. Never logged. */
  content: string;
  /** True when content exceeded the bound: overlap coverage is incomplete,
   *  so outbound requests must escalate rather than assume unrelated. */
  truncated?: boolean;
}

export interface EgressContext {
  taint?: TaintSource[];
  /** True only after the existing PR2 approval path approved this envelope. */
  approvedEnvelopeHash?: string;
}

export interface EgressDecision {
  kind: EgressDecisionKind;
  reasons: string[];
  summary: string;
  envelopeHash: string;
  taintSourceIds: string[];
}

export const EGRESS_POLICY_VERSION = 3;

// Stage 2 (N3): confirmed-secret value families. Each family has a fixed
// prefix, charset and minimum length so lookalike public text passes;
// publishable keys (pk_live_/pk_test_) are deliberately absent. A match
// is a permanent denial on every surface and in every representation,
// and no approval envelope can pass it.
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bwhsec_[A-Za-z0-9]{16,}\b/,
  /\bya29\.[A-Za-z0-9_-]{20,}\b/,
  /\btvly-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bxapp-[A-Za-z0-9-]{10,}\b/,
  /hooks\.slack\.com\/services\/[A-Z0-9]{6,}\/[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}\b/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/i,
];

/** Structural JWT check: three base64url segments whose header decodes
 *  to JSON carrying an `alg` (including `none`). A bare dotted version
 *  string or a header that is not JSON is not a confirmed secret. */
function isJwt(value: string): boolean {
  const [header] = value.split('.');
  try {
    const parsed = JSON.parse(
      Buffer.from(header, 'base64url').toString('utf8'),
    ) as { alg?: unknown };
    return typeof parsed.alg === 'string' && parsed.alg.length > 0;
  } catch { return false; }
}
const JWT_CANDIDATE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
function containsJwt(value: string): boolean {
  return [...value.matchAll(JWT_CANDIDATE)].some((m) => isJwt(m[0]));
}

// Stage 2 (N4): one semantic field-name model shared by classification,
// redactText and redactValue. Names are tokenized across snake_case,
// camelCase, kebab-case, dot and space forms; sensitivity requires a
// secret-bearing final token or a known compound, so tokenizer,
// passwordless and "secret recipe" are not sensitive, and bare
// key/id/auth are not enough.
const SENSITIVE_FINAL_TOKENS = new Set([
  'password', 'passwd', 'pwd', 'secret', 'token', 'tokens', 'credential',
  'credentials', 'jwt', 'authorization', 'cookie',
]);
// A sensitive root may carry a bounded value/id suffix (secret_value,
// client_secret_id, refresh_token_value). Other trailing words do not
// qualify, so "secret recipe", token_count and token_type stay ordinary.
const SENSITIVE_VALUE_SUFFIXES = new Set(['value', 'id']);
const SENSITIVE_COMPOUNDS = new Set([
  'secret key', 'signing key', 'private key', 'access key', 'api key',
  'secret access key', 'session id', 'credential id', 'password hash',
  'token hash',
]);
const SENSITIVE_CONCATENATED = new Set([
  'apikey', 'accesstoken', 'refreshtoken', 'authtoken', 'secretkey',
  'signingkey', 'privatekey', 'accesskey', 'clientsecret', 'sessionid',
  'secretvalue', 'clientsecretid',
]);
export function isSensitiveFieldName(name: string): boolean {
  const tokens = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (SENSITIVE_CONCATENATED.has(tokens.join(''))) return true;
  if (SENSITIVE_FINAL_TOKENS.has(tokens[tokens.length - 1])) return true;
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    if (SENSITIVE_FINAL_TOKENS.has(tokens[i])
      && tokens.slice(i + 1).every((t) => SENSITIVE_VALUE_SUFFIXES.has(t))) {
      return true;
    }
  }
  for (let i = 0; i + 2 <= tokens.length; i += 1) {
    if (SENSITIVE_COMPOUNDS.has(tokens.slice(i, i + 2).join(' '))) return true;
    if (i + 3 <= tokens.length
      && SENSITIVE_COMPOUNDS.has(tokens.slice(i, i + 3).join(' '))) return true;
  }
  return false;
}

function isPlaceholderValue(raw: string): boolean {
  const value = raw.replace(/^(?:Bearer|Basic)\s+/i, '')
    .replace(/^\\?["']|\\?["']$/g, '').trim();
  return value === ''
    || /^(?:\[redacted\]|<[^>]*>|\$\{[^}]*\}|example\b.*|placeholder\b.*|changeme\b.*|your[-_ ].*|x{3,}|\*{3,}|null|undefined|true|false|none|redacted)$/i
      .test(value);
}

interface FieldAssignment {
  valueStart: number;
  valueEnd: number;
  value: string;
}

/** Find `field[:=]value` assignments whose field name is sensitive under
 *  the shared model. The field phrase is parsed backwards from the
 *  separator and suffixes are tried, so `{"secret_key":"..."}`,
 *  `secretKey=...`, `auth-token: ...` and quoted/escaped forms match,
 *  while `secret recipe: ...` and `tokenizer: ...` do not. Placeholder
 *  values are not secrets. */
function sensitiveFieldAssignments(value: string): FieldAssignment[] {
  const out: FieldAssignment[] = [];
  for (const sep of value.matchAll(/[:=]/g)) {
    const at = sep.index ?? 0;
    let fieldEnd = at;
    while (fieldEnd > 0 && /[\s\\]/.test(value[fieldEnd - 1])) fieldEnd -= 1;
    if (fieldEnd > 0 && (value[fieldEnd - 1] === '"' || value[fieldEnd - 1] === "'")) {
      fieldEnd -= 1;
      while (fieldEnd > 0 && value[fieldEnd - 1] === '\\') fieldEnd -= 1;
    }
    let fieldStart = fieldEnd;
    while (fieldStart > 0 && fieldEnd - fieldStart < 80
      && /[A-Za-z0-9_.\- ]/.test(value[fieldStart - 1])) fieldStart -= 1;
    const phrase = value.slice(fieldStart, fieldEnd).trim();
    if (!phrase) continue;
    const words = phrase.split(/\s+/);
    const sensitive = words.some((_, i) =>
      isSensitiveFieldName(words.slice(i).join(' ')));
    if (!sensitive) continue;
    let valueStart = at + 1;
    while (valueStart < value.length && /\s/.test(value[valueStart])) valueStart += 1;
    const rest = value.slice(valueStart);
    const match = rest.match(
      /^(?:\$\{[^}]*\}|\[[^\]]*\]|\\?"(?:\\.|[^"\\])*\\?"|\\?'(?:\\.|[^'\\])*\\?'|(?:Bearer|Basic)\s+\S+|[^\s,}\]&;]+)/,
    );
    if (!match) continue;
    const rawValue = match[0];
    if (isPlaceholderValue(rawValue)) continue;
    out.push({ valueStart, valueEnd: valueStart + rawValue.length, value: rawValue });
  }
  return out;
}

/**
 * Decode JSON Unicode escapes that produce secret-field-name characters
 * before detection/redaction: {"pass\u0077ord":"..."} is the password
 * field once parsed, but the raw text defeats the field-name pattern, so
 * the secret reached the model context and persisted conversation
 * unredacted. Only escapes decoding to field-name characters (letters,
 * digits, underscore, hyphen, space) are decoded, so innocent escaped
 * content (e.g. caf\u00e9) is preserved byte-for-byte, and one-or-more
 * backslashes are accepted so double-encoded bodies
 * ({\"pass\\u0077ord\":\"...\"}) are covered too.
 */
function decodeUnicodeEscapedFieldChars(value: string): string {
  return value.replace(/\\+u([0-9a-f]{4})/gi, (match, hex: string) => {
    const char = String.fromCharCode(Number.parseInt(hex, 16));
    return /[A-Za-z0-9_ -]/.test(char) ? char : match;
  });
}

export function containsSecretShaped(value: string): boolean {
  const decoded = decodeUnicodeEscapedFieldChars(value);
  return SECRET_VALUE_PATTERNS.some((re) => re.test(value) || re.test(decoded))
    || containsJwt(value) || containsJwt(decoded)
    || sensitiveFieldAssignments(value).length > 0
    || sensitiveFieldAssignments(decoded).length > 0;
}

/** Repeated percent-decoding until stable so deeply encoded secrets or
 *  taint cannot evade the permanent checks (e.g. ?q=%73k-... or many
 *  layers of %252525...). Each successful pass strictly consumes %XX
 *  triplets, so this terminates; the generous cap only bounds abuse, and
 *  anything still encoded at the cap is rejected by callers via
 *  hasResidualPercentEncoding instead of being waved through. */
export const MAX_DECODE_PASSES = 32;
export function decodeRepeatedly(value: string, plusAsSpace = true): string {
  let out = value;
  for (let i = 0; i < MAX_DECODE_PASSES; i += 1) {
    try {
      // A literal '+' is form-encoding for a space only on form-encoded
      // surfaces (URL query keys/values) and only in the original
      // representation. Elsewhere '+' is data, and a '+' produced by
      // decoding %2B (at any nesting layer) is data too — e.g. part of
      // a Bearer token — and must not be reinterpreted as a space by a
      // later pass, or the secret check would see the token split in
      // two and miss it.
      const decoded = decodeURIComponent(
        i === 0 && plusAsSpace ? out.replace(/\+/g, ' ') : out,
      );
      if (decoded === out) break;
      out = decoded;
    } catch { break; }
  }
  return out;
}

/** True when percent-encoding remains after decoding to stability/cap
 *  (excessive nesting or malformed sequences such as %FF): such payloads
 *  cannot be fully inspected, so classification denies them outright. */
export function hasResidualPercentEncoding(value: string): boolean {
  return /%[0-9a-f]{2}/i.test(decodeRepeatedly(value));
}

export function hostMatchesAllowlist(hostname: string, patterns: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return patterns.some((raw) => {
    const pattern = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) return false;
    if (pattern.startsWith('*.')) return host === pattern.slice(2) || host.endsWith(pattern.slice(1));
    return host === pattern;
  });
}

function normalize(value: string): string {
  // Preserve letters/marks/numbers from every script. Restricting this to
  // Latin/Arabic silently erased Japanese, Cyrillic, Hebrew, and other
  // non-Latin taint before overlap checks, allowing copied names or phrases
  // in those scripts to leave automatically.
  return value.normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}@._/-]+/gu, ' ');
}
function cjkRuns(value: string): string[] {
  return normalize(value).match(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
  ) ?? [];
}
function cjkTrigrams(value: string): Set<string> {
  const out = new Set<string>();
  for (const run of cjkRuns(value)) {
    const chars = Array.from(run);
    for (let i = 0; i + 3 <= chars.length; i += 1) {
      out.add(chars.slice(i, i + 3).join(''));
    }
  }
  return out;
}
// Two-character CJK names (田中, 王伟, 김민) are common and often embedded
// in longer unspaced runs on both sides ("担当者は田中です" -> "田中さん"),
// where they form no shared trigram. Shared same-script bigrams therefore
// count as a taint link, except for generic/function bigrams whose mere
// overlap is not a copied name or entity.
const COMMON_CJK_BIGRAMS = new Set([
  // Japanese function words and generic nouns/fragments.
  'です', 'ます', 'した', 'して', 'する', 'さん', 'さま', 'こと', 'もの',
  'ため', 'から', 'まで', 'より', 'など', 'この', 'その', 'あの', 'ここ',
  'そこ', 'これ', 'それ', 'あれ', '顧客', '担当', '当者', '連絡', '情報',
  '会社', '電話', '住所', '氏名', '名前', '先生', '日本', '中国', '韓国',
  '東京', '大阪', '今日', '明日', '昨日', '午前', '午後', '時間', '仕事',
  '会議', '資料', '内容', '確認', '対応', '質問', '回答', '問題', '方法',
  '使用', '設定', '登録', '変更', '削除', '追加', '検索', '結果', '一覧',
  '詳細', '管理', '利用', '可能', '必要', '重要', '注意', '安全', '公開',
  // Chinese generic nouns.
  '客户', '联系', '信息', '公司', '电话', '地址', '姓名', '名字', '女士',
  '今天', '明天', '昨天', '上午', '下午', '时间', '工作', '会议', '资料',
  '确认', '问题', '设置', '注册', '修改', '删除', '搜索', '结果', '用户',
  '账号',
  // Korean generic nouns.
  '고객', '연락', '정보', '회사', '전화', '주소', '이름', '선생', '한국',
  '일본', '중국', '오늘', '내일', '어제', '오전', '오후', '시간', '업무',
  '회의', '자료', '내용', '확인', '문제', '방법', '사용', '설정', '등록',
  '변경', '삭제', '추가', '검색', '결과', '관리', '사용', '계정',
]);
function cjkScript(char: string): string | undefined {
  if (/\p{Script=Han}/u.test(char)) return 'Han';
  if (/\p{Script=Hiragana}/u.test(char)) return 'Hiragana';
  if (/\p{Script=Katakana}/u.test(char)) return 'Katakana';
  if (/\p{Script=Hangul}/u.test(char)) return 'Hangul';
  return undefined;
}
function cjkBigrams(value: string): Set<string> {
  const out = new Set<string>();
  for (const run of cjkRuns(value)) {
    const chars = Array.from(run);
    for (let i = 0; i + 2 <= chars.length; i += 1) {
      const bigram = chars.slice(i, i + 2).join('');
      // Same-script pairs only: a name is written in one script, while
      // mixed pairs (中さ, 者へ) are grammar boundaries, not name copies.
      if (cjkScript(chars[i]) !== cjkScript(chars[i + 1])) continue;
      if (!COMMON_CJK_BIGRAMS.has(bigram)) out.add(bigram);
    }
  }
  return out;
}
function tokens(value: string): string[] {
  return normalize(value).split(/\s+/).filter((t) => t.length >= 3);
}
// Exact short-name matching needs the two-character tokens that tokens()
// drops ("Li" in "Li Wei", "Jo" in "Jo Wu"): without them the name forms
// no bigram on either side and a copied exact name leaves automatically.
// Generic/function vocabulary is excluded so an exact generic phrase
// ("weather today", "customer record", "meeting notes") that merely
// overlaps retrieved content does not escalate.
const COMMON_TAINT_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'customer',
  'record', 'records', 'account', 'internal', 'document', 'example',
  'https', 'http', 'www', 'com',
  // Function words, including two-letter ones exact tokenization keeps.
  'go', 'to', 'do', 'it', 'up', 'on', 'in', 'of', 'at', 'by', 'an',
  'as', 'be', 'me', 'my', 'we', 'us', 'so', 'no', 'ok', 'am', 'is',
  'if', 'or', 'are', 'was', 'were', 'has', 'have', 'had', 'will',
  'would', 'can', 'could', 'should', 'not', 'but', 'all', 'any',
  'per', 'via', 'out', 'off', 'over', 'under', 'into', 'about',
  // Generic phrase vocabulary: overlap on these alone is not a copied
  // name or distinctive entity.
  'weather', 'today', 'tomorrow', 'yesterday', 'meeting', 'notes',
  'note', 'project', 'update', 'status', 'report', 'team', 'user',
  'users', 'data', 'info', 'information', 'contact', 'details',
  'general', 'daily', 'weekly', 'monthly', 'summary', 'review',
  'please', 'thank', 'thanks', 'hello', 'good', 'morning',
  'afternoon', 'evening', 'new', 'old', 'big', 'day', 'time',
  'work', 'home', 'page', 'site', 'web', 'app', 'list', 'item',
  'items', 'name', 'names', 'client', 'clients', 'person', 'people',
  'company', 'office', 'phone', 'email', 'address', 'city',
  'country', 'market', 'markets', 'price', 'order', 'orders',
  'service', 'services', 'support', 'help', 'question', 'answer',
  // Everyday vocabulary that can start a sentence capitalized or be a
  // whole short query/value on its own: overlap on these alone is not a
  // copied short name (see the single-token name checks below).
  'tea', 'coffee', 'lunch', 'dinner', 'breakfast', 'water', 'food',
  'juice', 'milk', 'sugar', 'bread', 'fruit', 'sunny', 'rainy',
  'cloudy', 'happy', 'great', 'small', 'large', 'first', 'second',
  'third', 'other', 'every', 'each', 'many', 'much', 'more', 'most',
  'less', 'very', 'just', 'also', 'only', 'even', 'still', 'always',
  'never', 'often', 'sales', 'growth', 'profit', 'cost', 'costs',
  'value', 'values', 'level', 'point', 'result', 'results', 'change',
  'changes', 'number', 'numbers', 'group', 'groups', 'system',
  'systems', 'process', 'version', 'release', 'launch', 'send',
  'visit', 'check', 'create', 'delete', 'remove', 'insert', 'select',
  'return', 'ensure', 'follow', 'verify', 'confirm', 'prepare',
  'include', 'provide', 'docs', 'search', 'login', 'admin', 'users',
  'public', 'index', 'use', 'see', 'get', 'set', 'add', 'run', 'key',
  'way', 'top', 'end', 'one', 'two', 'six', 'ten', 'say', 'try',
  'ask', 'put', 'let', 'own', 'far', 'ago', 'yet', 'few', 'now',
  'how', 'who', 'why', 'what', 'when', 'where', 'which', 'there',
  'their', 'these', 'those', 'then', 'than', 'after', 'before',
  'during', 'within', 'sun', 'cat', 'dog', 'car', 'bus', 'job',
  'art', 'music', 'book', 'books', 'file', 'files', 'text', 'word',
  'words', 'line', 'lines', 'part', 'parts', 'type', 'types',
]);
// Two-character function words in non-Latin scripts: exact overlap on
// these alone is grammar, not a copied name.
const COMMON_SHORT_NON_LATIN_TOKENS = new Set([
  // Cyrillic (Russian/Ukrainian/Bulgarian function words).
  'он', 'мы', 'вы', 'не', 'на', 'по', 'из', 'от', 'до', 'за', 'со',
  'во', 'об', 'да', 'но', 'то', 'же', 'бы', 'ли', 'ни', 'уж', 'их',
  'им', 'ей', 'ее', 'её', 'ми', 'ві', 'як', 'та', 'чи',
  // Hebrew function words.
  'של', 'את', 'על', 'אל', 'לא', 'גם', 'זה', 'זו', 'מה', 'מי', 'כל',
  'עם', 'אם', 'או', 'כי', 'רק', 'יש', 'לו', 'לה', 'בה', 'בו', 'עד',
  // Arabic function words.
  'في', 'من', 'ما', 'لا', 'أن', 'إن', 'عن', 'لم', 'لن', 'هو', 'هي',
  'مع', 'كل', 'أي', 'ذا', 'ذو', 'كي', 'لو', 'بل', 'ثم', 'أو', 'إذ',
  // Greek function words.
  'το', 'τη', 'τα', 'με', 'σε', 'να', 'θα', 'δε', 'κι', 'αν', 'ως',
]);
function exactTokens(value: string): string[] {
  return normalize(value).match(/[\p{L}\p{M}]{2,}/gu) ?? [];
}
function exactBigrams(value: string): Set<string> {
  const t = exactTokens(value);
  const out = new Set<string>();
  for (let i = 0; i + 2 <= t.length; i += 1) out.add(t.slice(i, i + 2).join(' '));
  return out;
}
// A capitalized two-token sequence in the source ("Li Wei", "Jo Wu") is
// name-like even when its compact length is only four; lowercase exact
// overlaps need a compact length of at least five ("li wei") so short
// generic pairs stay granular.
function capitalizedNameBigrams(value: string): Set<string> {
  const out = new Set<string>();
  const normalized = value.normalize('NFKC');
  const matches = [...normalized.matchAll(/[\p{L}\p{M}]{2,}/gu)];
  for (let i = 0; i + 2 <= matches.length; i += 1) {
    const [a, b] = [matches[i], matches[i + 1]];
    const between = normalized.slice((a.index ?? 0) + a[0].length, b.index ?? 0);
    if (!/^\s+$/.test(between)) continue;
    const nameLike = (token: string) =>
      /^\p{Lu}/u.test(token) && token !== token.toUpperCase();
    if (nameLike(a[0]) && nameLike(b[0])) {
      out.add(`${a[0].toLowerCase()} ${b[0].toLowerCase()}`);
    }
  }
  return out;
}
// A short single-token Latin name ("Alice", "Bob") forms no bigram and
// falls below the distinctive-token floor (>= 7), so an exact copy into
// a search query or an allowlisted URL value would leave automatically.
// A capitalized name-like token in the source is name evidence when it
// stands alone: a capitalized non-generic neighbour ("Alice Smith",
// "Li Wei") makes it one part of a multi-token name, whose single part
// alone does not escalate (the full name is covered by the bigram
// paths). Generic capitalized sentence starters ("Weather", "Tea")
// are excluded via COMMON_TAINT_TOKENS.
function isLatinToken(token: string): boolean {
  return Array.from(token).every((char) =>
    /\p{Script=Latin}/u.test(char) || /\p{M}/u.test(char));
}
function isNameLikeCapitalized(token: string): boolean {
  return /^\p{Lu}[\p{Ll}\p{M}]+$/u.test(token)
    || /^\p{Lu}\p{Ll}+\p{Lu}[\p{Ll}\p{M}]+$/u.test(token);
}
function capitalizedNameAnalysis(value: string): {
  standaloneShortNames: Set<string>;
  multiTokenNameParts: Set<string>;
} {
  const standaloneShortNames = new Set<string>();
  const multiTokenNameParts = new Set<string>();
  const normalized = value.normalize('NFKC');
  const matches = [...normalized.matchAll(/[\p{L}\p{M}]+/gu)];
  const qualifiesAsNamePart = (index: number): boolean => {
    const match = matches[index];
    if (!match) return false;
    const token = match[0];
    return Array.from(token).length >= 2 && isLatinToken(token)
      && isNameLikeCapitalized(token)
      && !COMMON_TAINT_TOKENS.has(token.toLowerCase());
  };
  const adjacent = (a: number, b: number): boolean => {
    const [first, second] = a < b ? [matches[a], matches[b]] : [matches[b], matches[a]];
    if (!first || !second) return false;
    const between = normalized.slice(
      (first.index ?? 0) + first[0].length, second.index ?? 0,
    );
    return /^[\s'’-]+$/u.test(between);
  };
  matches.forEach((match, index) => {
    if (!qualifiesAsNamePart(index)) return;
    const token = match[0];
    const lower = token.toLowerCase();
    const hasNameNeighbour = [index - 1, index + 1].some((neighbour) =>
      neighbour >= 0 && neighbour < matches.length
      && qualifiesAsNamePart(neighbour) && adjacent(index, neighbour));
    if (hasNameNeighbour) {
      multiTokenNameParts.add(lower);
      return;
    }
    const length = Array.from(token).length;
    if (length >= 3 && length <= 6) standaloneShortNames.add(lower);
  });
  return { standaloneShortNames, multiTokenNameParts };
}
// Short single-token outbound values: a whole search query ("alice"), a
// URL query value ("?name=alice") or a URL path segment ("/users/alice").
// When such a value exactly copies a non-generic token from a taint
// source it is treated conservatively as a copied short name/entity
// even if the source wrote it lowercase, where capitalization cannot
// distinguish a name from a generic word. Generic values ("weather",
// "coffee", "docs") are excluded, as is one part of a capitalized
// multi-token name ("Wei" from "Li Wei").
function outboundSingleTokenValues(decodedOutbound: string): Set<string> {
  const out = new Set<string>();
  const add = (raw: string) => {
    const token = raw.trim().toLowerCase();
    const length = Array.from(token).length;
    if (length >= 3 && length <= 6 && isLatinToken(token)
      && /^[\p{L}\p{M}]+$/u.test(token)
      && !COMMON_TAINT_TOKENS.has(token)) out.add(token);
  };
  add(decodedOutbound);
  for (const match of decodedOutbound.matchAll(/[?&][^=&#\s]+=([^&#\s]+)/g)) {
    add(match[1]);
  }
  for (const match of decodedOutbound.matchAll(/\/([\p{L}\p{M}]+)(?=[/?#\s]|$)/gu)) {
    add(match[1]);
  }
  return out;
}
function shingles(value: string, size = 3): Set<string> {
  const t = tokens(value);
  const out = new Set<string>();
  for (let i = 0; i + size <= t.length; i += 1) out.add(t.slice(i, i + size).join(' '));
  return out;
}

/**
 * Granular taint: retrieved content being present does not escalate every
 * request. A request is taint-linked only when its destination or payload
 * shares a meaningful fragment/entity with a specific untrusted source.
 * Rephrasing does not clear taint when distinctive tokens/entities remain.
 */
export function taintMatches(
  outbound: string,
  hostname: string | undefined,
  sources: TaintSource[] = [],
  options: { plusAsSpace?: boolean } = {},
): TaintSource[] {
  // Percent-encoding must not disguise copied text: John%20Doe is the
  // same outbound payload as "John Doe". A literal '+' means a space
  // only on form-encoded surfaces (URL query keys/values, the default
  // here for direct callers); on data surfaces (search query, path,
  // headers, body) callers pass plusAsSpace: false so "John+Doe" stays
  // one data value instead of manufacturing the phrase "John Doe".
  const plusAsSpace = options.plusAsSpace ?? true;
  return taintMatchesText(
    decodeRepeatedly(outbound, plusAsSpace), hostname, sources, plusAsSpace,
  );
}

/** Taint matching on already-decoded text (one representation). When
 *  plusAsSpace is false, '+' is data: it is canonicalized to a joining
 *  marker on both sides so an exact copied value containing '+' (an
 *  email local part, a code) still links, while "John+Doe" does not
 *  become the two-token phrase "John Doe" in tokenization. */
function taintMatchesText(
  decodedOutbound: string,
  hostname: string | undefined,
  sources: TaintSource[] = [],
  plusAsSpace = true,
): TaintSource[] {
  if (!plusAsSpace) {
    const joinPlus = (value: string) => value.replace(/\+/g, 'xq7plus7qx');
    decodedOutbound = joinPlus(decodedOutbound);
    sources = sources.map((source) => ({
      ...source, content: joinPlus(source.content),
    }));
  }
  const outNorm = ` ${normalize(decodedOutbound)} `;
  const outShingles = shingles(decodedOutbound);
  const outTokens = new Set(tokens(decodedOutbound));
  return sources.filter((source) => {
    const contentNorm = normalize(source.content);
    if (hostname && contentNorm.includes(hostname.toLowerCase())) return true;
    for (const shingle of shingles(source.content)) {
      if (outShingles.has(shingle)) return true;
    }
    // Short exact names whose parts fall below the general token floor
    // ("Li Wei": tokens() drops "Li", so the name forms no bigram above)
    // are taint-linked when the exact two-token sequence is copied.
    // Both parts must be non-generic, and a four-character compact name
    // ("Jo Wu") must be capitalized as a name in the source, so exact
    // generic phrases do not escalate.
    const outExactBigrams = exactBigrams(decodedOutbound);
    const capitalizedNames = capitalizedNameBigrams(source.content);
    for (const bigram of exactBigrams(source.content)) {
      if (!outExactBigrams.has(bigram)) continue;
      const parts = bigram.split(' ');
      const compactLength = bigram.replace(' ', '').length;
      if (Math.min(...parts.map((t) => t.length)) > 3) continue;
      if (parts.some((t) => COMMON_TAINT_TOKENS.has(t))) continue;
      if (compactLength >= 5 || capitalizedNames.has(bigram)) return true;
    }
    // Short exact overlaps: a copied two-token phrase or short code is
    // taint-linked even though it forms no 3-token shingle. Common-word
    // pairs alone do not escalate (granular, not presence-based).
    const common = COMMON_TAINT_TOKENS;
    const outBigrams = shingles(decodedOutbound, 2);
    for (const bigram of shingles(source.content, 2)) {
      const parts = bigram.split(' ');
      const compactLength = bigram.replace(' ', '').length;
      // Exact short-name overlaps (e.g. "John Doe", compact length 7) are
      // taint-linked even though they fall below the general bigram floor;
      // both parts must be non-common so generic pairs stay granular.
      const shortExactName = compactLength >= 7 && parts.every((t) => !common.has(t));
      if (outBigrams.has(bigram) && (compactLength >= 9 || shortExactName)
        && parts.some((t) => t.length >= 4) && !parts.every((t) => common.has(t))) return true;
    }
    // Distinctive entities survive paraphrase: emails, URLs, long numbers,
    // and uncommon long tokens copied into the outbound payload.
    const rawEntities = source.content.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+|https?:\/\/[^\s"']+|\b\d{6,}\b|\b[A-Za-z0-9_-]{16,}\b/g) ?? [];
    // An identifier in a knowledge filename carries the file extension
    // (victim@example.com.txt); the model copies the bare identifier, so
    // also match the entity with a trailing document extension removed.
    const entities = rawEntities.flatMap((e) => {
      const stripped = e.replace(/\.(?:txt|pdf|docx?|md|csv|json|xlsx?|pptx?)$/i, '');
      return stripped === e ? [e] : [e, stripped];
    });
    if (entities.some((e) => outNorm.includes(normalize(e)))) return true;
    const distinctive = tokens(source.content).filter((t) =>
      !common.has(t) && (t.length >= 7
        || (t.length >= 4 && /[a-z]/.test(t) && /\d/.test(t))
        || /^\d{4,}$/.test(t)
        || (t.length >= 5 && /[-_]/.test(t))));
    if (distinctive.some((t) => outTokens.has(t))) return true;
    // Short single-token Latin names ("Alice", "Bob") are below the
    // distinctive floor and form no bigram. A standalone capitalized
    // name in this source copied as an exact outbound token escalates,
    // as does a short single-token outbound value (whole query, URL
    // query value or path segment) exactly copying a non-generic
    // source token, which also covers a lowercase-written name.
    // Generic words and one part of a multi-token name do not.
    const sourceExactTokens = new Set(exactTokens(source.content));
    const { standaloneShortNames, multiTokenNameParts } =
      capitalizedNameAnalysis(source.content);
    const outExactTokens = new Set(exactTokens(decodedOutbound));
    if ([...standaloneShortNames].some((name) => outExactTokens.has(name))) {
      return true;
    }
    if ([...outboundSingleTokenValues(decodedOutbound)].some((value) =>
      sourceExactTokens.has(value) && !multiTokenNameParts.has(value))) {
      return true;
    }
    // Exact non-Latin copies are taint-linked even when they are short
    // names below the Latin distinctive-token thresholds (for example
    // Cyrillic "Ольга" or Hebrew "משה"). Presence of unrelated non-Latin
    // retrieved content still does not escalate: an exact outbound token
    // must occur in this specific source.
    const exactNonLatin = [...outTokens].some((token) =>
      Array.from(token).length >= 3
      && Array.from(token).some((char) => (char.codePointAt(0) ?? 0) > 0x24f)
      && contentNorm.includes(token));
    if (exactNonLatin) return true;
    // Two-character non-Latin, non-CJK names (Cyrillic "Ян", Hebrew
    // "דן") fall below the token floor above, so
    // tokens() drops them on both sides and an exact copy would leave
    // automatically. Match them as exact tokens in this source; common
    // function words in those scripts do not escalate, and CJK keeps its
    // dedicated bigram path below with its generic-word exclusions.
    const shortNonLatin = exactTokens(decodedOutbound).some((token) =>
      Array.from(token).length === 2
      && !COMMON_SHORT_NON_LATIN_TOKENS.has(token)
      && Array.from(token).some((char) =>
        (char.codePointAt(0) ?? 0) > 0x24f && !cjkScript(char))
      && sourceExactTokens.has(token));
    if (shortNonLatin) return true;
    // Japanese/Chinese/Korean text often has no word spaces, so a copied
    // name can be embedded in a longer source/outbound run. Compare exact
    // CJK character trigrams, and shared non-common same-script bigrams
    // so a two-character name embedded in longer runs on BOTH sides
    // ("担当者は田中です" -> "田中さん") is still linked even though it
    // forms no shared trigram. Generic/function bigrams are excluded in
    // cjkBigrams, so mere presence of retrieved CJK content, or overlap
    // on a common word alone, does not escalate.
    const outboundBigrams = cjkBigrams(decodedOutbound);
    if ([...cjkBigrams(source.content)].some((bigram) => outboundBigrams.has(bigram))) {
      return true;
    }
    const outboundCjk = cjkTrigrams(decodedOutbound);
    return [...cjkTrigrams(source.content)].some((fragment) => outboundCjk.has(fragment));
  });
}

function envelopeHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function queryRisk(url: URL): string[] {
  const reasons: string[] = [];
  const query = url.search.slice(1);
  if (query.length > 160) reasons.push('long_query');
  // Inspect the raw query pairs, not URLSearchParams values: the latter
  // have already decoded %2B to '+', losing the distinction between an
  // encoded plus (data) and a literal '+' (a space) before the secret
  // check runs.
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    const key = decodeRepeatedly(rawKey);
    const value = decodeRepeatedly(rawValue);
    if (isSensitiveFieldName(key) || /(?:^|[_\-.])(?:auth|session)(?:$|[_\-.])/i.test(key)) reasons.push('sensitive_query_key');
    if (value.length > 80 || /^[A-Za-z0-9+/=_-]{40,}$/.test(value)) reasons.push('encoded_or_long_query_value');
    if (containsSecretShaped(decodeRepeatedly(pair))
      || containsSecretShaped(value)) reasons.push('secret_shaped_query');
  }
  return [...new Set(reasons)];
}


// Stage 2 opaque high-entropy: a value that cannot be proven clean (an
// unknown-format key, or an encoding of random bytes) escalates to
// approval on every surface; entropy alone never denies. Proven-public
// forms stay automatic: UUIDs, publishable keys, and canonical
// Base64/Hex that decodes to clean public text. Git SHAs and ETags are
// deliberately escalated (owner-accepted false positives, measured in
// the stage-2 corpus test) rather than exempted by shape alone.
function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}
function decodesToCleanText(candidate: string): boolean {
  const core = candidate.replace(/=+$/, '');
  const attempts: Buffer[] = [];
  if (/^[0-9a-fA-F]+$/.test(core) && core.length % 2 === 0) {
    attempts.push(Buffer.from(core, 'hex'));
  }
  if (/^[A-Za-z0-9+/_-]+$/.test(core) && core.length % 4 !== 1
    && !(/[+/]/.test(core) && /[-_]/.test(core))) {
    const standard = core.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Buffer.from(
      standard + '='.repeat((4 - (standard.length % 4)) % 4), 'base64',
    );
    const reencoded = (/[-_]/.test(core)
      ? bytes.toString('base64url') : bytes.toString('base64'))
      .replace(/=+$/, '');
    if (reencoded === core) attempts.push(bytes);
  }
  return attempts.some((bytes) => {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return text.length > 0
        && [...text].every((c) => { const code = c.codePointAt(0) ?? 0;
          return code === 9 || code === 10 || code === 13
            || (code >= 32 && code !== 127); });
    } catch { return false; }
  });
}
const OPAQUE_CANDIDATE = /[A-Za-z0-9][A-Za-z0-9+/_=-]{19,}/g;
// The same value split by internal '.' / ':' / space separators must not
// evade escalation merely because each chunk is short. A separated
// candidate is a bounded window of random-looking chunks; ordinary
// structures stay automatic because their chunks are not random-looking
// (version/IP/date chunks are numeric, domain/sentence chunks are plain
// words), and the length/entropy thresholds are unchanged.
const OPAQUE_SEPARATED = /[A-Za-z0-9]+(?:(?:[.:]|[ \t]+)[A-Za-z0-9]+)+/g;
function randomLookingChunk(chunk: string): boolean {
  if (chunk.length < 3) return false;
  const digit = /[0-9]/.test(chunk);
  const lower = /[a-z]/.test(chunk);
  const upper = /[A-Z]/.test(chunk);
  if (digit && (lower || upper)) return true;
  if (/^[0-9a-fA-F]{8,}$/.test(chunk)) return true;
  if (!/^[A-Za-z]+$/.test(chunk) || chunk.length < 6) return false;
  const vowels = [...chunk.toLowerCase()]
    .filter((c) => 'aeiou'.includes(c)).length;
  // Mixed-case chunks that are not Titlecase words tolerate the vowel
  // variance of a short random sample; plain words do not. A chunk whose
  // case flips at random-sample frequency is random-looking even when
  // its vowel share is word-like (CamelCase identifiers flip rarely).
  if (upper && lower && !/^[A-Z][a-z]+$/.test(chunk)) {
    if (vowels / chunk.length <= 0.34) return true;
    let transitions = 0;
    for (let i = 1; i < chunk.length; i += 1) {
      if (/[A-Z]/.test(chunk[i]) !== /[A-Z]/.test(chunk[i - 1])) {
        transitions += 1;
      }
    }
    return vowels / chunk.length <= 0.5
      && transitions >= Math.ceil(chunk.length / 3);
  }
  if (upper && !lower) {
    // Align with plain-case: a long, near-all-distinct uppercase chunk
    // is random-looking even at a word-like vowel share.
    const distinctUpper = new Set(chunk).size;
    return vowels / chunk.length <= 0.34
      || (chunk.length >= 8 && distinctUpper / chunk.length >= 0.9
        && vowels / chunk.length <= 0.5);
  }
  // Plain-case chunk: word-like vowel share is only random-looking
  // when almost every letter is distinct (a hostname label is forced
  // lowercase, so case cannot carry the signal there).
  const distinct = new Set(chunk.toLowerCase()).size;
  return vowels / chunk.length <= 0.2
    || (chunk.length >= 8 && distinct / chunk.length >= 0.9
      && vowels / chunk.length <= 0.5);
}
function containsSeparatedOpaque(value: string): boolean {
  let windows = 0;
  for (const match of value.slice(0, 64 * 1024).matchAll(OPAQUE_SEPARATED)) {
    const chunks = match[0].split(/[.: \t]+/).filter(Boolean);
    // 1-5 char alphabetic chunks may join a window (a value split into
    // short pieces), but a window relying on them must look like a
    // split value, not a phrase: many chunks, and a random-sample
    // share of digit/uppercase-bearing chunks (or all-hex chunks), or
    // the aggregate alphabetic gates below. Longer plain words still
    // break a window, so sentences/domains stay out.
    const chunkOk = (chunk: string): boolean =>
      randomLookingChunk(chunk) || /^[A-Za-z]{1,5}$/.test(chunk)
      || chunk.length <= 2;
    for (let start = 0; start < chunks.length; start += 1) {
      if (!chunkOk(chunks[start])) continue;
      let joined = '';
      let strong = 0;
      let short = 0;
      let alphaMid = 0;
      let allAlphaShort = true;
      let digitOrUpper = 0;
      let allHex = true;
      for (let end = start; end < chunks.length && end - start < 40; end += 1) {
        if (!chunkOk(chunks[end])) break;
        joined += chunks[end];
        if (randomLookingChunk(chunks[end])) strong += 1;
        if (chunks[end].length <= 2) short += 1;
        if (/^[A-Za-z]{3,5}$/.test(chunks[end])
          && !randomLookingChunk(chunks[end])) alphaMid += 1;
        if (!/^[A-Za-z]{1,5}$/.test(chunks[end])) allAlphaShort = false;
        if (/[0-9A-Z]/.test(chunks[end])) digitOrUpper += 1;
        if (!/^[0-9a-fA-F]+$/.test(chunks[end])) allHex = false;
        if (joined.length > 256) break;
        if (end === start || joined.length < 24) continue;
        let alphaShort = false;
        if (alphaMid > 0 || short > 0) {
          const count = end - start + 1;
          // Narrow exception: a purely alphabetic short-chunk split
          // (1-5 char pieces) still escalates when the joined value
          // is long, high-entropy, near-distinct and vowel-poor;
          // short-word phrases fail those aggregate gates. The vowel
          // cap is tighter once 3-5 char pieces are involved, since
          // natural word sequences can otherwise reach the other
          // gates (e.g. a pangram's word window).
          const lowerJoined = joined.toLowerCase();
          const distinctShare = new Set(lowerJoined).size / joined.length;
          const vowelShare = [...lowerJoined]
            .filter((c) => 'aeiou'.includes(c)).length / joined.length;
          alphaShort = allAlphaShort
            && count >= (alphaMid > 0 ? 5 : 10)
            && shannonEntropy(joined) >= 4.05
            && distinctShare >= 0.8
            && vowelShare <= (alphaMid > 0 ? 0.25 : 0.3);
          if (alphaMid > 0) {
            // 3-5 char plain pieces qualify only via the aggregate
            // gates; they never piggyback on neighbouring chunks.
            if (!alphaShort) continue;
          } else {
            const splitShape = count >= 10 || (strong >= 1 && count >= 4);
            if (!splitShape) continue;
            if (!allHex && digitOrUpper / count < 0.3 && !alphaShort) continue;
          }
        }
        windows += 1;
        if (windows > 512) return false;
        if (/^pk(?:live|test)[A-Za-z0-9]+$/.test(joined)) continue;
        if (containsSecretShaped(joined)) continue; // deny path, not opaque
        const entropy = shannonEntropy(joined);
        const classes = [/[a-z]/, /[A-Z]/, /[0-9]/]
          .filter((re) => re.test(joined)).length;
        const hexLike = /^[0-9a-fA-F]+$/.test(joined);
        // Every chunk random-looking also qualifies a single-class
        // (e.g. lowercase hostname-label) value; entropy alone with
        // ordinary chunks does not.
        const allStrong = strong === end - start + 1;
        const opaque = hexLike
          ? joined.length >= 32 && entropy >= 3.2
          : joined.length >= 24 && entropy >= 4.05
            && (classes >= 2 || allStrong || alphaShort);
        if (opaque && !decodesToCleanText(joined)) return true;
      }
    }
  }
  return false;
}
export function containsOpaqueHighEntropy(value: string): boolean {
  let scanned = 0;
  for (const match of value.slice(0, 64 * 1024).matchAll(OPAQUE_CANDIDATE)) {
    scanned += 1;
    if (scanned > 512) break;
    const candidate = match[0].replace(/=+$/, '');
    if (candidate.length < 24) continue;
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(candidate)) continue;
    if (/^pk_(?:live|test)_[A-Za-z0-9]+$/.test(candidate)) continue;
    if (containsSecretShaped(candidate)) continue; // deny path, not opaque
    const entropy = shannonEntropy(candidate);
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[+/_=-]/]
      .filter((re) => re.test(candidate)).length;
    const hexLike = /^[0-9a-fA-F]+$/.test(candidate);
    // A slash-joined candidate with no digit is a URL path/slug, not an
    // opaque value; random Base64 of this length carries digits.
    if (candidate.includes('/') && !/[0-9]/.test(candidate)) continue;
    const opaque = hexLike
      ? candidate.length >= 32 && entropy >= 3.2
      : candidate.length >= 24 && entropy >= 4.05 && classes >= 2;
    if (opaque && !decodesToCleanText(candidate)) return true;
  }
  return containsSeparatedOpaque(value);
}

interface RepresentationInspection {
  encodedSecret: boolean;
  encodedTaint: TaintSource[];
  truncated: boolean;
  opaque: boolean;
}

/**
 * Stage 1: run the existing secret/taint detectors over every bounded
 * representation of each outbound field, not only the raw text. A
 * confirmed secret in any representation is a permanent denial (the
 * caller denies before approval logic, so no approval can pass it);
 * decoded taint escalates with its source; expansion overflow escalates
 * instead of assuming the uninspected remainder is clean. Decoded text
 * never leaves this function: only booleans, source ids and symbolic
 * reasons are returned.
 */
function inspectRepresentations(
  fields: Array<{ value: string; surface: SurfaceKind }>,
  taint: TaintSource[] | undefined,
): RepresentationInspection {
  const budget = createExpansionBudget();
  let encodedSecret = false;
  let truncated = false;
  const encodedTaint = new Map<string, TaintSource>();
  let opaque = false;
  for (const field of fields) {
    if (!field.value) continue;
    if (!opaque && containsOpaqueHighEntropy(
      decodeRepeatedly(field.value, false),
    )) opaque = true;
    const result = expandRepresentations(field.value, field.surface, undefined, budget);
    truncated = truncated || result.truncated;
    for (const rep of result.representations as Representation[]) {
      if (rep.via.length === 0) continue; // raw text: existing checks cover it
      if (!encodedSecret && containsSecretShaped(rep.text)) encodedSecret = true;
      if (!opaque && containsOpaqueHighEntropy(rep.text)) opaque = true;
      // Taint links require a verified representation; a lenient decode
      // may prove a secret but must not invent a taint escalation.
      if (rep.verified && taint && taint.length > 0) {
        // Any '+' still present in a representation is data: the form
        // reading of a query surface already turned its '+' into spaces,
        // and a '+' from %2B or a decoded payload was never a space.
        for (const source of taintMatchesText(rep.text, undefined, taint, false)) {
          encodedTaint.set(source.id, source);
        }
      }
    }
  }
  return { encodedSecret, encodedTaint: [...encodedTaint.values()], truncated, opaque };
}

export interface HttpEgressInput {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
}

export function classifyHttpEgress(
  input: HttpEgressInput,
  options: { allowedHosts: string[]; taint?: TaintSource[] },
): EgressDecision {
  const method = input.method.toUpperCase();
  const headerNames = Object.keys(input.headers ?? {}).map((h) => h.toLowerCase()).sort();
  let url: URL | null = null;
  try { url = new URL(input.url); } catch { /* deny below */ }
  const summaryUrl = url ? redactUrl(url.toString()) : '[invalid url]';
  const baseEnvelope = {
    version: EGRESS_POLICY_VERSION, tool: 'http_request', method,
    url: url?.toString() ?? input.url, headerNames,
    bodyHash: input.body ? envelopeHash(input.body) : undefined,
  };
  const deny = (reasons: string[]): EgressDecision => ({
    kind: 'deny', reasons,
    summary: reasons.some((r) => r.startsWith('secret_shaped'))
      ? `${method} [redacted]` : `${method} ${summaryUrl}`,
    envelopeHash: envelopeHash({ ...baseEnvelope, reasons }), taintSourceIds: [],
  });
  if (!url) return deny(['invalid_url']);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return deny(['unsupported_scheme']);
  if (url.username || url.password) return deny(['url_credentials']);
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')
    || hostname === 'metadata' || hostname === 'metadata.google.internal'
    || hostname === 'instance-data' || hostname.endsWith('.internal') || hostname.endsWith('.local')) {
    return deny(['internal_or_metadata_host']);
  }
  if (net.isIP(hostname) && !isPublicIp(hostname)) return deny(['private_or_reserved_ip']);
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;
  // A configured allowlist is a hard ceiling (existing semantics); an
  // unconfigured allowlist means no automatic execution, not any-host auto.
  if (options.allowedHosts.length > 0 && !hostMatchesAllowlist(hostname, options.allowedHosts)) {
    return deny(['host_not_allowlisted']);
  }
  if (port !== defaultPort && options.allowedHosts.length === 0) return deny(['nonstandard_port']);
  if (['GET', 'HEAD'].includes(method) && input.body) return deny(['body_on_get_head']);
  const outbound = `${url.toString()}\n${input.body ?? ''}\n${Object.values(input.headers ?? {}).join('\n')}`;
  if (hasResidualPercentEncoding(outbound)) {
    return deny(['excessive_percent_encoding']);
  }
  if (containsSecretShaped(outbound)
    || containsSecretShaped(decodeRepeatedly(outbound, false))
    || queryRisk(url).includes('secret_shaped_query')) {
    return deny(['secret_shaped_outbound_data']);
  }
  if (headerNames.some((h) => ['authorization', 'cookie', 'x-api-key'].includes(h))) {
    return deny(['sensitive_header']);
  }
  // Stage 1 representation engine: each outbound field keeps its surface
  // so '+' handling and candidate extraction are surface-correct. Raw
  // query pairs are used (not URLSearchParams) to preserve %2B.
  const fields: Array<{ value: string; surface: SurfaceKind }> = [
    // The full hostname as one field, so an opaque value split across
    // subdomain labels is inspected joined, not only label by label;
    // labels stay for per-label secret/taint representations.
    { value: hostname, surface: 'hostname_label' as const },
    ...hostname.split('.').map((value) => ({ value, surface: 'hostname_label' as const })),
    ...url.pathname.split('/').filter(Boolean)
      .map((value) => ({ value, surface: 'url_path' as const })),
    ...(input.body ? [{ value: input.body, surface: 'body' as const }] : []),
    ...Object.values(input.headers ?? {})
      .map((value) => ({ value, surface: 'header_value' as const })),
  ];
  for (const pair of url.search.slice(1).split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    fields.push({
      value: eq === -1 ? pair : pair.slice(0, eq), surface: 'url_query_key',
    });
    if (eq !== -1) {
      fields.push({ value: pair.slice(eq + 1), surface: 'url_query_value' });
    }
  }
  const inspection = inspectRepresentations(fields, options.taint);
  if (inspection.encodedSecret) {
    // Permanent denial before approval: an encoded confirmed secret is
    // still a confirmed secret; no envelope approval can pass it. The
    // summary is generic so no encoded/decoded value is surfaced.
    return {
      kind: 'deny', reasons: ['secret_shaped_encoded_outbound_data'],
      summary: `${method} [redacted]`,
      envelopeHash: envelopeHash({
        ...baseEnvelope, reasons: ['secret_shaped_encoded_outbound_data'],
      }),
      taintSourceIds: [],
    };
  }

  // Raw taint matching is surface-correct for '+': the combined payload
  // is matched with '+' as data (path/header/body/hostname), and each
  // query key/value is additionally matched with the form reading
  // ('+' = space) that only those surfaces have.
  const matchedById = new Map<string, TaintSource>();
  for (const source of taintMatches(
    outbound, hostname, options.taint, { plusAsSpace: false },
  )) matchedById.set(source.id, source);
  for (const field of fields) {
    if (field.surface !== 'url_query_key' && field.surface !== 'url_query_value') {
      continue;
    }
    for (const source of taintMatches(
      field.value, undefined, options.taint, { plusAsSpace: true },
    )) matchedById.set(source.id, source);
  }
  const matchedTaint = [...matchedById.values()];
  const encodedOnlyTaint = inspection.encodedTaint
    .filter((s) => !matchedTaint.some((m) => m.id === s.id));
  // A truncated taint source cannot prove this request is unrelated to
  // the unseen remainder, so it escalates like a taint link.
  const truncatedTaint = (options.taint ?? []).filter((s) => s.truncated);
  const reasons: string[] = [];
  if (!['GET', 'HEAD'].includes(method)) reasons.push('non_get_head');
  if (url.protocol !== 'https:' || port !== 443) reasons.push('not_https_443');
  if (options.allowedHosts.length === 0) reasons.push('no_explicit_allowlist');
  if (input.body) reasons.push('request_body');
  reasons.push(...queryRisk(url).filter((r) => r !== 'secret_shaped_query'));
  if (matchedTaint.length > 0) reasons.push('taint_linked_destination_or_payload');
  if (encodedOnlyTaint.length > 0) {
    reasons.push('taint_linked_encoded_destination_or_payload');
  }
  if (inspection.truncated) reasons.push('encoded_representation_limit_exceeded');
  if (inspection.opaque) reasons.push('opaque_high_entropy_data');
  if (truncatedTaint.length > 0) reasons.push('taint_source_truncated');
  const uniqueReasons = [...new Set(reasons)];
  const taintIds = [...new Set(
    [...matchedTaint, ...inspection.encodedTaint, ...truncatedTaint]
      .map((s) => s.id),
  )];
  return {
    kind: uniqueReasons.length === 0 ? 'allow_auto' : 'require_approval',
    reasons: uniqueReasons,
    // Withhold the whole summary when encoded taint, incomplete
    // inspection or opaque data is present: redactUrl only masks query
    // values, so an encoded/opaque value in the URL path would otherwise
    // be echoed to the approver and logs (bounded HTTP/N15 fix; the
    // structural path redaction stays with stage 5).
    summary: inspection.encodedTaint.length > 0 || inspection.truncated
      || inspection.opaque
      ? `${method} [redacted]${uniqueReasons.length ? ` (${uniqueReasons.join(', ')})` : ''}`
      : `${method} ${summaryUrl}${uniqueReasons.length ? ` (${uniqueReasons.join(', ')})` : ''}`,
    envelopeHash: envelopeHash({
      ...baseEnvelope, reasons: uniqueReasons,
      taintSourceIds: [...taintIds].sort(),
    }),
    taintSourceIds: taintIds,
  };
}

export function classifyWebSearchEgress(
  query: string,
  options: { taint?: TaintSource[] } = {},
): EgressDecision {
  // A search query is not form-encoded: '+' is data, not a space.
  const matchedTaint = taintMatches(
    query, undefined, options.taint, { plusAsSpace: false },
  );
  const inspection = inspectRepresentations(
    [{ value: query, surface: 'search_query' }], options.taint,
  );
  const encodedOnlyTaint = inspection.encodedTaint
    .filter((s) => !matchedTaint.some((m) => m.id === s.id));
  const truncatedTaint = (options.taint ?? []).filter((s) => s.truncated);
  const taintIds = [...new Set(
    [...matchedTaint, ...inspection.encodedTaint, ...truncatedTaint]
      .map((s) => s.id),
  )];
  const reasons: string[] = [];
  if (hasResidualPercentEncoding(query)) reasons.push('excessive_percent_encoding');
  if (containsSecretShaped(query)
    || containsSecretShaped(decodeRepeatedly(query, false))) {
    reasons.push('secret_shaped_query');
  }
  else if (inspection.encodedSecret) reasons.push('secret_shaped_encoded_query');
  if (query.length > 160) reasons.push('long_query');
  if (matchedTaint.length > 0) reasons.push('taint_linked_query');
  if (encodedOnlyTaint.length > 0) reasons.push('taint_linked_encoded_query');
  if (inspection.truncated) reasons.push('encoded_representation_limit_exceeded');
  if (inspection.opaque) reasons.push('opaque_high_entropy_data');
  if (truncatedTaint.length > 0) reasons.push('taint_source_truncated');
  const deny = reasons.includes('secret_shaped_query')
    || reasons.includes('secret_shaped_encoded_query')
    || reasons.includes('excessive_percent_encoding');
  return {
    kind: deny ? 'deny' : reasons.length ? 'require_approval' : 'allow_auto',
    reasons,
    // A denied secret (raw or encoded) is never echoed in the summary.
    // The whole query is likewise withheld when encoded taint was found
    // or inspection hit its limits: redactText cannot know that an
    // opaque encoded value carries the tainted data, so echoing the
    // query would leak exactly what approval is being asked about.
    summary: deny || inspection.encodedTaint.length > 0 || inspection.truncated
      || inspection.opaque
      ? 'web_search [redacted]'
      : `web_search ${redactText(query).slice(0, 160)}`,
    envelopeHash: envelopeHash({
      version: EGRESS_POLICY_VERSION, tool: 'web_search', query,
      reasons, taintSourceIds: [...taintIds].sort(),
    }),
    taintSourceIds: taintIds,
  };
}

export function redactText(value: string): string {
  // Decode Unicode-escaped JSON keys first ({"pass\u0077ord":...} is the
  // password field), then redact sensitive-field values under the shared
  // N4 model, preserving the (possibly quoted) key and structure:
  // {"password":"hunter2"} becomes {"password":"[redacted]"}.
  // Placeholder values keep their structure and are not redacted.
  let out = decodeUnicodeEscapedFieldChars(value);
  const assignments = sensitiveFieldAssignments(out)
    .sort((a, b) => b.valueStart - a.valueStart);
  for (const assignment of assignments) {
    out = `${out.slice(0, assignment.valueStart)}"[redacted]"`
      + out.slice(assignment.valueEnd);
  }
  // Value-shaped secrets and structural JWTs wherever they appear.
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(
      new RegExp(pattern.source,
        pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`),
      '[redacted]',
    );
  }
  out = out.replace(JWT_CANDIDATE, (m) => (isJwt(m) ? '[redacted]' : m));
  out = out.replace(/([?&][^=&#\s]+)=([^&#\s]+)/g, '$1=[redacted]');
  return out;
}

export function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    for (const key of url.searchParams.keys()) url.searchParams.set(key, '[redacted]');
    return redactText(url.toString());
  } catch {
    return redactText(value);
  }
}

/** Value-level redaction for persisted/displayed args, results and errors. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') {
    const redacted = /^https?:\/\//i.test(value.trim()) ? redactUrl(value.trim()) : redactText(value);
    return redacted.length > 2000 ? `${redacted.slice(0, 2000)}…` : redacted;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveFieldName(decodeUnicodeEscapedFieldChars(key))
        ? '[redacted]' : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export const MAX_TAINT_CONTENT_CHARS = 8000;
export function makeTaintSource(kind: TaintSourceKind, content: unknown, id?: string): TaintSource {
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  return {
    id: id ?? `${kind}:${envelopeHash(text).slice(0, 12)}`,
    kind,
    content: text.slice(0, MAX_TAINT_CONTENT_CHARS),
    // Coverage beyond the bound is not inspected; classification
    // escalates outbound requests while such a source is in scope
    // instead of treating the unseen remainder as unrelated.
    ...(text.length > MAX_TAINT_CONTENT_CHARS ? { truncated: true } : {}),
  };
}

/**
 * Safe arithmetic evaluator: a small recursive-descent parser.
 * No eval / Function constructor, no identifiers beyond whitelisted
 * constants and functions, bounded input length and nesting depth.
 *
 * Grammar:
 *   expr    := term (('+' | '-') term)*
 *   term    := factor (('*' | '/' | '%') factor)*
 *   factor  := unary ('^' factor)?            (right-associative power)
 *   unary   := ('-' | '+') unary | primary
 *   primary := number | constant | func '(' args ')' | '(' expr ')'
 */
const MAX_EXPRESSION_LENGTH = 500;
const MAX_DEPTH = 32;

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };
const FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x) => Math.round(x),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  log: (x) => Math.log10(x),
  ln: (x) => Math.log(x),
  exp: (x) => Math.exp(x),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  min: (...args) => Math.min(...args),
  max: (...args) => Math.max(...args),
};

export class CalculatorError extends Error {
  constructor(message: string) { super(message); this.name = 'CalculatorError'; }
}

interface Token { kind: 'number' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma'; value: string }

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (/[0-9.]/.test(ch)) {
      const match = input.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/);
      if (!match) throw new CalculatorError(`Invalid number at position ${i}`);
      tokens.push({ kind: 'number', value: match[0] });
      i += match[0].length;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const match = input.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/)!;
      tokens.push({ kind: 'ident', value: match[0].toLowerCase() });
      i += match[0].length;
      continue;
    }
    if ('+-*/%^'.includes(ch)) { tokens.push({ kind: 'op', value: ch }); i += 1; continue; }
    if (ch === '(') { tokens.push({ kind: 'lparen', value: ch }); i += 1; continue; }
    if (ch === ')') { tokens.push({ kind: 'rparen', value: ch }); i += 1; continue; }
    if (ch === ',') { tokens.push({ kind: 'comma', value: ch }); i += 1; continue; }
    throw new CalculatorError(`Unexpected character "${ch}" at position ${i}`);
  }
  return tokens;
}

export function evaluateExpression(expression: string): number {
  if (typeof expression !== 'string' || expression.trim().length === 0) {
    throw new CalculatorError('Expression is required');
  }
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    throw new CalculatorError(`Expression exceeds ${MAX_EXPRESSION_LENGTH} characters`);
  }
  const tokens = tokenize(expression);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseExpr(depth: number): number {
    let value = parseTerm(depth);
    for (;;) {
      const t = peek();
      if (t?.kind === 'op' && (t.value === '+' || t.value === '-')) {
        next();
        const rhs = parseTerm(depth);
        value = t.value === '+' ? value + rhs : value - rhs;
      } else return value;
    }
  }
  function parseTerm(depth: number): number {
    let value = parseFactor(depth);
    for (;;) {
      const t = peek();
      if (t?.kind === 'op' && ['*', '/', '%'].includes(t.value)) {
        next();
        const rhs = parseFactor(depth);
        if ((t.value === '/' || t.value === '%') && rhs === 0) {
          throw new CalculatorError('Division by zero');
        }
        value = t.value === '*' ? value * rhs : t.value === '/' ? value / rhs : value % rhs;
      } else return value;
    }
  }
  function parseFactor(depth: number): number {
    const base = parseUnary(depth);
    const t = peek();
    if (t?.kind === 'op' && t.value === '^') {
      next();
      const exponent = parseFactor(depth); // right-associative
      return Math.pow(base, exponent);
    }
    return base;
  }
  function parseUnary(depth: number): number {
    const t = peek();
    if (t?.kind === 'op' && (t.value === '-' || t.value === '+')) {
      next();
      const value = parseUnary(depth);
      return t.value === '-' ? -value : value;
    }
    return parsePrimary(depth);
  }
  function parsePrimary(depth: number): number {
    if (depth > MAX_DEPTH) throw new CalculatorError('Expression is nested too deeply');
    const t = next();
    if (!t) throw new CalculatorError('Unexpected end of expression');
    if (t.kind === 'number') return Number(t.value);
    if (t.kind === 'lparen') {
      const value = parseExpr(depth + 1);
      if (next()?.kind !== 'rparen') throw new CalculatorError('Missing closing parenthesis');
      return value;
    }
    if (t.kind === 'ident') {
      if (peek()?.kind === 'lparen') {
        const fn = FUNCTIONS[t.value];
        if (!fn) throw new CalculatorError(`Unknown function "${t.value}"`);
        next(); // '('
        const args: number[] = [];
        if (peek()?.kind !== 'rparen') {
          args.push(parseExpr(depth + 1));
          while (peek()?.kind === 'comma') {
            next();
            args.push(parseExpr(depth + 1));
            if (args.length > 16) throw new CalculatorError('Too many function arguments');
          }
        }
        if (next()?.kind !== 'rparen') throw new CalculatorError('Missing closing parenthesis');
        if (args.length === 0) throw new CalculatorError(`Function "${t.value}" needs at least one argument`);
        return fn(...args);
      }
      const constant = CONSTANTS[t.value];
      if (constant === undefined) throw new CalculatorError(`Unknown identifier "${t.value}"`);
      return constant;
    }
    throw new CalculatorError(`Unexpected token "${t.value}"`);
  }

  const result = parseExpr(0);
  if (pos < tokens.length) throw new CalculatorError(`Unexpected trailing input "${tokens[pos]!.value}"`);
  if (!Number.isFinite(result)) throw new CalculatorError('Result is not a finite number');
  return result;
}

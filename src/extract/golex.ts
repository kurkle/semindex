import { normalizeNewlines } from '../hash.js'

/** One Go token. `I` identifier, `S` string or rune, `N` number, `kw` keyword, `op` operator or punctuation. */
export interface GoToken {
  k: 'I' | 'S' | 'N' | 'kw' | 'op'
  v: string
  /** Offset into the newline-normalized source. */
  start: number
  end: number
  /** 1-based line where the token starts. */
  line: number
  /** Line where the token ends; differs from `line` for raw strings. */
  endLine: number
}

const KEYWORDS = new Set([
  'break',
  'case',
  'chan',
  'const',
  'continue',
  'default',
  'defer',
  'else',
  'fallthrough',
  'for',
  'func',
  'go',
  'goto',
  'if',
  'import',
  'interface',
  'map',
  'package',
  'range',
  'return',
  'select',
  'struct',
  'switch',
  'type',
  'var',
])

const SEMI_KEYWORDS = new Set(['break', 'continue', 'fallthrough', 'return'])
const SEMI_OPS = new Set(['++', '--', ')', ']', '}'])

// Longest first, so a longer operator is never split into shorter ones.
const OPERATORS = [
  '<<=',
  '>>=',
  '&^=',
  '...',
  '&&',
  '||',
  '<-',
  '++',
  '--',
  '==',
  '!=',
  '<=',
  '>=',
  ':=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '<<',
  '>>',
  '&^',
]

const IDENT_START = /[\p{L}_]/u
const IDENT_PART = /[\p{L}\p{Nd}_]/u
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9'
const isHex = (c: string | undefined): boolean => c !== undefined && /[0-9a-fA-F]/.test(c)

/** End offset of the number starting at `i`. The exponent letter depends on the base: `e` in decimal, `p` in hex. */
function scanNumber(s: string, i: number): number {
  const prefix = s[i] === '0' ? s[i + 1]?.toLowerCase() : undefined
  let j = i
  if (prefix === 'b' || prefix === 'o') {
    j += 2
    while (isDigit(s[j]) || s[j] === '_') j++
  } else {
    const hex = prefix === 'x'
    const digit = hex ? isHex : isDigit
    const exp = hex ? 'p' : 'e'
    if (hex) j += 2
    while (digit(s[j]) || s[j] === '_') j++
    if (s[j] === '.') {
      j++
      while (digit(s[j]) || s[j] === '_') j++
    }
    if (s[j]?.toLowerCase() === exp) {
      let k = j + 1
      if (s[k] === '+' || s[k] === '-') k++
      if (isDigit(s[k])) {
        j = k
        while (isDigit(s[j]) || s[j] === '_') j++
      }
    }
  }
  return s[j] === 'i' ? j + 1 : j
}

/** End offset of a quoted string or rune starting at `i`; an unescaped newline ends it. */
function scanQuoted(s: string, i: number): number {
  const q = s[i]
  let j = i + 1
  while (j < s.length && s[j] !== q && s[j] !== '\n') j += s[j] === '\\' ? 2 : 1
  return s[j] === q ? j + 1 : Math.min(j, s.length)
}

/** Scans Go source into tokens, inserting automatic semicolons. Only reads text; never runs code. */
export function lexGo(source: string): GoToken[] {
  const s = normalizeNewlines(source)
  const out: GoToken[] = []
  let line = 1
  let i = 0
  let needSemi = false

  const push = (k: GoToken['k'], start: number, end: number, startLine: number, text?: string): void => {
    const v = text ?? s.slice(start, end)
    out.push({ k, v, start, end, line: startLine, endLine: line })
    needSemi =
      k === 'I' || k === 'S' || k === 'N' || (k === 'kw' && SEMI_KEYWORDS.has(v)) || (k === 'op' && SEMI_OPS.has(v))
  }
  const semi = (at: number): void => {
    if (needSemi) push('op', at, at, line, ';')
    // push() re-derives needSemi from ';', which is false.
    needSemi = false
  }

  while (i < s.length) {
    const c = s[i] as string
    const next = s[i + 1]
    if (c === '\n') {
      semi(i)
      line++
      i++
    } else if (c === ' ' || c === '\t') {
      i++
    } else if (c === '/' && next === '/') {
      while (i < s.length && s[i] !== '\n') i++
    } else if (c === '/' && next === '*') {
      const close = s.indexOf('*/', i + 2)
      const end = close < 0 ? s.length : close + 2
      const newlines = s.slice(i, end).split('\n').length - 1
      if (newlines > 0) semi(i)
      line += newlines
      i = end
    } else if (c === '`') {
      const startLine = line
      const close = s.indexOf('`', i + 1)
      const end = close < 0 ? s.length : close + 1
      line += s.slice(i, end).split('\n').length - 1
      push('S', i, end, startLine)
      i = end
    } else if (c === '"' || c === "'") {
      const end = scanQuoted(s, i)
      push('S', i, end, line)
      i = end
    } else if (isDigit(c) || (c === '.' && isDigit(next))) {
      const end = scanNumber(s, i)
      push('N', i, end, line)
      i = end
    } else if (IDENT_START.test(c)) {
      let end = i + 1
      while (end < s.length && IDENT_PART.test(s[end] as string)) end++
      const word = s.slice(i, end)
      push(KEYWORDS.has(word) ? 'kw' : 'I', i, end, line)
      i = end
    } else {
      const op = OPERATORS.find((o) => s.startsWith(o, i)) ?? c
      push('op', i, i + op.length, line)
      i += op.length
    }
  }
  semi(s.length)
  return out
}

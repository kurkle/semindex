import { normalizeNewlines, sha1 } from '../hash.js'
import { type GoToken, lexGo } from './golex.js'
import type { Chunk } from './types.js'

const OPEN = new Set(['{', '(', '['])
const CLOSE = new Set(['}', ')', ']'])

const isOp = (t: GoToken | undefined, v: string): boolean => t?.k === 'op' && t.v === v

/** Index of the token that closes the group opened at `open`, or -1 when it is never closed. */
function matching(toks: GoToken[], open: number): number {
  let depth = 0
  for (let i = open; i < toks.length; i++) {
    const t = toks[i] as GoToken
    if (t.k !== 'op') continue
    if (OPEN.has(t.v)) depth++
    else if (CLOSE.has(t.v) && --depth === 0) return i
  }
  return -1
}

/** Index of the `[` that opens the group closed by the `]` at `close`, or -1. */
function openingBefore(toks: GoToken[], close: number): number {
  let depth = 0
  for (let i = close; i >= 0; i--) {
    const t = toks[i] as GoToken
    if (t.k !== 'op') continue
    if (CLOSE.has(t.v)) depth++
    else if (OPEN.has(t.v) && --depth === 0) return i
  }
  return -1
}

/**
 * Whether the identifier at `j` names the callee of a call: it is followed by `(`, or by type
 * arguments and then `(`. An identifier that ends a slice, array, map, channel or pointer type,
 * as in `[]byte(x)`, is a conversion to that type, not a call of the name.
 */
function isCallee(toks: GoToken[], j: number): boolean {
  let next = j + 1
  if (isOp(toks[next], '[')) {
    const close = matching(toks, next)
    if (close < 0) return false
    next = close + 1
  }
  if (!isOp(toks[next], '(')) return false
  let k = j
  while (toks[k - 1]?.v === '.' && toks[k - 2]?.k === 'I') k -= 2
  while (isOp(toks[k - 1], '*')) k--
  let p = k - 1
  if (toks[p]?.v === 'chan' || (isOp(toks[p], '<-') && toks[p - 1]?.v === 'chan')) return false
  while (isOp(toks[p], ']')) {
    const b = openingBefore(toks, p)
    if (b < 0) return true
    if (isOp(toks[b - 1], ']')) {
      p = b - 1
      continue
    }
    const before = toks[b - 1]
    return before?.k === 'I' || before?.k === 'S' || before?.k === 'N' || isOp(before, ')') || isOp(before, '}')
  }
  return true
}

/** Local name of an import: the alias, else the last path segment without a trailing `/vN`. */
function localName(path: string, alias?: string): string | undefined {
  const name =
    alias ??
    path
      .split('/')
      .filter((s) => !/^v\d+$/.test(s))
      .pop()
  return name && name !== '_' && name !== '.' ? name : undefined
}

const unquote = (v: string): string => v.slice(1, -1)

/** Maps local package names to import paths for the imports at the top level of the file. */
function parseImports(toks: GoToken[], i: number, into: Map<string, string>): number {
  const add = (from: number): number => {
    const alias = toks[from]?.k === 'I' || isOp(toks[from], '.') ? toks[from] : undefined
    const str = toks[alias ? from + 1 : from]
    if (str?.k !== 'S') return from + 1
    const path = unquote(str.v)
    const name = localName(path, alias?.v)
    if (name) into.set(name, path)
    return alias ? from + 2 : from + 1
  }
  if (!isOp(toks[i + 1], '(')) return add(i + 1)
  const close = matching(toks, i + 1)
  for (let j = i + 2; j < (close < 0 ? toks.length : close); ) j = isOp(toks[j], ';') ? j + 1 : add(j)
  return close < 0 ? toks.length : close + 1
}

/** Index of the body `{` of the declaration whose name ends before `from`, or -1 when it has none. */
function findBody(toks: GoToken[], from: number): number {
  let depth = 0
  for (let i = from; i < toks.length; i++) {
    const t = toks[i] as GoToken
    if (t.k === 'kw' && (t.v === 'struct' || t.v === 'interface') && isOp(toks[i + 1], '{')) {
      const end = matching(toks, i + 1)
      if (end < 0) return -1
      i = end
    } else if (t.k === 'op') {
      if (t.v === '(' || t.v === '[') depth++
      else if (t.v === ')' || t.v === ']') depth--
      else if (t.v === '{' && depth === 0) return i
      else if (t.v === ';' && depth === 0) return -1
    }
  }
  return -1
}

/** Receiver type name from the group opened at `open`: brackets removed, last identifier taken. */
function receiverType(toks: GoToken[], open: number, close: number): string | undefined {
  let last: string | undefined
  for (let i = open + 1; i < close; i++) {
    const t = toks[i] as GoToken
    if (isOp(t, '[')) i = matching(toks, i)
    else if (t.k === 'I') last = t.v
    if (i < 0) return undefined
  }
  return last
}

/** Top-level Go functions and methods, with a body, as chunks. Parses text only; never runs code. */
export function extractGo(_path: string, source: string): Chunk[] {
  const src = normalizeNewlines(source)
  const toks = lexGo(src)
  const imports = new Map<string, string>()
  const chunks: Chunk[] = []
  let depth = 0
  for (let i = 0; i < toks.length; ) {
    const t = toks[i] as GoToken
    const prev = toks[i - 1]
    const atStart = !prev || isOp(prev, ';') || isOp(prev, '}')
    if (depth === 0 && atStart && t.k === 'kw' && t.v === 'import') {
      i = parseImports(toks, i, imports)
      continue
    }
    if (depth === 0 && atStart && t.k === 'kw' && t.v === 'func') {
      const chunk = parseFunc(toks, i, src, imports)
      if (chunk) {
        chunks.push(chunk.chunk)
        i = chunk.next
        continue
      }
    }
    if (t.k === 'op') {
      if (OPEN.has(t.v)) depth++
      else if (CLOSE.has(t.v)) depth--
    }
    i++
  }
  return chunks
}

function parseFunc(
  toks: GoToken[],
  at: number,
  src: string,
  imports: Map<string, string>
): { chunk: Chunk; next: number } | undefined {
  const func = toks[at] as GoToken
  let i = at + 1
  let recv: string | undefined
  if (isOp(toks[i], '(')) {
    const close = matching(toks, i)
    if (close < 0) return undefined
    recv = receiverType(toks, i, close)
    i = close + 1
  }
  const nameTok = toks[i]
  if (nameTok?.k !== 'I') return undefined
  const open = findBody(toks, i + 1)
  if (open < 0) return undefined
  const close = matching(toks, open)
  if (close < 0) return undefined

  const own = toks.slice(at, close + 1)
  const norm = own
    .filter((t) => !(isOp(t, ';') && t.start === t.end))
    .map((t) => (t.k === 'I' || t.k === 'S' || t.k === 'N' ? t.k : t.v))
  const calls = new Set<string>()
  const uses = new Set<string>()
  for (let j = open + 1; j < close; j++) {
    const t = toks[j] as GoToken
    if (t.k !== 'I') continue
    if (t.v !== nameTok.v && isCallee(toks, j)) calls.add(t.v)
    // Shadowing of a package name by a local variable or parameter is not tracked.
    const path = imports.get(t.v)
    const member = toks[j + 2]
    if (path && isOp(toks[j + 1], '.') && member?.k === 'I' && !isOp(toks[j - 1], '.')) uses.add(`${path}:${member.v}`)
  }
  const text = src.slice(func.start, (toks[close] as GoToken).end)
  return {
    next: close + 1,
    chunk: {
      kind: 'function',
      name: recv ? `${recv}.${nameTok.v}` : nameTok.v,
      line: func.line,
      endLine: (toks[close] as GoToken).endLine,
      n: norm.length,
      astHash: sha1(norm.join(' ')).slice(0, 16),
      textHash: sha1(text).slice(0, 16),
      calls: [...calls].sort(),
      ...(uses.size ? { uses: [...uses].sort() } : {}),
      exported: /\p{Lu}/u.test(nameTok.v[0] ?? ''),
      text,
    },
  }
}

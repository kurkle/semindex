import { describe, expect, it } from 'vitest'
import { lexGo } from '../src/extract/golex.js'

const vals = (src: string): string[] => lexGo(src).map((t) => t.v)

describe('lexGo', () => {
  it('gives a multi-line raw string as one token with its offsets and lines', () => {
    const src = 'x := `a\nb\nc`\ny'
    const tok = lexGo(src).find((t) => t.k === 'S')
    expect(tok).toEqual({ k: 'S', v: '`a\nb\nc`', start: 5, end: 12, line: 1, endLine: 3 })
    expect(lexGo(src).find((t) => t.v === 'y')?.line).toBe(4)
  })

  it('produces no brace token for braces in a comment, a string or a rune', () => {
    const src = '// {\n/* } { */\ns := "{ }"\nr := \'{\'\nq := \'\\\'\'\nt := "\\"}"\n'
    const braces = lexGo(src).filter((t) => t.v === '{' || t.v === '}')
    expect(braces).toEqual([])
    expect(lexGo("'{'").map((t) => [t.k, t.v])).toEqual([
      ['S', "'{'"],
      ['op', ';'],
    ])
  })

  it('inserts a semicolon after return and ")" at a line end, not after "{"', () => {
    expect(vals('return\nf()\nif x {\ny++\n}')).toEqual([
      'return',
      ';',
      'f',
      '(',
      ')',
      ';',
      'if',
      'x',
      '{',
      'y',
      '++',
      ';',
      '}',
      ';',
    ])
  })

  it('inserts a zero-width semicolon at end of input and for a block comment with a newline', () => {
    const toks = lexGo('a /* x\n */ b')
    expect(toks.map((t) => t.v)).toEqual(['a', ';', 'b', ';'])
    expect(toks[1]).toMatchObject({ start: 2, end: 2 })
    expect(vals('a /* x */ b')).toEqual(['a', 'b', ';'])
  })

  it('scans numbers by base', () => {
    expect(vals('0xE+1')).toEqual(['0xE', '+', '1', ';'])
    expect(vals('0x1E-2')).toEqual(['0x1E', '-', '2', ';'])
    expect(vals('0x1p-2')).toEqual(['0x1p-2', ';'])
    expect(vals('1e+3')).toEqual(['1e+3', ';'])
    expect(vals('1p+3')).toEqual(['1', 'p', '+', '3', ';'])
    expect(vals('0b1_0+1')).toEqual(['0b1_0', '+', '1', ';'])
    expect(vals('0x_FF')).toEqual(['0x_FF', ';'])
    expect(vals('1.5e-3i')).toEqual(['1.5e-3i', ';'])
    expect(vals('.5')).toEqual(['.5', ';'])
  })

  it('matches operators longest-first and classifies keywords', () => {
    expect(vals('a &^= b...')).toEqual(['a', '&^=', 'b', '...'])
    expect(lexGo('func x').map((t) => t.k)).toEqual(['kw', 'I', 'op'])
  })

  it('gives the same offsets for CRLF and LF input', () => {
    expect(lexGo('a\r\nb\r\n')).toEqual(lexGo('a\nb\n'))
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { extractGo } from '../src/extract/go.js'

const names = (src: string): string[] => extractGo('a.go', src).map((c) => c.name)

describe('extractGo', () => {
  it('names the five receiver forms Type.Method', () => {
    const src = [
      'func (s *Box[T]) A() {}',
      'func (Box) B() {}',
      'func (*Box) C() {}',
      'func (_ Box) D() {}',
      'func (b Box[K, V]) E() {}',
      'func Free() {}',
    ].join('\n')
    expect(names(src)).toEqual(['Box.A', 'Box.B', 'Box.C', 'Box.D', 'Box.E', 'Free'])
  })

  it('runs from func to the closing brace and leaves out the doc comment', () => {
    const src = 'package p\n\n// Doc {\nfunc Foo() {\n\tx := 1\n}\n\nvar y = 2\n'
    const [c] = extractGo('a.go', src)
    expect(c?.kind).toBe('function')
    expect(c?.line).toBe(4)
    expect(c?.endLine).toBe(6)
    expect(c?.text).toBe('func Foo() {\n\tx := 1\n}')
  })

  it('is not confused by braces in strings, comments, runes, tags, generics or struct results', () => {
    const src = [
      'func A() string {',
      '\t// }',
      "\tr := '}'",
      '\ts := `}{`',
      '\t_ = r',
      '\treturn s',
      '}',
      'type T struct { X int `json:"}"` }',
      'func B[T interface{ ~int }](x T) struct{} {',
      '\tf := func() { go func() {}() }',
      '\tf()',
      '\treturn struct{}{}',
      '}',
      'func C() (m map[string]interface{}) { return }',
      'func D()',
    ].join('\n')
    const cs = extractGo('a.go', src)
    expect(cs.map((c) => c.name)).toEqual(['A', 'B', 'C'])
    expect(cs[0]?.endLine).toBe(7)
    expect(cs[1]?.line).toBe(9)
    expect(cs[1]?.endLine).toBe(13)
    expect(cs[2]?.text).toBe('func C() (m map[string]interface{}) { return }')
  })

  it('hashes a renamed copy the same and a different function differently', () => {
    const a = extractGo('a.go', 'func (s *S) Foo(a int) int { x := a + 1; return x }')[0]
    const b = extractGo('a.go', 'func (t *T) Bar(q int) int { y := q + 2; return y }')[0]
    const c = extractGo('a.go', 'func (s *S) Foo(a int) int { x := a * 1; return x }')[0]
    expect(a?.astHash).toMatch(/^[0-9a-f]{16}$/)
    expect(a?.astHash).toBe(b?.astHash)
    expect(a?.astHash).not.toBe(c?.astHash)
    expect(a?.n).toBe(b?.n)
  })

  it('collects calls without the own name, deduped and sorted', () => {
    const src = 'func Foo() {\n\tz()\n\tx.b()\n\tFoo()\n\tz()\n\ta.c()\n}'
    expect(extractGo('a.go', src)[0]?.calls).toEqual(['b', 'c', 'z'])
  })

  it.each([
    ['[]byte(x)', []],
    ['[]T(nil)', []],
    ['map[K]V(m)', []],
    ['[]*T(x)', []],
    ['[]pkg.T(x)', []],
    ['chan int(x)', []],
    ['chan<- int(x)', []],
    ['_ = []int{1}[i] * F(y)', ['F']],
    ['[][]byte(x)', []],
    ['map[K][]V(m)', []],
    ['[4][]T(x)', []],
    ['F[T]()', ['F']],
    ['F[K, V](x)', ['F']],
    ['pkg.F[T](x)', ['F']],
    ['F[G[int]](x)', ['F']],
    ['byte(x)', ['byte']],
    ['a[i](x)', ['a']],
    ['_ = a[i] * T(y)', ['T']],
  ])('reads %s as the calls %j', (expr, calls) => {
    const src = `func Foo() {\n\t${expr.startsWith('_') ? expr : `_ = ${expr}`}\n}`
    expect(extractGo('a.go', src)[0]?.calls).toEqual(calls)
  })

  it('collects package uses by import path, with aliases and versions, ignoring _ and .', () => {
    const src = [
      'import "fmt"',
      'import h "net/http"',
      'import (',
      '\t"github.com/x/y/v2"',
      '\t_ "embed"',
      '\t. "strings"',
      ')',
      'func Foo() {',
      '\tfmt.Println(h.Get, y.New, embed.X, strings.Join)',
      '\ta.fmt.Skip()',
      '\ta.http.Get()',
      '}',
      'func Bar() {}',
    ].join('\n')
    const [foo, bar] = extractGo('a.go', src)
    expect(foo?.uses).toEqual(['fmt:Println', 'github.com/x/y/v2:New', 'net/http:Get'])
    expect(bar && 'uses' in bar).toBe(false)
  })

  it('marks exported names by the first letter of the function or method name', () => {
    const src = 'func Foo() {}\nfunc foo() {}\nfunc (t T) Bar() {}\nfunc (t T) bar() {}\nfunc (t t) Ünï() {}'
    expect(extractGo('a.go', src).map((c) => c.exported)).toEqual([true, false, true, false, true])
  })
})

describe('extractGo declarations and hashing', () => {
  it('gives no chunk for a func literal bound at the top level', () => {
    expect(names('var h = func(a Box) Foo {\n\treturn nil\n}\nfunc Real() {}')).toEqual(['Real'])
  })

  it('skips a declaration without a body and keeps the next one', () => {
    expect(names('func D()\nfunc E() {}')).toEqual(['E'])
  })

  it('ignores inserted semicolons but keeps written ones in the hash', () => {
    const a = extractGo('a.go', 'func F() {\n\treturn\n}')[0]
    const b = extractGo('a.go', 'func F() { return }')[0]
    const c = extractGo('a.go', 'func F() { return; }')[0]
    expect(a?.astHash).toBe(b?.astHash)
    expect(a?.astHash).not.toBe(c?.astHash)
  })
})

describe('Go fixtures', () => {
  const read = (f: string): string => readFileSync(new URL(`./fixtures/go/${f}`, import.meta.url), 'utf8')

  it('extracts the function, the pointer-receiver method and the renamed copy', () => {
    const chunks = extractGo('sum.go', read('sum.go'))
    expect(chunks.map((c) => [c.name, c.line, c.endLine, c.exported])).toEqual([
      ['Total', 6, 12, true],
      ['Sum.Add', 15, 18, true],
      ['sumCopy', 20, 26, false],
    ])
    const [total, add, copy] = chunks
    expect(total?.calls).toEqual(['ToUpper'])
    expect(total?.uses).toEqual(['strings:ToUpper'])
    expect(add?.calls).toEqual(['log'])
    expect(add?.uses).toBeUndefined()
    expect(copy?.uses).toEqual(['strings:ToUpper'])
    expect(copy?.astHash).toBe(total?.astHash)
    expect(copy?.astHash).not.toBe(add?.astHash)
  })
})

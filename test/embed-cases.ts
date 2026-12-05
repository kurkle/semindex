import { MAX_TOKENS } from '../src/constants.js'

const lines = (n: number): string => Array.from({ length: n }, (_, i) => `const value${i} = compute(${i})`).join('\n')

/** Fixed inputs for the TextSplitter and embedder tests; test/fixtures/embed-golden.json holds the output recorded for them. */
export const CASES: { name: string; text: string; opts: { query?: boolean; firstPart?: boolean } }[] = [
  { name: 'short', text: 'function sumPlaces(classes) { return classes.length }', opts: {} },
  { name: 'empty', text: '', opts: {} },
  { name: 'multi-line long', text: lines(400), opts: {} },
  { name: 'overlong single line', text: Array.from({ length: 900 }, (_, i) => `item${i}`).join(' + '), opts: {} },
  { name: 'query', text: 'where are the places summed up', opts: { query: true } },
  { name: 'query overlong', text: lines(400), opts: { query: true } },
  { name: 'firstPart short', text: 'function sumPlaces(classes) { return classes.length }', opts: { firstPart: true } },
  { name: 'firstPart over 16x', text: `${lines(400)}\n${'x'.repeat(MAX_TOKENS * 16)}`, opts: { firstPart: true } },
]

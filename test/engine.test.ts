import { appendFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Engine } from '../src/engine.js'
import { Store } from '../src/store.js'
import { FakeEmbedder, git, makeRepo, tempDir, writeFiles } from './helpers.js'

const PLACES = `export function distributePlacesAmongClasses(total: number, classes: { name: string; places: number }[]) {
  const share = Math.floor(total / classes.length)
  let left = total - share * classes.length
  return classes.map((c) => {
    const extra = left > 0 ? 1 : 0
    left -= extra
    return { name: c.name, places: share + extra }
  })
}
`

const EMAIL = `export function registrationEmails(registration: { owner: { email: string }; handler: { email: string } }) {
  const emails = new Set([registration.owner.email, registration.handler.email])
  return [...emails].filter((email) => email.includes('@')).map((email) => email.toLowerCase())
}
`

const MINUTES = `export const minutes = (ms: number) => Math.max(0, Math.round(ms / 60000))
`

/** Not an exact copy of MINUTES: one more `+ 1`. */
const NEAR_MINUTES = MINUTES.replace('export const minutes', 'const roundedMinutes').replace('60000))', '60000) + 1)')

/** The same AST hash as MINUTES with another literal: at this length that is a different job, not a copy. */
const SECONDS = MINUTES.replace('export const minutes', 'const seconds').replace('60000', '1000')

function setup() {
  const repo = makeRepo({
    'src/lib/places.ts': PLACES,
    'src/lib/time.ts': MINUTES,
    'src/lambda/email.ts': EMAIL,
    'src/lib/places.test.ts': `export function testHelper() { return 1 }\n`,
    'docs/guide.md': '# Places\n\nHow places are split among classes.\n',
  })
  const embedder = new FakeEmbedder()
  const engine = new Engine(new Store(tempDir('semindex-cache-'), 'fake'), async () => embedder)
  return { repo: realpathSync(repo), embedder, engine }
}

describe('Engine.index', () => {
  it('parses and embeds each blob once, and nothing on a second run', async () => {
    const { repo, embedder, engine } = setup()
    const first = await engine.index(repo)
    expect(first.files).toBe(5)
    expect(first.parsed).toBe(5)
    expect(first.embedded).toBe(5)
    const second = await engine.index(repo)
    expect(second.parsed).toBe(0)
    expect(second.embedded).toBe(0)
    expect(embedder.texts).toBe(5)
  })

  it('re-parses only the touched file and re-embeds only its changed function', async () => {
    const { repo, embedder, engine } = setup()
    await engine.index(repo)
    appendFileSync(join(repo, 'src/lib/places.ts'), '\nexport function extra(n: number) { return n * 2 }\n')
    const stats = await engine.index(repo)
    expect(stats.parsed).toBe(1)
    expect(stats.embedded).toBe(1)
    expect(stats.reusedVectors).toBe(1)
    expect(embedder.texts).toBe(6)
  })

  it('reuses the cache from a second worktree of the same repository', async () => {
    const { repo, embedder, engine } = setup()
    await engine.index(repo)
    const wt = join(tempDir('semindex-wt-'), 'second')
    git(repo, 'worktree', 'add', '-q', '-b', 'task', wt)
    // a fresh engine over the same cache dir: only the store is shared, as with a restarted server
    const fresh = new Engine(engine.store, async () => embedder)
    const stats = await fresh.index(wt)
    expect(stats.root).toBe(realpathSync(wt))
    expect(stats.files).toBe(5)
    expect(stats.parsed).toBe(0)
    expect(stats.embedded).toBe(0)
    expect(embedder.texts).toBe(5)
  })

  it('never writes into the indexed working tree', async () => {
    const { repo, engine } = setup()
    await engine.index(repo)
    expect(git(repo, 'status', '--porcelain', '--ignored')).toBe('')
  })
})

describe('Engine.diffCheck', () => {
  it('checks the functions a branch adds and lists the existing one a copy resembles', async () => {
    const { repo, engine } = setup()
    git(repo, 'checkout', '-q', '-b', 'task')
    writeFiles(repo, { 'src/pages/day.ts': PLACES.replace('distributePlacesAmongClasses', 'splitPlacesPerDay') })
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'copy')
    await engine.index(repo)
    const r = engine.diffCheck(repo, 'main')
    expect(r.checked).toBe(1)
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]).toMatchObject({ path: 'src/pages/day.ts', name: 'splitPlacesPerDay' })
    expect(r.findings[0]?.matches[0]).toMatchObject({ name: 'distributePlacesAmongClasses', exact: true })
  })

  it('skips functions the base already had, also in a changed file, and counts dirty files', async () => {
    const { repo, engine } = setup()
    appendFileSync(join(repo, 'src/lib/places.ts'), '\nexport const unrelated = 1\n')
    writeFiles(repo, { 'src/pages/day.ts': PLACES.replace('distributePlacesAmongClasses', 'splitPlacesPerDay') })
    await engine.index(repo)
    const r = engine.diffCheck(repo, 'HEAD')
    expect(r.checked).toBe(1)
    expect(r.findings.map((f) => f.name)).toEqual(['splitPlacesPerDay'])
  })
})

describe('Engine.diffCheck on short functions', () => {
  it('lists a short exact copy, and not a short near-copy or one with another literal', async () => {
    const { repo, engine } = setup()
    git(repo, 'checkout', '-q', '-b', 'task')
    writeFiles(repo, {
      'src/pages/live.ts': MINUTES.replace('export const minutes', 'const toMinutes'),
      'src/pages/near.ts': NEAR_MINUTES,
      'src/pages/seconds.ts': SECONDS,
    })
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'copies')
    await engine.index(repo)
    const r = engine.diffCheck(repo, 'main')
    expect(r.checked).toBe(3)
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]).toMatchObject({ path: 'src/pages/live.ts', name: 'toMinutes' })
    expect(r.findings[0]?.matches).toMatchObject([{ path: 'src/lib/time.ts', name: 'minutes', exact: true }])
  })
})

describe('Engine.hookCheck', () => {
  it('takes out only the declared name of a short function, not the same word in its body', async () => {
    const { repo, engine } = setup()
    const route = (name: string) => `export const paths = { ${name}: (id: string) => \`/admin/${name}/\${id}\` }\n`
    writeFiles(repo, { 'src/lib/routes.ts': route('results') })
    await engine.index(repo)
    writeFiles(repo, { 'src/pages/routes.ts': route('stations') })
    expect(await engine.hookCheck(repo, 'src/pages/routes.ts')).toEqual([])
  })

  it('lists a short exact copy and stays silent for a short near-copy', async () => {
    const { repo, engine } = setup()
    await engine.index(repo)
    writeFiles(repo, { 'src/pages/live.ts': MINUTES.replace('export const minutes', 'const toMinutes') })
    const findings = await engine.hookCheck(repo, 'src/pages/live.ts')
    expect(findings.map((f) => f.name)).toEqual(['toMinutes'])
    expect(findings[0]?.matches).toMatchObject([{ path: 'src/lib/time.ts', name: 'minutes', exact: true }])

    writeFiles(repo, {
      'src/pages/near.ts': NEAR_MINUTES,
    })
    expect(await engine.hookCheck(repo, 'src/pages/near.ts')).toEqual([])
  })

  it('still lists a longer near-copy by its score', async () => {
    const { repo, engine } = setup()
    await engine.index(repo)
    const near = PLACES.replace('distributePlacesAmongClasses', 'splitPlacesPerDay').replace(
      '  return classes.map',
      '  const count = classes.length\n  return classes.map'
    )
    writeFiles(repo, { 'src/pages/day.ts': near })
    const findings = await engine.hookCheck(repo, 'src/pages/day.ts')
    expect(findings.map((f) => f.name)).toEqual(['splitPlacesPerDay'])
    expect(findings[0]?.matches[0]).toMatchObject({ name: 'distributePlacesAmongClasses', exact: false })
    expect(findings[0]?.matches[0]?.score).toBeGreaterThanOrEqual(0.75)
  })

  it('lists the existing function a new copy resembles, and stays silent for an unrelated one', async () => {
    const { repo, engine } = setup()
    await engine.index(repo)
    const copy = PLACES.replace('distributePlacesAmongClasses', 'splitPlacesPerDay')
    writeFiles(repo, { 'src/pages/day.ts': copy })
    const findings = await engine.hookCheck(repo, 'src/pages/day.ts')
    expect(findings).toHaveLength(1)
    expect(findings[0]?.name).toBe('splitPlacesPerDay')
    expect(findings[0]?.matches[0]).toMatchObject({
      path: 'src/lib/places.ts',
      name: 'distributePlacesAmongClasses',
      sameFolder: false,
      exact: true,
    })

    writeFiles(repo, {
      'src/pages/other.ts': `export function weatherForecast(city: string, days: number) {
  const url = 'https://weather.example/' + encodeURIComponent(city) + '?days=' + days
  return fetch(url).then((response) => response.json()).then((json) => json.forecast)
}
`,
    })
    expect(await engine.hookCheck(repo, 'src/pages/other.ts')).toEqual([])
  })

  it('reports only functions that are new or changed since the last look at the file', async () => {
    const { repo, engine } = setup()
    await engine.index(repo)
    const copy = PLACES.replace('distributePlacesAmongClasses', 'splitPlacesPerDay')
    writeFiles(repo, { 'src/pages/day.ts': copy })
    expect(await engine.hookCheck(repo, 'src/pages/day.ts')).toHaveLength(1)
    appendFileSync(join(repo, 'src/pages/day.ts'), '\nexport const unrelated = 1\n')
    expect(await engine.hookCheck(repo, 'src/pages/day.ts')).toEqual([])
  })

  it('does not match a function with the function that calls it', async () => {
    const { repo, engine } = setup()
    await engine.index(repo)
    const wrapper = PLACES.replace('distributePlacesAmongClasses', 'placesWrapper').replace(
      'const share',
      'distributePlacesAmongClasses(total, classes)\n  const share'
    )
    writeFiles(repo, { 'src/pages/wrap.ts': wrapper })
    expect(await engine.hookCheck(repo, 'src/pages/wrap.ts')).toEqual([])
  })

  it('skips test files', async () => {
    const { repo, engine } = setup()
    await engine.index(repo)
    writeFileSync(join(repo, 'src/lib/copy.test.ts'), PLACES.replace('distributePlacesAmongClasses', 'copy'))
    expect(await engine.hookCheck(repo, 'src/lib/copy.test.ts')).toEqual([])
  })
})

describe('Engine with Go files', () => {
  it('indexes the functions of a Go repo and finds them with a query', async () => {
    const repo = realpathSync(
      makeRepo({
        'go/sum.go':
          'package sum\n\nfunc SumValues(xs []int) int {\n\tn := 0\n\tfor _, x := range xs {\n\t\tn += x\n\t}\n\treturn n\n}\n',
        'go/sum_test.go': 'package sum\n\nfunc TestSumValues() {}\n',
        'go/gen.go': '// Code generated by x; DO NOT EDIT.\n\npackage sum\n\nfunc Generated() {}\n',
      })
    )
    const engine = new Engine(new Store(tempDir('semindex-cache-'), 'fake'), async () => new FakeEmbedder())
    await engine.index(repo)
    const hits = await engine.search(repo, 'SumValues', { tests: true })
    expect(hits.map((h) => h.entry.chunk.name)).toContain('SumValues')
    expect(hits.map((h) => h.entry.chunk.name)).toContain('TestSumValues')
    expect(hits.map((h) => h.entry.chunk.name)).not.toContain('Generated')
    const prod = await engine.search(repo, 'SumValues')
    expect(prod.map((h) => h.entry.chunk.name)).toEqual(['SumValues'])
  })
})

describe('Engine.index in a new process', () => {
  const fn = (file: number, n: number, body = 'a') =>
    `export function fn${file}x${n}(value: number) {\n  const ${body} = value * ${file + n}\n  return ${body} + ${n}\n}\n`
  const source = (file: number, edited: boolean) =>
    [0, 1, 2, 3].map((n) => fn(file, n, edited && n === 1 ? 'changed' : 'a')).join('\n')

  function twentyFiles() {
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++) files[`src/f${i}.ts`] = source(i, false)
    const repo = realpathSync(makeRepo(files))
    const store = new Store(tempDir('semindex-cache-'), 'fake')
    return { repo, store }
  }

  function editEveryFile(repo: string) {
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++) files[`src/f${i}.ts`] = source(i, true)
    writeFiles(repo, files)
    git(repo, 'commit', '-qam', 'edit one function per file')
  }

  it('embeds only the chunks whose text has no vector in the cache', async () => {
    const { repo, store } = twentyFiles()
    await new Engine(store, async () => new FakeEmbedder()).index(repo)
    editEveryFile(repo)
    const embedder = new FakeEmbedder()
    const stats = await new Engine(store, async () => embedder).index(repo)
    expect(stats.parsed).toBe(20)
    expect(stats.embedded).toBe(20)
    expect(embedder.texts).toBe(20)
    expect(stats.reusedVectors).toBe(60)
    expect(stats.missingVectors).toBe(0)
  })

  it('does not scan the cache without embedding, with nothing to embed, or in reindexFile', async () => {
    const { repo, store } = twentyFiles()
    const first = new Engine(store, async () => new FakeEmbedder())
    await first.index(repo)
    editEveryFile(repo)
    let scans = 0
    const real = store.vectorsByHash.bind(store)
    store.vectorsByHash = (h, d) => {
      scans++
      return real(h, d)
    }
    await new Engine(store, async () => new FakeEmbedder()).index(repo, { embed: false })
    expect(scans).toBe(0)
    const engine = new Engine(store, async () => new FakeEmbedder())
    await engine.index(repo)
    expect(scans).toBe(1)
    await new Engine(store, async () => new FakeEmbedder()).index(repo)
    expect(scans).toBe(1)
    writeFileSync(join(repo, 'src/f0.ts'), `${source(0, true)}\nexport const extra = 1\n`)
    await engine.reindexFile(repo, 'src/f0.ts')
    expect(scans).toBe(1)
  })

  it('reuses nothing from the vectors of another model', async () => {
    const { repo, store } = twentyFiles()
    await new Engine(store, async () => new FakeEmbedder()).index(repo)
    const embedder = new FakeEmbedder()
    const stats = await new Engine(new Store(store.cacheDir, 'other'), async () => embedder).index(repo)
    expect(stats.embedded).toBe(80)
    expect(stats.reusedVectors).toBe(0)
  })
})

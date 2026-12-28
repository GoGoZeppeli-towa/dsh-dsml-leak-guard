import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Parse major.minor.patch[-prerelease] for prerelease-aware comparisons (semver §11 ordering). */
function parse(version) {
  const [core, pre = ''] = version.split('-')
  const nums = core.split('.').map(Number)
  const parts = pre === '' ? [] : pre.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p))
  return { nums, parts }
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] - b.nums[i]
  if (a.parts.length === 0 && b.parts.length === 0) return 0
  if (a.parts.length === 0) return 1
  if (b.parts.length === 0) return -1
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    if (i >= a.parts.length) return -1
    if (i >= b.parts.length) return 1
    const x = a.parts[i]
    const y = b.parts[i]
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Satisfy whitespace-joined >=, >, <=, <, = comparators with prereleases included. */
function satisfies(version, range) {
  const v = parse(version)
  return range.trim().split(/\s+/).every((token) => {
    const m = /^(>=|<=|>|<|=)(.+)$/.exec(token)
    assert.ok(m, `unexpected comparator in engines.dsh: ${token}`)
    const c = compare(v, parse(m[2]))
    switch (m[1]) {
      case '>=': return c >= 0
      case '>': return c > 0
      case '<=': return c <= 0
      case '<': return c < 0
      default: return c === 0
    }
  })
}

test('engines.dsh covers DSH 0.2.1-rc.2 through 0.4.x, prereleases included', () => {
  const range = pkg.engines.dsh
  assert.equal(satisfies('0.2.1-rc.2', range), true)
  assert.equal(satisfies('0.2.1-rc.1', range), false)
  assert.equal(satisfies('0.3.0-rc.5', range), true)
  assert.equal(satisfies('0.4.0-rc.1', range), true)
  assert.equal(satisfies('0.4.0', range), true)
})

test('engines.dsh does not claim DSH 0.5 prereleases', () => {
  const range = pkg.engines.dsh
  assert.equal(satisfies('0.5.0-rc.1', range), false)
  assert.equal(satisfies('0.5.0', range), false)
})

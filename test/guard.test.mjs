import test from 'node:test'
import assert from 'node:assert/strict'
import { classify, containsDsml, guardStream } from '../lib/index.js'

// U+FF5C FULLWIDTH VERTICAL LINE, the separator DeepSeek emits in DSML tags.
const BAR = '\u{FF5C}'
const D2 = BAR + BAR

/** </｜｜DSML｜｜ invoke> */
const CLOSE_INVOKE = `</${D2}DSML${D2} invoke>`
/** </｜｜DSML｜｜ calls> */
const CLOSE_CALLS = `</${D2}DSML${D2} calls>`

/** The exact block seen in the 2026-12-11 leak: prose, then bare closing tags. */
const LEAKED_BLOCK = `Let me check Chrome availability for a fast 30-second test with \`screencapture -l\`.\n${CLOSE_INVOKE}\n${CLOSE_CALLS}`

const blockStart = (index, blockType) => ({ type: 'block-start', index, blockType })
const textDelta = (index, text) => ({ type: 'text-delta', index, text })
const blockEnd = (index, block) => ({ type: 'block-end', index, block })
const finish = (kind) => ({ type: 'finish', reason: { kind } })

function textStream(text, { kind = 'stop' } = {}) {
  return [blockStart(0, 'text'), textDelta(0, text), blockEnd(0, { type: 'text', text }), finish(kind)]
}

function textStreamOfSlices(slices, { kind = 'stop' } = {}) {
  return [
    blockStart(0, 'text'),
    ...slices.map((text) => textDelta(0, text)),
    blockEnd(0, { type: 'text', text: slices.join('') }),
    finish(kind),
  ]
}

async function collect(chunks) {
  const out = []
  async function* source() {
    for (const chunk of chunks) yield chunk
  }
  for await (const chunk of guardStream(source(), () => {})) out.push(chunk)
  return out
}

const textOf = (chunks) =>
  chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.text)
    .join('')

const blockTextOf = (chunks) => {
  const end = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'text')
  return end?.block.text
}

const leaked = (chunks) =>
  chunks.some((c) => (c.type === 'text-delta' && containsDsml(c.text)) || (c.type === 'block-end' && containsDsml(c.block?.text ?? '')))

test('classify: real prose passes immediately', () => {
  assert.equal(classify('Hello'), 1)
  assert.equal(classify(`  ${BAR}`), 1)
})

test('classify: undecided while the marker is still ambiguous', () => {
  assert.equal(classify(''), 0)
  assert.equal(classify('  '), 0)
  assert.equal(classify('<'), 0)
  assert.equal(classify(`</${BAR}`), 0)
  assert.equal(classify(`</${D2}DSML`), 0)
  assert.equal(classify(`</${D2}DSML${D2}`), 2)
})

test('classify: single-bar and ASCII separators are recognised', () => {
  assert.equal(classify(`</${BAR}DSML${BAR} invoke>`), 2)
  assert.equal(classify('</||DSML|| invoke>'), 2)
})

test('containsDsml: markers anywhere in the text', () => {
  assert.equal(containsDsml(`done. ${CLOSE_INVOKE}`), true)
  assert.equal(containsDsml(`a\n${CLOSE_CALLS}\nb`), true)
  assert.equal(containsDsml('a < b, if x | y || z'), false)
})

test('clean prose is passed through and the stream stays usable', async () => {
  const text = 'The answer is 42, and a < b is true.'
  const chunks = await collect(textStream(text))
  assert.equal(textOf(chunks), text)
  assert.equal(blockTextOf(chunks), text)
  assert.deepEqual(chunks.at(-1), finish('stop'))
  assert.equal(leaked(chunks), false)
})

test('prose keeps streaming instead of waiting for the whole block', async () => {
  const text = 'x'.repeat(200)
  const chunks = await collect(textStreamOfSlices([text.slice(0, 100), text.slice(100)]))
  const deltas = chunks.filter((c) => c.type === 'text-delta')
  assert.ok(deltas.length >= 2, 'the tail window must not hold the whole block')
  assert.equal(textOf(chunks), text)
  assert.ok(deltas[0].text.length > 16, 'the first delta streams most of the block')
  assert.ok(deltas.at(-1).text.length <= 16, 'nothing longer than the window is held back')
})

test('a block made only of DSML tags is dropped and the turn becomes retryable', async () => {
  const chunks = await collect(textStream(`${CLOSE_INVOKE}\n${CLOSE_CALLS}`))
  assert.equal(textOf(chunks), '')
  assert.equal(chunks.some((c) => c.type === 'block-start'), false)
  assert.equal(chunks.some((c) => c.type === 'block-end'), false)
  assert.deepEqual(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('DSML detection works when the marker is split across deltas', async () => {
  const pieces = ['<', `/${BAR}`, `${BAR}DSML`, `${D2} invoke>`, '\n', CLOSE_CALLS]
  const chunks = await collect(textStreamOfSlices(pieces))
  assert.equal(textOf(chunks), '')
  assert.deepEqual(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

// The 2026-12-11 regression: prose first, tags in the same block.
test('prose followed by leaked tags is stripped and the turn becomes retryable', async () => {
  const chunks = await collect(textStream(LEAKED_BLOCK))
  assert.equal(leaked(chunks), false, 'no tag text may reach the session')
  assert.equal(textOf(chunks), 'Let me check Chrome availability for a fast 30-second test with `screencapture -l`.\n')
  assert.equal(blockTextOf(chunks), undefined, 'the tagged block-end is dropped')
  assert.deepEqual(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('prose followed by tags split across deltas is still stripped', async () => {
  const slices = ['Let me check ', 'Chrome. ', '<', `/${D2}`, 'DSML', `${D2} invoke>`, '\n', CLOSE_CALLS]
  const chunks = await collect(textStreamOfSlices(slices))
  assert.equal(leaked(chunks), false)
  assert.equal(textOf(chunks), 'Let me check Chrome. ')
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('a tag that lands inside the tail window is still caught', async () => {
  // The marker starts 15 characters before the end of the block, so it is never
  // fully visible outside the withheld tail.
  const text = `prose prose prose${CLOSE_INVOKE}`
  const chunks = await collect(textStream(text))
  assert.equal(leaked(chunks), false)
  assert.equal(textOf(chunks).startsWith('prose prose prose'), true)
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('a tag followed by a real tool call only has the text stripped', async () => {
  const input = [
    blockStart(0, 'text'),
    textDelta(0, 'Let me check.\n'),
    textDelta(0, `${CLOSE_INVOKE}\n${CLOSE_CALLS}`),
    blockEnd(0, { type: 'text', text: `Let me check.\n${CLOSE_INVOKE}\n${CLOSE_CALLS}` }),
    blockStart(1, 'tool-call'),
    { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'bash', argumentsDelta: '{}' },
    blockEnd(1, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' }),
    finish('tool-call'),
  ]
  const chunks = await collect(input)
  assert.equal(leaked(chunks), false)
  assert.equal(textOf(chunks), 'Let me check.\n')
  assert.equal(chunks.some((c) => c.type === 'block-start' && c.blockType === 'tool-call'), true)
  assert.deepEqual(chunks.at(-1), finish('tool-call'))
})

test('a dropped block does not swallow a following tool call', async () => {
  const input = [
    blockStart(0, 'text'),
    textDelta(0, CLOSE_CALLS),
    blockEnd(0, { type: 'text', text: CLOSE_CALLS }),
    blockStart(1, 'tool-call'),
    { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'bash', argumentsDelta: '{}' },
    blockEnd(1, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' }),
    finish('tool-call'),
  ]
  const chunks = await collect(input)
  assert.equal(textOf(chunks), '')
  assert.equal(chunks.some((c) => c.type === 'block-start' && c.blockType === 'tool-call'), true)
  assert.deepEqual(chunks.at(-1), finish('tool-call'))
})

test('a plain tool-call stream is untouched', async () => {
  const input = [
    blockStart(0, 'tool-call'),
    { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'bash', argumentsDelta: '{}' },
    blockEnd(0, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' }),
    finish('tool-call'),
  ]
  assert.deepEqual(await collect(input), input)
})

test('several blocks in one response are each guarded', async () => {
  const input = [
    blockStart(0, 'text'),
    textDelta(0, 'first block is clean'),
    blockEnd(0, { type: 'text', text: 'first block is clean' }),
    blockStart(1, 'text'),
    textDelta(1, 'second block leaks '),
    textDelta(1, CLOSE_CALLS),
    blockEnd(1, { type: 'text', text: `second block leaks ${CLOSE_CALLS}` }),
    finish('stop'),
  ]
  const chunks = await collect(input)
  assert.equal(leaked(chunks), false)
  assert.equal(textOf(chunks), 'first block is cleansecond block leaks ')
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('a stream that ends mid-block never swallows content', async () => {
  const input = [blockStart(0, 'text'), textDelta(0, 'partial answer')]
  const chunks = await collect(input)
  assert.equal(textOf(chunks), 'partial answer')
})

test('a whitespace-only block is passed through untouched', async () => {
  const input = [blockStart(0, 'text'), textDelta(0, '\n'), blockEnd(0, { type: 'text', text: '\n' }), finish('stop')]
  assert.deepEqual(await collect(input), input)
})

test('text delivered only on block-end is still inspected', async () => {
  const input = [blockStart(0, 'text'), blockEnd(0, { type: 'text', text: `done.\n${CLOSE_INVOKE}` }), finish('stop')]
  const chunks = await collect(input)
  assert.equal(leaked(chunks), false)
  assert.equal(chunks.some((c) => c.type === 'block-end'), false)
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('a clean block with no deltas is passed through untouched', async () => {
  const input = [blockStart(0, 'text'), blockEnd(0, { type: 'text', text: 'just the block text' }), finish('stop')]
  assert.deepEqual(await collect(input), input)
})

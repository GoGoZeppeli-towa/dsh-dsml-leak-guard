/**
 * dsh-dsml-leak-guard
 *
 * Some OpenAI-compatible gateways fail to translate a DeepSeek tool call into
 * an Anthropic `tool_use` block and instead leak the raw DSML control syntax
 * as plain text:
 *
 *     </｜｜DSML｜｜ invoke>
 *     </｜｜DSML｜｜ calls>
 *
 * The harness sees a normal `stop`, so the turn ends with a message that ends
 * in garbled control tags. Worse, that message is persisted, fed back on every
 * later request, and teaches the model to repeat it.
 *
 * The leak comes in two shapes, and both have to be handled:
 *
 *   - the whole text block is nothing but tags (the model called a tool
 *     immediately, and no prose preceded it);
 *   - the block is real prose followed by tags (the model wrote a sentence
 *     such as "let me check ..." and then called a tool, and the gateway
 *     failed only on the tool call). This one used to slip through, because a
 *     block that *starts* like prose was passed through wholesale.
 *
 * This plugin wraps the `llm/stream` waterfall:
 *
 *   1. a text block is held back until its opening characters prove it is
 *      either real prose or leaked DSML (so a clean block starts streaming
 *      with no delay at all);
 *   2. once a block is known to be prose, its deltas are passed through with a
 *      small tail window withheld, so a marker split across deltas is never
 *      emitted. Prose keeps streaming; the typewriter effect is intact;
 *   3. a marker found anywhere in the block marks the attempt as a gateway
 *      failure: the rest of the block is suppressed and its `block-end` is
 *      dropped, so the tag text never reaches the session;
 *   4. if the response carried no tool call, the terminal `finish` is
 *      rewritten into an `EMPTY_RESPONSE` failure, which
 *      `@deepseek-ai/dsh-llm-retry` retries by default (5 attempts, 500 ms
 *      initial delay, exponential backoff with jitter). A retried attempt is a
 *      fresh request: the harness records it as an `assistant/attempt`, never
 *      as a committed message, so no dirty prose and no tags enter the history
 *      and no synthetic "continue" message is inserted;
 *   5. if a tool call did follow the tagged text, the call is left alone and
 *      the finish stays `tool-calls` — the tags are stripped, the tool runs.
 *
 * If every attempt hits the same gateway bug the turn ends with a visible
 * error instead of a silent stop.
 *
 * Scope: text blocks. Reasoning blocks are not inspected.
 */

export const name = 'dsh-dsml-leak-guard'

export const inject = []

const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE'

/**
 * Separators observed in the wild. Double-bar is what the reference gateway
 * emits; the single-bar and ASCII forms are the same protocol, serialized
 * differently by other proxies.
 */
const SEPS = ['｜｜', '||', '｜', '|']

/** Opening fragments that can only come from leaked DeepSeek control syntax. */
const MARKER_PREFIXES = SEPS.flatMap((sep) => [`</${sep}DSML${sep}`, `<${sep}DSML${sep}`])

const DSML_SEP = '(?:｜｜|\\|\\||｜|\\|)'

/** A marker anywhere in a text block. Matches the opening of any DSML tag. */
const TAG = new RegExp(`<\\/?${DSML_SEP}DSML${DSML_SEP}`)

/**
 * How many trailing characters to withhold while streaming prose. Longer than
 * the longest marker prefix, so a marker split across deltas is still caught
 * before any of it is emitted.
 */
const TAIL = 16

const DROP_MESSAGE =
  '模型输出了 DSML 工具调用标签，但网关没有把它解析成工具调用（正文后带着裸标签，本轮无效）。'

/**
 * 0 = still undecided, 1 = pass the block through, 2 = buffer for DSML check.
 */
export function classify(text) {
  const trimmed = text.replace(/^\s+/, '')
  if (trimmed === '') return 0
  for (const marker of MARKER_PREFIXES) {
    if (trimmed.startsWith(marker)) return 2
  }
  // The delta may have split inside the marker itself, e.g. "<" then "</｜".
  for (const marker of MARKER_PREFIXES) {
    if (marker.startsWith(trimmed)) return 0
  }
  return 1
}

/** True when the text carries leaked DSML control syntax. */
export function containsDsml(text) {
  return TAG.test(text)
}

/** A block-end whose own text carries a marker. */
function carriesTag(chunk) {
  const block = chunk.block
  return block !== null && typeof block === 'object' && block.type === 'text' && containsDsml(block.text ?? '')
}

function textOf(chunks) {
  let text = ''
  for (const chunk of chunks) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text
}

/**
 * Wrap one raw harness LLM chunk stream.
 *
 * @param {AsyncIterable<any>} source
 * @param {(message: string) => void} [warn]
 */
export async function* guardStream(source, warn) {
  /** 'idle' | 'holding' (deciding) | 'streaming' (prose) | 'dropping' (tagged) */
  let phase = 'idle'
  /** Chunks of the text block still being decided. */
  let held = null
  /** Text withheld from the client, waiting to see whether a marker follows. */
  let pending = ''
  /** Text already emitted for the current block, so its block-end stays truthful. */
  let emitted = ''
  /** Index of the text block currently open. */
  let blockIndex = undefined
  /** Blocks dropped because they carried tags. */
  let tagged = 0
  /** A tool call reached the client, so the attempt is usable. */
  let toolCall = false

  const emit = function* (chunk) {
    emitted += chunk.text
    yield chunk
  }

  const flushPending = function* (template) {
    if (pending === '') return
    const text = pending
    pending = ''
    yield* emit({ ...template, text })
  }

  const closeBlock = function* () {
    phase = 'idle'
    held = null
    pending = ''
    emitted = ''
    blockIndex = undefined
  }

  /**
   * Feed text through the tail window: emit everything except the last TAIL
   * characters, and stop the block as soon as a marker shows up.
   */
  const takeText = function* (template, text) {
    pending += text
    const match = TAG.exec(pending)
    if (match !== null) {
      const head = pending.slice(0, match.index)
      pending = ''
      tagged += 1
      phase = 'dropping'
      if (head !== '') yield* emit({ ...template, text: head })
      if (typeof warn === 'function') warn('dropped a text block that leaked DSML tags')
      return
    }
    const cut = Math.max(0, pending.length - TAIL)
    if (cut === 0) return
    const head = pending.slice(0, cut)
    pending = pending.slice(cut)
    yield* emit({ ...template, text: head })
  }

  for await (const chunk of source) {
    if (chunk === null || typeof chunk !== 'object') {
      yield chunk
      continue
    }

    if (chunk.type === 'block-start' && chunk.blockType === 'text') {
      phase = 'holding'
      held = [chunk]
      pending = ''
      emitted = ''
      blockIndex = chunk.index
      continue
    }

    if (phase === 'holding') {
      if (chunk.type === 'text-delta') {
        held.push(chunk)
        const decision = classify(textOf(held))
        if (decision === 0) continue
        const buffered = held
        held = null
        if (decision === 2) {
          phase = 'dropping'
          tagged += 1
          if (typeof warn === 'function') warn('dropped a text block made only of DSML tags')
          continue
        }
        phase = 'streaming'
        yield buffered[0]
        yield* takeText(chunk, textOf(buffered))
        continue
      }

      if (chunk.type === 'block-end') {
        // Some adapters send no deltas and put the whole text on block-end, so
        // the block still has to be checked here.
        if (carriesTag(chunk)) {
          tagged += 1
          if (typeof warn === 'function') warn('dropped a text block that leaked DSML tags')
          yield* closeBlock()
          continue
        }
        // Whitespace-only block: nothing to decide, pass it through untouched.
        for (const buffered of held) yield buffered
        yield chunk
        yield* closeBlock()
        continue
      }

      // Any other chunk cannot belong to a text block; let the block through.
      for (const buffered of held) yield buffered
      yield* closeBlock()
      // fall through to the normal handling of this chunk
    }

    if (phase === 'streaming') {
      if (chunk.type === 'text-delta') {
        yield* takeText(chunk, chunk.text)
        continue
      }
      if (chunk.type === 'block-end') {
        if (carriesTag(chunk)) {
          // The final text carries a marker the deltas did not show.
          pending = ''
          tagged += 1
          if (typeof warn === 'function') warn('dropped a text block that leaked DSML tags')
          yield* closeBlock()
          continue
        }
        yield* flushPending({ type: 'text-delta', index: blockIndex })
        yield { ...chunk, block: { type: 'text', text: emitted } }
        yield* closeBlock()
        continue
      }
      yield* flushPending({ type: 'text-delta', index: blockIndex })
      yield* closeBlock()
      // fall through to the normal handling of this chunk
    }

    if (phase === 'dropping') {
      if (chunk.type === 'text-delta') continue
      if (chunk.type === 'block-end') {
        yield* closeBlock()
        continue
      }
      yield* closeBlock()
      // fall through to the normal handling of this chunk
    }

    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') toolCall = true

    if (chunk.type === 'finish' && tagged > 0 && !toolCall && chunk.reason?.kind === 'stop') {
      if (typeof warn === 'function') warn('the response carried DSML tags and no tool call; asking llm-retry to repeat it')
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: DROP_MESSAGE, code: EMPTY_RESPONSE_CODE },
        },
      }
      continue
    }

    yield chunk
  }

  // The stream ended mid-block: never swallow content silently.
  if (phase === 'holding' && held !== null) {
    for (const buffered of held) yield buffered
  } else if (phase === 'streaming') {
    yield* flushPending({ type: 'text-delta', index: blockIndex })
  }
}

/**
 * Register the guard. Cordis calls this once the bundle patch inserts the
 * plugin; every LLM request stream produced below it passes through
 * {@link guardStream}.
 */
export function apply(ctx) {
  let logger
  try {
    logger = ctx.logger ? ctx.logger('dsh-dsml-leak-guard') : undefined
  } catch {
    logger = undefined
  }
  const warn = (message) => {
    try {
      logger?.warn?.(message)
    } catch {
      /* logging must never break a request */
    }
  }

  try {
    ctx.on('llm/stream', (options, next) => {
      const stream = next()
      if (stream === null || typeof stream !== 'object' || typeof stream[Symbol.asyncIterator] !== 'function') {
        return stream
      }
      return guardStream(stream, warn)
    })
  } catch (error) {
    warn(`could not register llm/stream guard: ${error instanceof Error ? error.message : String(error)}`)
  }
}

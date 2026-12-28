# dsh-dsml-leak-guard

[中文](README.md) | English

A DSH plugin. Some gateways fail to parse DeepSeek tool calls and send the raw DSML control tags out as plain text. To the harness it looks like a normal stop: the turn ends silently, and the tagged message gets saved into the session history. The plugin removes the tags — dropping a block that is nothing but tags, stripping them off a block that starts with prose — and makes that turn retry (a tool call that really did follow still runs).

## What it looks like

Some OpenAI-compatible gateways (third-party relays, corporate proxies) fail to translate a DeepSeek tool call and leak the raw control syntax as message text:

```text
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

DSH reads that as an ordinary `stop`: the turn counts as completed, and the assistant message holds nothing but tags. Once that message is in the history, every later request carries it, the model picks up the pattern, and the leak keeps going.

The more common shape is the second one: a normal sentence, then a tool call, and the gateway fails to translate only the tool call:

```text
Let me check the log first.
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

The first half of that block is prose and the second half is tags, so a guard that only recognises tag-only blocks waves it through — the block starts like a perfectly ordinary answer.

## What it does

The plugin wraps `llm/stream` and works like this:

1. hold a text block back until its first few characters show whether it is prose or leaked DSML — a tag-only block goes to the drop path, a prose block starts streaming right away;
2. while prose streams, only the last 16 characters are withheld (longer than the longest tag prefix), so the text still arrives character by character and a marker split across deltas never escapes;
3. a marker anywhere in the block marks the attempt as a gateway failure: the rest of that block is not emitted and its `block-end` is dropped, so no tag text reaches the session;
4. if the response carried no tool call, the trailing `finish` is rewritten into `EMPTY_RESPONSE`;
5. `@deepseek-ai/dsh-llm-retry` already treats `EMPTY_RESPONSE` as retryable, so the request is sent again (5 retries by default, starting at 500 ms, exponential backoff);
6. if a tool call did follow the tags, the finish stays as it is and only the tags are stripped — the tool runs.

Each retry is a clean request: no dirty message reaches the history, and nothing like a synthetic "continue" is inserted. If every attempt fails, the turn ends with a visible error instead of stopping silently.

Separator variants seen so far, all supported here: `｜｜DSML｜｜` (full-width double bar, the common one), `｜DSML｜`, `||DSML||`, `|DSML|`.

## Scope

Text blocks only; reasoning blocks are not inspected, tag internals are not parsed, and the meaning of the prose is never rewritten.

Nothing is buffered as a whole message: a prose block starts emitting on its first frame, and the only cost is a 16-character delay at the tail, which is not noticeable.

The trade-off is that when a marker does show up, up to 16 characters of prose right before it are dropped too — that attempt is retried anyway, and the retry produces fresh text, so the final answer is unaffected.

## Install

### From GitHub

```sh
dsh plugin --profile web add github:GoGoZeppeli-towa/dsh-dsml-leak-guard
```

### From npm

```sh
dsh plugin --profile web add dsh-dsml-leak-guard
```

Restart `dsh web` afterwards. In the desktop app, install it under Settings → Plugins and then restart the app.

### Manual mount for local development

Append this to your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-dsml-leak-guard
      name: "file:///absolute/path/to/dsh-dsml-leak-guard/lib/index.js"
```

Spaces in the path must be written as `%20`. Restart the host afterwards.

If a similar guard is already mounted under a different id, remove that line first — otherwise the same stream gets wrapped twice.

## Config

None. The rules live in `SEPS`, `MARKER_PREFIXES`, `TAG` and `TAIL` at the top of `lib/index.js`; run the tests after changing them.

## Development

```sh
npm test        # node --test: classification, tag-only dropping, prose followed by tags, split deltas, a marker inside the tail window, coexisting tool calls, stream ending mid-block
npm run check   # syntax check
```

No dependencies. `lib/index.js` also exports `classify()`, `containsDsml()` and `guardStream()` so tests can drive the stream directly.

## Related projects

- [Jessicaisleep/dsh-dsml-guard](https://github.com/Jessicaisleep/dsh-dsml-guard) — strips markers from prose, appends a "continue" for empty turns, and separates retryable from non-retryable errors.
- [GooDAnDReaDY/dsh-dsml-artifact-guard](https://github.com/GooDAnDReaDY/dsh-dsml-artifact-guard) — streaming cleanup of DSML and reasoning leftovers, broader in scope.
- [liufeicc/dsh-dsml-guard](https://github.com/liufeicc/dsh-dsml-guard) — handles tool calls that leak as text into the reasoning channel.

This one stays narrow on purpose: it does not parse tag internals or rewrite what the prose says, it only removes tags and hands the turn to the retry logic the host already has. Apart from the 16-character tail window, normal output is untouched.

## Changelog

- 0.2.1: widened `engines.dsh` to `>=0.2.1-rc.2 <0.5.0-0` so DSH 0.3 / 0.4 no longer disables the plugin at boot preflight; the stream protocol is unchanged.
- 0.2.0: prose followed by tags is caught too (previously only tag-only blocks were); prose still streams, with a 16-character delay at the tail.
- 0.1.0: tag-only blocks only.

## License

MIT

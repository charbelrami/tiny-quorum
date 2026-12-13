# tiny-quorum

**`Promise.any()` for when one answer isn't enough.**

Run providers in parallel and resolve as soon as enough of them agree.
A strict majority wins by default. ESM, zero dependencies, TypeScript declarations included.

```sh
npm install tiny-quorum
```

```js
import createQuorum from "tiny-quorum";

const getRegion = createQuorum([
  () => "us",
  () => "eu",
  () => "us",
]);

await getRegion(); // "us"
```

With a custom quorum, the first group to reach the threshold wins. For example,
with `quorum: 2` and four providers split evenly between "us" and "eu", whichever
pair finishes first wins. A strict majority prevents two groups from qualifying.

In CommonJS on Node versions that support `require(esm)`, use
`const { default: createQuorum } = require("tiny-quorum")`. On Node 18, use
`const { default: createQuorum } = await import("tiny-quorum")` inside an async
function.

## Comparing results

By default, results match according to `Object.is`. Objects must be the same
reference. Two separate objects with identical fields count as different votes.
`NaN` matches itself, and `0` and `-0` are distinct.

For independent JSON responses, use a synchronous `key` function to choose what
must agree. The same comparison rules apply to keys.

```js
const getRelease = createQuorum(
  [
    () => ({ version: "2.0", source: "A" }),
    () => ({ version: "1.9", source: "B" }),
    () => ({ version: "2.0", source: "C" }),
  ],
  { key: (release) => release.version }
);

await getRelease(); // { version: "2.0", source: "A" }
```

You get the **first full result** in the winning group. Only the version was
verified here. If a result is invalid, throw in the provider or `key` to discard
its vote. Returning `undefined` counts as a vote for `undefined`.

Returning a promise or thenable from `key` rejects the entire run with a
`TypeError`. Do asynchronous work in the provider before returning its result.

## Calling providers

`createQuorum(providers, options?)` accepts a provider function or a nonempty
array of them. Each call starts a fresh run. Every provider receives its own
`AbortSignal` followed by the arguments you pass to the run. Providers can
return a value or a promise.

```js
function lookup(baseURL) {
  return async (signal, id) => {
    const url = new URL("/users/" + encodeURIComponent(id), baseURL);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const user = await response.json();
    if (typeof user.region !== "string") throw new Error("Missing region");
    return user.region;
  };
}

const findRegion = createQuorum(
  ["https://a.example", "https://b.example", "https://c.example"].map(lookup),
  { overallTimeoutMs: 3_000 }
);

const region = await findRegion("user-123");
```

| Option | Behavior |
| --- | --- |
| `quorum` | Integer from 1 to the provider count. Defaults to `Math.floor(count / 2) + 1`. |
| `key` | Synchronous function to extract a comparison key. Defaults to the result itself. |
| `perAttemptTimeoutMs` | Abort an individual provider and ignore any later result. |
| `overallTimeoutMs` | Reject the whole run if the deadline expires. |
| `parentSignal` | Cancel runs when this signal aborts. An already aborted signal prevents launch. |

Both timeouts are optional and accept numbers from 1 to 3,600,000 milliseconds.
In Node, active deadline timers keep the process alive until the run settles.
Without a deadline, a stalled provider can keep a run pending while quorum is
still possible.

## Cancellation

```js
const controller = new AbortController();
const lookupRegion = findRegion.withSignal(controller.signal);
const { promise, cancel } = lookupRegion.start("user-123");
const reason = new Error("User signed out");
cancel(reason); // true
cancel(); // false, already settled
await promise; // rejects with QuorumCancelled, with reason as its cause
```

`withSignal(signal)` returns a new callable with its own `.start()` and
`.withSignal()`. The latest binding overrides the default parent signal.
`cancel(reason?)` affects one run. Aborting a parent cancels all runs bound to it.
Both preserve the supplied reason as `QuorumCancelled.cause`.

When a run settles, tiny-quorum aborts only pending providers. A winning
`Response` body stays readable. Pass the signal to operations such as `fetch`
so they can stop work promptly. Results from providers that ignore cancellation
are discarded.

Pending providers can inspect `signal.reason` to tell why they stopped.

| Event | Provider's `signal.reason` |
| --- | --- |
| Quorum was reached | `DOMException` named `QuorumReached` |
| Individual deadline | `DOMException` named `TimeoutError` |
| Parent aborted | The parent's `signal.reason` |
| Manual cancellation | The supplied reason, or the `QuorumCancelled` error if omitted |
| Run failed or hit its overall deadline | The same error that rejects the run |

## Errors

Provider rejections, synchronous exceptions and individual deadlines each cost
one vote. A run fails as soon as the largest group plus all remaining providers
cannot reach quorum. For example, if two of three providers fail, the run rejects
immediately even if the last provider hangs.

| Error | Code | Predicate |
| --- | --- | --- |
| `QuorumFailed` | `E_QUORUM_FAILED` | `isQuorumFailed(err)` |
| `QuorumCancelled` | `E_QUORUM_CANCELLED` | `isQuorumCancelled(err)` |
| `QuorumTimeout` | `E_QUORUM_TIMEOUT` | `isQuorumTimeout(err)` |

All three classes and predicates are named exports. `QuorumTimeout` is reserved
for the overall deadline.

### Diagnosing a failed run

`QuorumFailed` records the state at the moment quorum became impossible.

```js
import { isQuorumFailed } from "tiny-quorum";

try {
  await findRegion("user-123");
} catch (error) {
  if (!isQuorumFailed(error)) throw error;
  console.log(error.quorum, error.counts);
  for (const { index, stage, cause } of error.errors) {
    console.log(index, stage, cause);
  }
}
```

- `quorum` is the required number of matching votes.
- `counts` lists group sizes, largest first. For example, `[2, 1]` means two
  providers agreed and one returned a different result. Keys and values are omitted.
- `errors` lists observed failures in provider order. Each entry has the
  zero-based provider `index`, a `stage` (`"provider"`, `"key"` or `"timeout"`)
  and the original thrown value or timeout exception as `cause`. Disagreement
  alone leaves this array empty. Providers still pending at failure are excluded.

Requires Node.js 18+ or a runtime with ESM, `AbortController` and `DOMException`.
TypeScript projects need `AbortSignal` from the DOM library or Node types.

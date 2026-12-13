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
const { promise, cancel } = findRegion.start("user-123");
cancel(); // true on the first cancellation of a pending run
await promise; // rejects with QuorumCancelled
```

Use `findRegion.withSignal(signal)("user-123")` to override the default parent
signal. Each run has independent votes, timers and cancellation.

When a run settles, tiny-quorum aborts only pending providers. A winning
`Response` body stays readable. Pass the signal to operations such as `fetch`
so they can stop work promptly. Results from providers that ignore cancellation
are discarded.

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

Requires Node.js 18+ or a runtime with ESM and `AbortController`. TypeScript
projects need `AbortSignal` from the DOM library or Node types.

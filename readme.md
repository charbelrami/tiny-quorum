# tiny-quorum

Multi-provider consensus with quorum. Run multiple providers in parallel and resolve once a quorum of matching results is reached. Tiny, ESM-only, zero dependencies.

> Note: This package is ESM-only. For CommonJS consumers, use dynamic `import()` or create a small bridge module.

## Install

```sh
npm i tiny-quorum
# or
pnpm add tiny-quorum
# or
yarn add tiny-quorum
```

## Usage

```js
import createQuorum from "tiny-quorum";

// Three providers: majority must agree on the same value
const getRegion = createQuorum(
  [
    async (signal, userId) => fetchJSON(`/providerA/region?u=${userId}`, { signal }),
    async (signal, userId) => fetchJSON(`/providerB/region?u=${userId}`, { signal }),
    async (signal, userId) => fetchJSON(`/providerC/region?u=${userId}`, { signal }),
  ],
  {
    // default quorum is majority: floor(N/2) + 1
    // provide your own if you want 2-of-3, 3-of-5, etc.
    quorum: 2,
    // group by a stable key (default tries JSON.stringify; override for control)
    key: (v) => v.region,
    // Optional timeouts
    perAttemptTimeoutMs: 3_000,
    overallTimeoutMs: 5_000,
  }
);

const region = await getRegion("user-123");

// Per-call control
const { promise, cancel } = getRegion.start("user-123");
// cancel();

// Parent AbortSignal
const controller = new AbortController();
const withParent = getRegion.withSignal(controller.signal);
const region2 = await withParent("user-123");

async function fetchJSON(url, { signal }) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
```

## API

### createQuorum(factories, options?)

- **factories**: one or more `(signal, ...args) => Promise<T> | T` providers.
- **options.quorum**: number (default `floor(N/2)+1`) required count of matching results to settle.
- **options.key**: `(value: T) => K` projection used to group equal results (default attempts `JSON.stringify(value)` and falls back to `String(value)`).
- **options.perAttemptTimeoutMs**: number (optional) abort a single attempt after this duration.
- **options.overallTimeoutMs**: number (optional) abort the whole operation after this duration.
- **options.parentSignal**: `AbortSignal` (optional) parent signal that cancels all child attempts.
- **returns**: `(...args) => Promise<T>` with `.start(...)` and `.withSignal(...)`.

### Methods on the returned function

- `start(...args)` → `{ promise, cancel() }` to manage a single run; `cancel()` aborts in-flight attempts and rejects with `QuorumCancelled`.
- `withSignal(parentSignal)` → returns a function bound to the provided parent signal.

### Errors

- **QuorumFailed**: thrown if all attempts settle without reaching the required quorum. Has `code === "E_QUORUM_FAILED"`.
- **QuorumCancelled**: thrown when a run is cancelled (via `cancel()` or parent signal). Has `code === "E_QUORUM_CANCELLED"`.
- **QuorumTimeout**: thrown when `overallTimeoutMs` elapses without reaching quorum. Has `code === "E_QUORUM_TIMEOUT"`.

Helpers:

- `isQuorumFailed(err)` → predicate for `QuorumFailed`.
- `isQuorumCancelled(err)` → predicate for `QuorumCancelled`.
- `isQuorumTimeout(err)` → predicate for `QuorumTimeout`.

### Notes

- All providers launch immediately (no staggering). When quorum is reached, remaining attempts are aborted.
- If every attempt is cancelled (e.g., parent signal), the error will be `QuorumCancelled` rather than `QuorumFailed`.
- Keying and equality: if you don’t supply `key`, non-primitives are grouped by `JSON.stringify(value)`; when serialization fails, a per-object identity is used (no false grouping across distinct objects). For best results, supply `key` that returns a stable primitive (e.g., string or number).

### Quality Rationale

- **Strict validation**: invalid `quorum` and timeout values throw (no silent clamping), catching configuration bugs early.
- **Robust equality**: primitives use precise semantics; objects use `JSON.stringify` with identity fallback to avoid false positives.
- **Abort hygiene**: always removes listeners and clears timers; cancels promptly via parent `AbortSignal` and `cancel()`.
- **Timer unref**: attempts `unref()` on timers in Node so they don’t pin the event loop unnecessarily.
- **Minimal surface**: keeps a tiny API focused on quorum-only semantics; no extra fanout/stagger/stats complexity.

### TypeScript notes

- This library references the standard `AbortSignal` type. In Node 18+ it is available globally. For TypeScript, ensure your `tsconfig.json` includes either `lib: ["dom"]` (for browser/edge runtimes) or the appropriate Node libs (`@types/node` for older setups):

```json
{
  "compilerOptions": {
    "lib": ["es2021", "dom"]
  }
}
```

## Use cases

- Cross-vendor verification (e.g., crypto signatures, feature flags, config fetches).
- Redundant data fetch with agreement (e.g., CDN metadata, geo lookup).
- Result validation across heterogeneous providers.

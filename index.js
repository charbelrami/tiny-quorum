export class QuorumFailed extends Error {
  constructor(message = "quorum not reached") {
    super(message);
    this.name = "QuorumFailed";
    this.code = "E_QUORUM_FAILED";
  }
}

export class QuorumCancelled extends Error {
  constructor(message = "quorum operation cancelled") {
    super(message);
    this.name = "QuorumCancelled";
    this.code = "E_QUORUM_CANCELLED";
  }
}

export class QuorumTimeout extends Error {
  constructor(message = "quorum operation timed out") {
    super(message);
    this.name = "QuorumTimeout";
    this.code = "E_QUORUM_TIMEOUT";
  }
}

export function isQuorumFailed(err) {
  return err?.code === "E_QUORUM_FAILED" && err.name === "QuorumFailed";
}

export function isQuorumCancelled(err) {
  return err?.code === "E_QUORUM_CANCELLED" && err.name === "QuorumCancelled";
}

export function isQuorumTimeout(err) {
  return err?.code === "E_QUORUM_TIMEOUT" && err.name === "QuorumTimeout";
}

// Map uses SameValueZero. Give -0 its own key to match Object.is.
const negativeZero = Symbol("-0");

export default function createQuorum(factories, options = {}) {
  const providers = Array.isArray(factories) ? [...factories] : [factories];
  if (!providers.length || providers.some((p) => typeof p !== "function")) {
    throw new TypeError("createQuorum requires one or more provider functions");
  }

  const {
    quorum = Math.floor(providers.length / 2) + 1,
    key = (value) => value,
    perAttemptTimeoutMs,
    overallTimeoutMs,
    parentSignal,
  } = options;

  if (!Number.isInteger(quorum) || quorum < 1 || quorum > providers.length) {
    throw new RangeError(`quorum must be in [1, ${providers.length}]`);
  }
  if (typeof key !== "function") throw new TypeError("key must be a function");
  validateTimeout(perAttemptTimeoutMs, "perAttemptTimeoutMs");
  validateTimeout(overallTimeoutMs, "overallTimeoutMs");

  function start(parent, args) {
    let cancel;
    const promise = new Promise((resolve, reject) => {
      const pending = new Map(); // controller -> attempt timer
      const groups = new Map(); // key -> first value and vote count
      let largest = 0;
      let settled = false;
      let overallTimer;

      function finish(error, value) {
        if (settled) return false;
        settled = true;
        parent?.removeEventListener("abort", cancel);
        clearTimeout(overallTimer);
        for (const [controller, timer] of pending) {
          clearTimeout(timer);
          controller.abort();
        }
        pending.clear();
        groups.clear();
        if (error) reject(error);
        else resolve(value);
        return true;
      }

      function complete(controller, vote) {
        // A timed-out provider may ignore its signal and finish later.
        if (!pending.has(controller)) return;
        clearTimeout(pending.get(controller));
        pending.delete(controller);

        if (vote) {
          const id = Object.is(vote.key, -0) ? negativeZero : vote.key;
          let group = groups.get(id);
          if (!group) {
            group = { value: vote.value, count: 0 };
            groups.set(id, group);
          }
          group.count++;
          if (group.count === quorum) return finish(null, group.value);
          largest = Math.max(largest, group.count);
        }

        // Even unanimous remaining votes cannot close this gap.
        if (largest + pending.size < quorum) finish(new QuorumFailed());
      }

      async function attempt(provider) {
        const controller = new AbortController();
        let timer;
        if (perAttemptTimeoutMs !== undefined) {
          timer = setTimeout(() => {
            controller.abort();
            complete(controller);
          }, perAttemptTimeoutMs);
        }
        pending.set(controller, timer);

        let vote;
        try {
          const value = await invoke(provider, controller.signal, args);
          if (controller.signal.aborted) return;
          vote = { value, key: key(value) };
        } catch {
          // A provider or key function that throws contributes no vote.
        }
        complete(controller, vote);
      }

      cancel = () => finish(new QuorumCancelled());
      if (parent?.aborted) return cancel();
      parent?.addEventListener("abort", cancel, { once: true });
      if (overallTimeoutMs !== undefined) {
        overallTimer = setTimeout(
          () => finish(new QuorumTimeout()),
          overallTimeoutMs
        );
      }
      for (const provider of providers) {
        if (settled) break;
        attempt(provider);
      }
    });

    return { promise, cancel };
  }

  function withSignal(signal) {
    return (...args) => start(signal, args).promise;
  }

  const run = withSignal(parentSignal);
  run.start = (...args) => start(parentSignal, args);
  run.withSignal = withSignal;
  return run;
}

// Defer synchronous failures until every provider has joined the pending set.
function invoke(provider, signal, args) {
  try {
    return provider(signal, ...args);
  } catch (error) {
    return Promise.reject(error);
  }
}

function validateTimeout(ms, name) {
  if (ms !== undefined && (!Number.isFinite(ms) || ms < 1 || ms > 3_600_000)) {
    throw new RangeError(`${name} must be in [1, 3600000]`);
  }
}

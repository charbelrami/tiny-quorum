export class QuorumFailed extends Error {
  constructor(quorum, counts, errors) {
    super("quorum not reached");
    this.name = "QuorumFailed";
    this.code = "E_QUORUM_FAILED";
    this.quorum = quorum;
    this.counts = counts;
    this.errors = errors;
  }
}

export class QuorumCancelled extends Error {
  constructor(message = "quorum operation cancelled", options) {
    super(message, options);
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
      const errors = [];
      let largest = 0;
      let settled = false;
      let overallTimer;

      function finish(error, value, reason = error) {
        if (settled) return false;
        settled = true;
        parent?.removeEventListener("abort", onParentAbort);
        clearTimeout(overallTimer);
        if (!error && pending.size) {
          reason = new DOMException("quorum reached", "QuorumReached");
        }
        for (const [controller, timer] of pending) {
          clearTimeout(timer);
          controller.abort(reason);
        }
        pending.clear();
        groups.clear();
        if (error) reject(error);
        else resolve(value);
        return true;
      }

      function complete(controller, outcome) {
        // A timed-out provider may ignore its signal and finish later.
        if (!pending.has(controller)) return;
        clearTimeout(pending.get(controller));
        pending.delete(controller);

        if ("stage" in outcome) {
          errors.push(outcome);
        } else {
          const id = Object.is(outcome.key, -0) ? negativeZero : outcome.key;
          let group = groups.get(id);
          if (!group) {
            group = { value: outcome.value, count: 0 };
            groups.set(id, group);
          }
          group.count++;
          if (group.count === quorum) return finish(null, group.value);
          largest = Math.max(largest, group.count);
        }

        // Even unanimous remaining votes cannot close this gap.
        if (largest + pending.size < quorum) {
          const counts = Array.from(groups.values(), (group) => group.count);
          counts.sort((a, b) => b - a);
          errors.sort((a, b) => a.index - b.index);
          finish(new QuorumFailed(quorum, counts, errors));
        }
      }

      async function attempt(provider, index) {
        const controller = new AbortController();
        let timer;
        if (perAttemptTimeoutMs !== undefined) {
          timer = setTimeout(() => {
            const cause = new DOMException(
              "provider timed out",
              "TimeoutError"
            );
            controller.abort(cause);
            complete(controller, { index, stage: "timeout", cause });
          }, perAttemptTimeoutMs);
        }
        pending.set(controller, timer);

        let stage = "provider";
        let outcome;
        try {
          const value = await invoke(provider, controller.signal, args);
          if (controller.signal.aborted) return;
          stage = "key";
          const id = key(value);
          if (typeof id?.then === "function") {
            // Observe rejected keys even though we never await their results.
            Promise.resolve(id).catch(() => {});
            return finish(new TypeError("key must be synchronous"));
          }
          outcome = { value, key: id };
        } catch (cause) {
          outcome = { index, stage, cause };
        }
        complete(controller, outcome);
      }

      cancel = (reason) => {
        const error = new QuorumCancelled(undefined, { cause: reason });
        return finish(error, undefined, reason);
      };
      const onParentAbort = () => cancel(parent.reason);
      if (parent?.aborted) return onParentAbort();
      parent?.addEventListener("abort", onParentAbort, { once: true });
      if (overallTimeoutMs !== undefined) {
        overallTimer = setTimeout(
          () => finish(new QuorumTimeout()),
          overallTimeoutMs
        );
      }
      for (const [index, provider] of providers.entries()) {
        if (settled) break;
        attempt(provider, index);
      }
    });

    return { promise, cancel };
  }

  function withSignal(signal) {
    const run = (...args) => start(signal, args).promise;
    run.start = (...args) => start(signal, args);
    run.withSignal = withSignal;
    return run;
  }

  return withSignal(parentSignal);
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

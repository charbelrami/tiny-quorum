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

export default function createQuorum(factories, options = {}) {
  const factoryList = Array.isArray(factories) ? factories : [factories];
  if (factoryList.length === 0) {
    throw new Error("createQuorum requires at least one factory");
  }

  const quorum =
    options.quorum == null
      ? Math.floor(factoryList.length / 2) + 1
      : toIntegerInRange(options.quorum, 1, factoryList.length, "quorum");
  const keyFn = typeof options.key === "function" ? options.key : undefined;
  const perAttemptTimeoutMs =
    options.perAttemptTimeoutMs == null
      ? undefined
      : toNumberInRange(
          options.perAttemptTimeoutMs,
          1,
          3_600_000,
          "perAttemptTimeoutMs"
        );
  const overallTimeoutMs =
    options.overallTimeoutMs == null
      ? undefined
      : toNumberInRange(
          options.overallTimeoutMs,
          1,
          3_600_000,
          "overallTimeoutMs"
        );
  const defaultParentSignal = options.parentSignal;

  function startInternal(parentSignal, ...args) {
    const controllers = [];
    const attemptTimeoutTimers = new Map();
    const parentAbortRemovers = new Map();
    const startTimes = new Map();
    const errors = [];
    let overallTimer;
    let settled = false;
    let resolvePromise;
    let rejectPromise;
    let removeAggregateParentAbort;

    const groups = new Map(); // key -> { count, value }
    let completed = 0;

    function newController() {
      const c = new AbortController();
      controllers.push(c);
      if (parentSignal) {
        if (parentSignal.aborted) {
          try {
            c.abort();
          } catch {}
        } else {
          const forwardAbort = () => {
            try {
              c.abort();
            } catch {}
          };
          parentSignal.addEventListener("abort", forwardAbort, { once: true });
          parentAbortRemovers.set(c, () => {
            try {
              parentSignal.removeEventListener("abort", forwardAbort);
            } catch {}
          });
        }
      }
      return c;
    }

    function clearAttemptTimer(controller) {
      const t = attemptTimeoutTimers.get(controller);
      if (t) {
        clearTimeout(t);
        attemptTimeoutTimers.delete(controller);
      }
    }

    function cleanupController(controller) {
      clearAttemptTimer(controller);
      const removeParent = parentAbortRemovers.get(controller);
      if (removeParent) {
        try {
          removeParent();
        } catch {}
        parentAbortRemovers.delete(controller);
      }
    }

    function abortAll() {
      for (const c of controllers) {
        try {
          c.abort();
        } catch {}
        cleanupController(c);
      }
    }

    function clearAllTimers() {
      for (const t of attemptTimeoutTimers.values()) clearTimeout(t);
      if (overallTimer) clearTimeout(overallTimer);
    }

    function finishSuccess(value) {
      if (settled) return;
      settled = true;
      abortAll();
      clearAllTimers();
      if (removeAggregateParentAbort) {
        try {
          removeAggregateParentAbort();
        } catch {}
        removeAggregateParentAbort = undefined;
      }
      resolvePromise(value);
    }

    function finishError(err) {
      if (settled) return;
      settled = true;
      abortAll();
      clearAllTimers();
      if (removeAggregateParentAbort) {
        try {
          removeAggregateParentAbort();
        } catch {}
        removeAggregateParentAbort = undefined;
      }
      rejectPromise(err);
    }

    function onAttemptSettled() {
      completed += 1;
      if (completed >= factoryList.length && !settled) {
        finishError(new QuorumFailed());
      }
    }

    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;

      if (parentSignal) {
        const onParentAbort = () => {
          if (settled) return;
          settled = true;
          abortAll();
          clearAllTimers();
          try {
            if (removeAggregateParentAbort) removeAggregateParentAbort();
          } catch {}
          removeAggregateParentAbort = undefined;
          reject(new QuorumCancelled());
        };
        if (parentSignal.aborted) {
          onParentAbort();
          return;
        }
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
        removeAggregateParentAbort = () => {
          try {
            parentSignal.removeEventListener("abort", onParentAbort);
          } catch {}
        };
      }

      if (overallTimeoutMs) {
        overallTimer = setTimeoutMaybeUnref(() => {
          if (settled) return;
          finishError(new QuorumTimeout());
        }, overallTimeoutMs);
      }

      for (let i = 0; i < factoryList.length; i++) {
        const controller = newController();
        startTimes.set(controller, performanceNow());

        if (perAttemptTimeoutMs) {
          const t = setTimeoutMaybeUnref(() => {
            try {
              controller.abort();
            } catch {}
          }, perAttemptTimeoutMs);
          attemptTimeoutTimers.set(controller, t);
        }

        const factory = factoryList[i];
        const guarded = new Promise((resolve, reject) => {
          const onAbort = () => reject(new QuorumCancelled());
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener("abort", onAbort, { once: true });

          let out;
          try {
            out = factory(controller.signal, ...args);
          } catch (err) {
            out = Promise.reject(err);
          }
          Promise.resolve(out).then(
            (v) => {
              controller.signal.removeEventListener("abort", onAbort);
              cleanupController(controller);
              resolve(v);
            },
            (e) => {
              controller.signal.removeEventListener("abort", onAbort);
              cleanupController(controller);
              if (controller.signal.aborted) reject(new QuorumCancelled());
              else reject(e);
            }
          );
        });

        guarded.then(
          (value) => {
            if (settled) return;
            try {
              let mapKey;
              if (keyFn) {
                mapKey = keyFn(value);
              } else {
                mapKey = toDefaultKey(value);
              }
              const g = groups.get(mapKey);
              if (g) {
                g.count += 1;
              } else {
                groups.set(mapKey, { count: 1, value });
              }
              const gg = g || groups.get(mapKey);
              if (gg && gg.count >= quorum) {
                finishSuccess(gg.value);
                return;
              }
            } catch (err) {
              errors.push(err);
            }
            onAttemptSettled();
          },
          (err) => {
            if (!settled) errors.push(err);
            if (!settled) onAttemptSettled();
          }
        );
      }
    });

    function cancel() {
      if (settled) return false;
      settled = true;
      abortAll();
      clearAllTimers();
      if (removeAggregateParentAbort) {
        try {
          removeAggregateParentAbort();
        } catch {}
        removeAggregateParentAbort = undefined;
      }
      rejectPromise(new QuorumCancelled());
      return true;
    }

    return { promise, cancel };
  }

  function quorumOnce(...args) {
    return startInternal(defaultParentSignal, ...args).promise;
  }

  function quorumFn(...args) {
    return quorumOnce(...args);
  }

  quorumFn.start = function start(...args) {
    return startInternal(defaultParentSignal, ...args);
  };

  quorumFn.withSignal = function withSignal(parentSignal) {
    return function withParent(...args) {
      return startInternal(parentSignal, ...args).promise;
    };
  };

  return quorumFn;
}

export function isQuorumFailed(err) {
  return (
    !!err &&
    typeof err === "object" &&
    err.code === "E_QUORUM_FAILED" &&
    err.name === "QuorumFailed"
  );
}

export function isQuorumCancelled(err) {
  return (
    !!err &&
    typeof err === "object" &&
    err.code === "E_QUORUM_CANCELLED" &&
    err.name === "QuorumCancelled"
  );
}

export function isQuorumTimeout(err) {
  return (
    !!err &&
    typeof err === "object" &&
    err.code === "E_QUORUM_TIMEOUT" &&
    err.name === "QuorumTimeout"
  );
}

function toIntegerInRange(value, min, max, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  }
  if (n < min || n > max) {
    throw new Error(`${name} must be in [${min}, ${max}]`);
  }
  return n;
}

function toNumberInRange(value, min, max, name) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a finite number in [${min}, ${max}]`);
  }
  if (n < min || n > max) {
    throw new Error(`${name} must be in [${min}, ${max}]`);
  }
  return n;
}

function performanceNow() {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    try {
      return performance.now();
    } catch {}
  }
  if (typeof process !== "undefined" && typeof process.hrtime === "function") {
    const [s, ns] = process.hrtime();
    return s * 1000 + ns / 1e6;
  }
  return typeof Date.now === "function" ? Date.now() : new Date().getTime();
}

function setTimeoutMaybeUnref(fn, delay) {
  const t = setTimeout(fn, delay);
  try {
    if (t && typeof t === "object" && typeof t.unref === "function") t.unref();
  } catch {}
  return t;
}

function primitiveKey(value) {
  const t = typeof value;
  if (t === "number") {
    if (Number.isNaN(value)) return "number:NaN";
    if (Object.is(value, -0)) return "number:-0";
    return "number:" + String(value);
  }
  if (t === "string") return "string:" + value;
  if (t === "boolean") return "boolean:" + String(value);
  if (t === "bigint") return "bigint:" + String(value);
  if (t === "symbol") return "symbol:" + String(value.description ?? "");
  if (value === null) return "null:null";
  if (value === undefined) return "undefined:undefined";
  return t + ":" + String(value);
}

const _identityMap = new WeakMap();
let _identitySeq = 0;
function identityKeyFor(obj) {
  if (Object(obj) !== obj) return primitiveKey(obj);
  let k = _identityMap.get(obj);
  if (k) return k;
  k = "id:" + String(++_identitySeq);
  _identityMap.set(obj, k);
  return k;
}

function toDefaultKey(value) {
  if (Object(value) !== value) return primitiveKey(value);
  try {
    const s = JSON.stringify(value);
    return typeof s === "string" ? s : identityKeyFor(value);
  } catch {
    return identityKeyFor(value);
  }
}

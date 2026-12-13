import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import createQuorum, {
  isQuorumFailed,
  isQuorumCancelled,
  isQuorumTimeout,
} from "tiny-quorum";

const never = () => new Promise(() => {});

test(
  "CommonJS can load the package on Node with require(esm)",
  {
    skip: !process.features.require_module,
  },
  () => {
    const mod = createRequire(import.meta.url)("tiny-quorum");
    assert.equal(mod.default, createQuorum);
    assert.equal(mod.isQuorumFailed, isQuorumFailed);
  }
);

test("the winning response stays readable and only pending providers are aborted", async () => {
  const parent = new AbortController();
  const signals = [];
  let body;
  const run = createQuorum(
    [
      (signal) => {
        signals.push(signal);
        const stream = new ReadableStream({
          start(controller) {
            body = controller;
            signal.addEventListener("abort", () =>
              controller.error(signal.reason)
            );
          },
        });
        return new Response(stream);
      },
      (signal) => {
        signals.push(signal);
        return new Response("second");
      },
      (signal) => {
        signals.push(signal);
        return never();
      },
    ],
    { key: (response) => response.status, parentSignal: parent.signal }
  );

  const response = await run();
  parent.abort();
  assert.deepEqual(
    signals.map((s) => s.aborted),
    [false, false, true]
  );
  assert.equal(signals[2].reason.name, "QuorumReached");
  body.enqueue(new TextEncoder().encode("first"));
  body.close();
  assert.equal(await response.text(), "first");
});

test("distinct objects and symbols never agree by serialization or description", async () => {
  const a = {};
  const b = {};
  a.self = a;
  b.self = b;
  for (const [left, right] of [
    [new Set(["A"]), new Set(["B"])],
    [new Map([["v", 1]]), new Map([["v", 2]])],
    [{ v: NaN }, { v: null }],
    [{ v: 1 }, { v: 1 }],
    [a, b],
    [Symbol("same"), Symbol("same")],
  ]) {
    const run = createQuorum([() => left, () => right]);
    await assert.rejects(run(), isQuorumFailed);
  }
});

test("Object.is semantics apply to both results and projected keys", async () => {
  for (const value of [
    new Set([1]),
    Symbol("same"),
    NaN,
    undefined,
    null,
    0n,
  ]) {
    assert.equal(await createQuorum([() => value, () => value])(), value);
  }
  await assert.rejects(createQuorum([() => 0, () => -0])(), isQuorumFailed);
  const run = createQuorum([() => ({ n: 0 }), () => ({ n: -0 })], {
    key: (v) => v.n,
  });
  await assert.rejects(run(), isQuorumFailed);
});

test("a key selects the first full result to arrive in the winning group", async () => {
  const first = { region: "us", id: 1 };
  const run = createQuorum(
    [
      async () => {
        await setImmediate();
        return { region: "us", id: 3 };
      },
      () => first,
      () => ({ region: "eu" }),
    ],
    { key: (v) => v.region }
  );
  assert.equal(await run(), first);
});

test("two failures make a majority impossible even if the third provider hangs", async () => {
  let pending;
  const run = createQuorum([
    () => {
      throw new Error("down");
    },
    () => Promise.reject(new Error("offline")),
    (signal) => {
      pending = signal;
      return never();
    },
  ]);
  // All settled votes must be counted before the next event loop turn.
  await assert.rejects(Promise.race([run(), setImmediate()]), isQuorumFailed);
  assert.equal(pending.aborted, true);
});

test("split votes fail as soon as even the largest group cannot win", async () => {
  const run = createQuorum([() => "A", () => "B", () => "C", never]);
  await assert.rejects(Promise.race([run(), setImmediate()]), (error) => {
    assert.ok(isQuorumFailed(error));
    assert.equal(error.quorum, 3);
    assert.deepEqual(error.counts, [1, 1, 1]);
    assert.deepEqual(error.errors, []);
    return true;
  });
});

test("failure diagnostics capture only observed counts and indexed causes", async () => {
  const offline = new Error("offline");
  const invalid = new TypeError("missing version");
  let pending;
  const run = createQuorum(
    [
      async () => {
        await setImmediate();
        throw offline;
      },
      () => ({ version: "private-key" }),
      () => ({ version: "other-key", payload: "private-value" }),
      () => null,
      () => ({ version: "other-key" }),
      (signal) => {
        pending = signal;
        return never();
      },
    ],
    {
      key(value) {
        if (!value) throw invalid;
        return value.version;
      },
    }
  );
  await assert.rejects(run(), (error) => {
    assert.ok(isQuorumFailed(error));
    assert.equal(error.quorum, 4);
    assert.deepEqual(error.counts, [2, 1]);
    assert.deepEqual(error.errors, [
      { index: 0, stage: "provider", cause: offline },
      { index: 3, stage: "key", cause: invalid },
    ]);
    assert.doesNotMatch(
      JSON.stringify(error),
      /private-key|other-key|private-value/
    );
    assert.equal(pending.reason, error);
    return true;
  });
});

test("a timed-out provider contributes one error even if it later rejects", async () => {
  let child;
  const run = createQuorum(
    (signal) =>
      new Promise((_, reject) => {
        child = signal;
        signal.addEventListener("abort", () => reject(new Error("late")));
      }),
    { perAttemptTimeoutMs: 5 }
  );
  await assert.rejects(run(), (error) => {
    assert.ok(isQuorumFailed(error));
    assert.equal(child.reason.name, "TimeoutError");
    assert.deepEqual(error.counts, []);
    assert.deepEqual(error.errors, [
      { index: 0, stage: "timeout", cause: child.reason },
    ]);
    return true;
  });
});

test("the first pair to agree wins a two-of-four run", async () => {
  const run = createQuorum(
    ["A", "A", "B", "B"].map(
      (value) => (_signal, fast) =>
        value === fast ? value : setImmediate(value)
    ),
    { quorum: 2 }
  );
  assert.equal(await run("B"), "B");
  assert.equal(await run("A"), "A");
});

test("a trailing group can still win when it needs every remaining vote", async () => {
  const run = createQuorum([
    () => "A",
    () => "A",
    () => "B",
    () => "B",
    () => "B",
  ]);
  assert.equal(await run(), "B");
});

test("synchronous provider and key errors each cost one vote", async () => {
  const fail = () => {
    throw new Error("invalid result");
  };
  const run = createQuorum([fail, () => null, () => "A", () => "A"], {
    quorum: 2,
    key: (v) => v ?? fail(),
  });
  assert.equal(await run(), "A");
});

test("promise and thenable keys reject the run without leaking rejections", async () => {
  for (const key of [
    async (value) => value,
    async () => {
      throw new Error("rejected key");
    },
    () => ({ then: (_, reject) => reject(new Error("rejected thenable")) }),
  ]) {
    let pending;
    const run = createQuorum(
      [
        (signal) => {
          pending = signal;
          return never();
        },
        () => 42,
      ],
      { quorum: 1, key }
    );
    await assert.rejects(run(), (error) => {
      assert.ok(error instanceof TypeError);
      assert.match(error.message, /key.*synchronous/);
      assert.equal(pending.reason, error);
      return true;
    });
  }
  await setImmediate();
});

test("all providers launch immediately and key evaluation stops at quorum", async () => {
  const starts = [];
  const keys = [];
  const run = createQuorum(
    [1, 2].map((n) => () => {
      starts.push(n);
      return n;
    }),
    {
      quorum: 1,
      key(value) {
        keys.push(value);
        return value;
      },
    }
  );
  const result = run();
  assert.deepEqual(starts, [1, 2]);
  assert.equal(await result, 1);
  assert.deepEqual(keys, [1]);
});

test("per-attempt deadlines discard late votes and providers that ignore abort", async () => {
  const votes = [];
  const run = createQuorum(
    [
      () => "A",
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve("A"));
        }),
      never,
    ],
    {
      perAttemptTimeoutMs: 5,
      key(value) {
        votes.push(value);
        return value;
      },
    }
  );
  await assert.rejects(run(), isQuorumFailed);
  assert.deepEqual(votes, ["A"]);
});

test("overall timeout rejects and aborts pending work even with no other timers", async () => {
  let pending;
  const run = createQuorum(
    (signal) => {
      pending = signal;
      return never();
    },
    { overallTimeoutMs: 5 }
  );
  const { promise, cancel } = run.start();
  await assert.rejects(promise, (error) => {
    assert.ok(isQuorumTimeout(error));
    assert.equal(pending.reason, error);
    return true;
  });
  assert.equal(cancel(), false);
});

test("cancel is idempotent and concurrent runs have independent signals", async () => {
  const signals = [];
  const run = createQuorum((signal, value) => {
    signals.push(signal);
    return value;
  });
  const a = run.start("a");
  const b = run.start("b");
  const reason = new Error("no longer needed");
  assert.equal(a.cancel(reason), true);
  assert.equal(a.cancel(), false);
  await assert.rejects(a.promise, (error) => {
    assert.ok(isQuorumCancelled(error));
    assert.equal(error.cause, reason);
    assert.equal(signals[0].reason, reason);
    return true;
  });
  assert.equal(await b.promise, "b");
  assert.equal(b.cancel(), false);
  assert.deepEqual(
    signals.map((s) => s.aborted),
    [true, false]
  );
});

test("one parent listener cancels all pending attempts and is removed", async () => {
  const parent = new AbortController();
  const signals = [];
  const provider = (signal) => {
    signals.push(signal);
    return never();
  };
  const run = createQuorum([provider, provider]).withSignal(parent.signal);
  const result = run();
  assert.equal(getEventListeners(parent.signal, "abort").length, 1);
  const reason = new Error("request closed");
  parent.abort(reason);
  await assert.rejects(result, (error) => {
    assert.ok(isQuorumCancelled(error));
    assert.equal(error.cause, reason);
    return true;
  });
  assert.equal(signals.length, 2);
  for (const signal of signals) assert.equal(signal.reason, reason);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
});

test("a pre-aborted parent prevents launch and withSignal can override it", async () => {
  const parent = new AbortController();
  const other = new AbortController();
  parent.abort("already done");
  let calls = 0;
  const run = createQuorum(() => ++calls, { parentSignal: parent.signal });
  await assert.rejects(run(), {
    name: "QuorumCancelled",
    cause: "already done",
  });
  assert.equal(calls, 0);
  assert.equal(await run.withSignal(other.signal)(), 1);
  assert.equal(getEventListeners(other.signal, "abort").length, 0);
});

test("withSignal supports start, rebinding and cancellation without a reason", async () => {
  const parent = new AbortController();
  let child;
  const bound = createQuorum((signal) => {
    child = signal;
    return never();
  })
    .withSignal(AbortSignal.abort())
    .withSignal(parent.signal);
  const first = bound.start();
  assert.equal(first.cancel(), true);
  await assert.rejects(first.promise, (error) => {
    assert.ok(isQuorumCancelled(error));
    assert.equal(child.reason, error);
    return true;
  });
  const second = bound.start();
  parent.abort(null);
  await assert.rejects(second.promise, {
    name: "QuorumCancelled",
    cause: null,
  });
  assert.equal(child.reason, null);
});

test("mutating the original provider list cannot change the quorum", async () => {
  const providers = [() => 1, () => 1];
  const run = createQuorum(providers);
  providers.length = 0;
  assert.equal(await run(), 1);
});

test("invalid providers, keys, quorum and timeouts fail at construction", () => {
  assert.throws(() => createQuorum([]), TypeError);
  assert.throws(() => createQuorum([never, null]), TypeError);
  assert.throws(() => createQuorum(never, { key: "id" }), TypeError);
  for (const quorum of [0, 1.1, 3, NaN, "2"]) {
    assert.throws(() => createQuorum([never, never], { quorum }), RangeError);
  }
  for (const option of ["perAttemptTimeoutMs", "overallTimeoutMs"]) {
    for (const value of [0, Infinity, 3_600_001, "100"]) {
      assert.throws(() => createQuorum(never, { [option]: value }), RangeError);
    }
  }
});

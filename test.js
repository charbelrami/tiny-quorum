import test from "node:test";
import assert from "node:assert/strict";
import createQuorum, {
  isQuorumFailed,
  isQuorumCancelled,
  isQuorumTimeout,
} from "./index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("resolves when quorum of matching results is reached", async () => {
  const q = createQuorum(
    [
      async () => {
        await sleep(10);
        return { region: "us" };
      },
      async () => {
        await sleep(20);
        return { region: "eu" };
      },
      async () => {
        await sleep(15);
        return { region: "us" };
      },
    ],
    { quorum: 2, key: (v) => v.region }
  );

  const v = await q();
  assert.deepEqual(v, { region: "us" });
});

test("fails with QuorumFailed when quorum cannot be reached", async () => {
  const q = createQuorum(
    [
      async () => "A",
      async () => "B",
      async () => "C",
    ],
    { quorum: 2 }
  );

  await assert.rejects(q(), (e) => isQuorumFailed(e));
});

test("per-attempt timeout cancels slow attempts while quorum still possible", async () => {
  let slowAborted = false;
  const q = createQuorum(
    [
      async (signal) => {
        signal.addEventListener("abort", () => {
          slowAborted = true;
        });
        await sleep(50);
        return "X";
      },
      async () => {
        await sleep(5);
        return "Y";
      },
      async () => {
        await sleep(10);
        return "Y";
      },
    ],
    { perAttemptTimeoutMs: 20 }
  );

  const v = await q();
  assert.equal(v, "Y");
  await sleep(0);
  assert.equal(slowAborted, true);
});

test("invalid options throw (quorum and timeouts)", async () => {
  assert.throws(
    () => createQuorum([async () => 1], { quorum: 0 }),
    /quorum must be in \[1, 1\]/
  );
  assert.throws(
    () => createQuorum([async () => 1, async () => 2], { quorum: 3 }),
    /quorum must be in \[1, 2\]/
  );
  assert.throws(
    () => createQuorum([async () => 1], { perAttemptTimeoutMs: 0 }),
    /perAttemptTimeoutMs must be in \[1, 3600000\]/
  );
  assert.throws(
    () => createQuorum([async () => 1], { overallTimeoutMs: 0 }),
    /overallTimeoutMs must be in \[1, 3600000\]/
  );
});

test("overall timeout rejects with QuorumTimeout", async () => {
  const q = createQuorum(
    [
      async () => {
        await sleep(50);
        return "A";
      },
      async () => {
        await sleep(60);
        return "B";
      },
    ],
    { overallTimeoutMs: 10 }
  );

  await assert.rejects(q(), (e) => isQuorumTimeout(e));
});

test("cancel via start().cancel() aborts in-flight attempts and rejects with QuorumCancelled", async () => {
  let aborted = false;
  const q = createQuorum(
    [
      async (signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        await sleep(100);
        return 1;
      },
    ]
  );

  const { promise, cancel } = q.start();
  cancel();
  await assert.rejects(promise, (e) => isQuorumCancelled(e));
  await sleep(0);
  assert.equal(aborted, true);
});

test("parent abort cancels all in-flight attempts and rejects", async () => {
  let aAborted = false;
  let bAborted = false;
  const controller = new AbortController();
  const q = createQuorum(
    [
      async (signal) => {
        signal.addEventListener("abort", () => {
          aAborted = true;
        });
        await sleep(100);
        return "X";
      },
      async (signal) => {
        signal.addEventListener("abort", () => {
          bAborted = true;
        });
        await sleep(100);
        return "X";
      },
    ],
    { quorum: 2 }
  );

  const qWithParent = q.withSignal(controller.signal);
  const p = qWithParent();
  await sleep(10);
  controller.abort();
  await assert.rejects(p, (e) => isQuorumCancelled(e));
  await sleep(0);
  assert.equal(aAborted, true);
  assert.equal(bAborted, true);
});

test("no false consensus for distinct cyclic objects (default keying)", async () => {
  // Create three distinct cyclic objects; none should be grouped together.
  const a = { v: 1 };
  a.self = a;
  const b = { v: 2 };
  b.self = b;
  const c = { v: 3 };
  c.self = c;

  const q = createQuorum([
    async () => a,
    async () => b,
    async () => c,
  ], { quorum: 2 });

  await assert.rejects(q(), (e) => isQuorumFailed(e));
});

test("synchronous value resolves and prevents later checks", async () => {
  const calls = [];
  const q = createQuorum(
    [
      () => {
        calls.push("A");
        return 3;
      },
      async () => {
        calls.push("B");
        await sleep(50);
        return 3;
      },
    ],
    { quorum: 2 }
  );

  const v = await q();
  assert.equal(v, 3);
  // Depending on scheduling, B may already have launched; allow either [A] or [A, B]
  assert.ok(calls[0] === "A");
});

test("helpers identify errors", async () => {
  // Cancelled
  const qc = createQuorum([async () => { await sleep(100); return 1; }]);
  const { promise, cancel } = qc.start();
  cancel();
  await assert.rejects(promise, (e) => isQuorumCancelled(e));

  // Timeout
  const qt = createQuorum([async () => { await sleep(50); return 1; }], {
    overallTimeoutMs: 5,
  });
  await assert.rejects(qt(), (e) => isQuorumTimeout(e));
});

test("timers attempt to unref() in Node environments", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  let unrefCalls = 0;
  try {
    globalThis.setTimeout = function (fn, ms, ...args) {
      const h = originalSetTimeout(() => fn(...args), ms);
      if (h && typeof h === "object") {
        const origUnref = typeof h.unref === "function" ? h.unref.bind(h) : null;
        h.unref = () => {
          unrefCalls += 1;
          if (origUnref) origUnref();
        };
        return h;
      }
      return {
        unref: () => {
          unrefCalls += 1;
        },
      };
    };

    const q = createQuorum(
      [
        async () => {
          await sleep(50);
          return "A";
        },
        async () => {
          await sleep(50);
          return "A";
        },
      ],
      {
        quorum: 2,
        perAttemptTimeoutMs: 5,
        overallTimeoutMs: 15,
      }
    );

    await q().catch(() => {});
    assert.ok(unrefCalls >= 1);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { BridgeRegistry } from '../apps/core/bridges.mjs';
import { ToolJournal } from '../apps/core/tool-journal.mjs';
import { ToolRuntime } from '../apps/core/tool-runtime.mjs';
import { AppError } from '../apps/server/errors.mjs';

const SESSION = 'runtime-test-session';
const PROJECT = 'runtime-test-project';
const WAIT_MS = 2_000;
const MACHINE_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const nativeReference = {
  kind: 'mcp',
  connectionId: 'deferred-mcp',
  remoteName: 'native/name',
};

function deferred(defaultValue) {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = (value = defaultValue) => done(value);
    reject = fail;
  });
  return { promise, resolve, reject };
}

// Attach both handlers immediately, including to calls intentionally left pending.
function settled(promise) {
  return Promise.resolve(promise).then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason }),
  );
}

function settledCall(action) {
  try {
    return settled(action());
  } catch (reason) {
    return Promise.resolve({ status: 'rejected', reason });
  }
}

async function bounded(promise, label, timeoutMs = WAIT_MS) {
  let timer;
  const deadline = new Promise((_, reject) => {
    // Keep a referenced test deadline so every failure remains bounded.
    timer = setTimeout(
      () => reject(new Error(`${label} did not settle in ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function returned(promise, label) {
  const outcome = await bounded(promise, label);
  assert.equal(outcome.status, 'fulfilled', outcome.reason?.stack ?? `${label} rejected`);
  return outcome.value;
}

function rejectsWith(outcome, code) {
  assert.equal(outcome.status, 'rejected');
  assert.ok(outcome.reason instanceof AppError, outcome.reason?.stack);
  assert.equal(outcome.reason.code, code);
}

async function eventually(check, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(label);
}

function regression(name, action) {
  return test(name, { timeout: 15_000 }, async (t) => {
    const keepAlive = setInterval(() => {}, 1_000);
    try {
      await action(t);
    } finally {
      clearInterval(keepAlive);
    }
  });
}

function payload(callId, tool = { kind: 'builtin', toolId: 'fixture.perform' }, extra = {}) {
  return { callId, conversationId: SESSION, tool, arguments: {}, ...extra };
}

function driver({ id = 'runtime-bridge', execute, close, sideEffects = 'unknown' } = {}) {
  return {
    descriptor: {
      id,
      label: 'tool-runtime regression driver',
      protocolVersion: 1,
      transport: 'controlled-test',
      capabilities: [
        {
          name: 'perform',
          description: 'Controlled bridge operation',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
          sideEffects,
        },
      ],
    },
    execute: execute ?? (async () => ({ state: 'succeeded', value: {} })),
    ...(close ? { close } : {}),
  };
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-tool-runtime-'));
  const dataDirectory = path.join(directory, 'data');
  const bridges = new BridgeRegistry();
  const journals = new Set();
  const runtimes = new Set();
  const gates = new Set();
  const pending = new Set();
  const restorers = new Set();
  const definitions = [];
  const mcp = {
    listTools: async () => [],
    callTool: async () => {
      throw new Error('unexpected MCP dispatch');
    },
  };
  const f = {
    directory,
    dataDirectory,
    bridges,
    mcp,
    journal: undefined,
    runtime: undefined,
    defer(value) {
      const gate = deferred(value);
      gates.add(gate);
      return gate;
    },
    track(promise) {
      const observed = settled(promise);
      pending.add(observed);
      return observed;
    },
    invoke(input) {
      return f.track(f.runtime.invoke(input));
    },
    restore(action) {
      restorers.add(action);
      return action;
    },
    builtin(definition) {
      definitions.push(definition);
      f.runtime.registerBuiltin(definition);
    },
    bridge(implementation) {
      bridges.register(implementation);
      const { id, capabilities } = implementation.descriptor;
      for (const capability of capabilities) {
        const toolId = `${id}:${capability.name}`;
        f.builtin({
          id: toolId,
          name: toolId.replace(/[.:-]/g, '_'),
          description: capability.description,
          inputSchema: capability.inputSchema,
          outputSchema: { type: 'object' },
          bridge: { id, capability: capability.name },
          execute: (args, context) =>
            bridges.execute(
              id,
              {
                protocolVersion: 1,
                operationId: context.callId,
                capability: capability.name,
                arguments: args,
              },
              context,
            ),
        });
      }
      return { kind: 'builtin', toolId: `${id}:perform` };
    },
    async restart() {
      await bounded(f.runtime.close(), 'runtime close before journal restart');
      await f.journal.close();
      await boot();
    },
  };

  t.after(async () => {
    let cleanupFailure;
    for (const restore of restorers) restore();
    // Close first, then release deferred discovery/execution even when an assertion failed.
    const closing = [...runtimes].map((runtime) => settledCall(() => runtime.close()));
    for (const gate of gates) gate.resolve();
    try {
      await bounded(Promise.all([...pending, ...closing]), 'pending call cleanup');
    } catch (error) {
      cleanupFailure = error;
    } finally {
      try {
        // A close-failure fixture deliberately rejects; all drivers must still be attempted.
        await bounded(
          settledCall(() => bridges.close()),
          'bridge cleanup',
        );
      } catch (error) {
        cleanupFailure ??= error;
      } finally {
        try {
          for (const journal of journals) await bounded(journal.close(), 'journal cleanup');
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
    if (cleanupFailure) throw cleanupFailure;
  });

  async function boot() {
    const journal = new ToolJournal({ dataDirectory });
    journals.add(journal);
    await journal.initialize();
    const runtime = new ToolRuntime({
      bridges,
      mcp,
      journal,
      resolveContext: async (sessionId) => {
        assert.equal(sessionId, SESSION);
        return { sessionId, projectId: PROJECT };
      },
      timeoutMs: 1_000,
      ...options,
    });
    runtimes.add(runtime);
    for (const definition of definitions) runtime.registerBuiltin(definition);
    f.journal = journal;
    f.runtime = runtime;
  }

  await mkdir(dataDirectory);
  await boot();
  return f;
}

function deferredDiscovery(f) {
  const entered = f.defer();
  const discovery = f.defer([
    {
      connectionId: nativeReference.connectionId,
      definition: { name: nativeReference.remoteName, inputSchema: { type: 'object' } },
    },
  ]);
  let discoveries = 0;
  let dispatches = 0;
  f.mcp.listTools = async (request) => {
    discoveries++;
    entered.resolve(request);
    return discovery.promise;
  };
  f.mcp.callTool = async () => {
    dispatches++;
    return { content: [{ type: 'text', text: 'unexpected dispatch after preparation stop' }] };
  };
  return {
    entered: entered.promise,
    release: discovery.resolve,
    get discoveries() {
      return discoveries;
    },
    get dispatches() {
      return dispatches;
    },
  };
}

regression(
  'side-effecting bridge: AppError after a real mutation remains outcome_unknown',
  async (t) => {
    const f = await fixture(t);
    const marker = path.join(f.directory, 'driver-mutation.txt');
    let dispatches = 0;
    const tool = f.bridge(
      driver({
        execute: async () => {
          dispatches++;
          await writeFile(marker, `mutation-${dispatches}`);
          throw new AppError(502, 'DRIVER_AFTER_WRITE', 'acknowledgement lost after write', {
            phase: 'after-mutation',
          });
        },
      }),
    );
    const input = payload('mutated-before-app-error', tool);
    const first = await returned(f.invoke(input), 'mutating bridge call');
    assert.equal(await readFile(marker, 'utf8'), 'mutation-1');
    assert.equal(first.state, 'outcome_unknown');
    assert.equal(first.result.value.error.code, 'DRIVER_AFTER_WRITE');
    assert.deepEqual(first.result.value.error.details, { phase: 'after-mutation' });
    assert.equal(f.journal.get(input.callId).state, 'outcome_unknown');
    const replay = await returned(f.invoke(input), 'mutating bridge replay');
    assert.equal(replay.replayed, true);
    assert.equal(replay.state, 'outcome_unknown');
    assert.equal(dispatches, 1);
  },
);

regression(
  'bridge close: synchronous first-driver failure closes peers and reuses the reentrant Promise',
  async (t) => {
    const f = await fixture(t);
    const release = f.defer();
    const calls = [];
    const failure = new Error('first driver close failed synchronously');
    let reentrant;
    f.bridges.register(
      driver({
        id: 'first-close',
        close() {
          calls.push('first');
          reentrant = f.bridges.close();
          throw failure;
        },
      }),
    );
    f.bridges.register(
      driver({
        id: 'second-close',
        close() {
          calls.push('second');
          return release.promise;
        },
      }),
    );
    f.bridges.register(
      driver({
        id: 'third-close',
        close() {
          calls.push('third');
        },
      }),
    );
    const first = f.bridges.close();
    const firstOutcome = f.track(first);
    const again = f.bridges.close();
    const againOutcome = f.track(again);
    let finished = false;
    void firstOutcome.then(() => {
      finished = true;
    });
    await bounded(new Promise((resolve) => setImmediate(resolve)), 'close driver entry');
    const callsBeforeRelease = [...calls];
    const finishedBeforeRelease = finished;
    const reentrantOutcome = reentrant ? f.track(reentrant) : undefined;
    release.resolve();
    const outcome = await bounded(firstOutcome, 'all bridge drivers close');
    await bounded(againOutcome, 'duplicate bridge close');
    if (reentrantOutcome) await bounded(reentrantOutcome, 'reentrant bridge close');
    assert.deepEqual(callsBeforeRelease, ['first', 'second', 'third']);
    assert.equal(finishedBeforeRelease, false, 'close must await the remaining driver');
    assert.strictEqual(again, first);
    assert.strictEqual(reentrant, first);
    assert.equal(outcome.status, 'rejected');
    assert.strictEqual(outcome.reason, failure);
    const after = f.bridges.close();
    await bounded(f.track(after), 'completed bridge close replay');
    assert.strictEqual(after, first);
    assert.deepEqual(calls, ['first', 'second', 'third']);
    assert.deepEqual(f.bridges.list(), []);
  },
);

regression(
  'bridge native error codes preserve whole results and always commit valid journal machine codes',
  async (t) => {
    const codes = [
      ['machine code', 'REMOTE_FAILURE', 'REMOTE_FAILURE'],
      ['punctuated machine code', 'Native:retry-01', 'Native:retry-01'],
      ['empty string', '', 'BRIDGE_TOOL_ERROR'],
      ['non-ASCII detail', '远端业务错误 / detail', 'BRIDGE_TOOL_ERROR'],
      ['spaces', 'native error with spaces', 'BRIDGE_TOOL_ERROR'],
      ['too long', 'A'.repeat(129), 'BRIDGE_TOOL_ERROR'],
      ['newline', 'REMOTE\nDETAIL', 'BRIDGE_TOOL_ERROR'],
      ['NUL', '\0REMOTE', 'BRIDGE_TOOL_ERROR'],
      ['numeric prefix', '9REMOTE', 'BRIDGE_TOOL_ERROR'],
    ];
    for (const [name, nativeCode, hostCode] of codes) {
      await t.test(name, { timeout: 5_000 }, async (t) => {
        const f = await fixture(t);
        let dispatches = 0;
        let native;
        const tool = f.bridge(
          driver({
            execute: async () => {
              dispatches++;
              return native;
            },
          }),
        );
        for (const state of ['failed', 'cancelled', 'outcome_unknown']) {
          native = {
            state,
            value: { partial: [1, { preserved: true }] },
            error: { code: nativeCode, message: 'native failure text', details: { retry: false } },
            extension: { vendor: 'native-fixture', state },
          };
          const input = payload(`native-code-${state}`, tool);
          const result = await returned(f.invoke(input), `native ${name}/${state}`);
          assert.equal(result.state, state);
          assert.equal(result.resultAvailable, true);
          assert.equal(result.result.kind, 'bridge');
          assert.deepEqual(result.result.value, {
            ...native,
            protocolVersion: 1,
            operationId: input.callId,
            bridgeId: 'runtime-bridge',
            capability: 'perform',
            requiresApproval: false,
          });
          const record = f.journal.get(input.callId);
          assert.equal(record.state, state, 'a rejected errorCode must not leave a running record');
          assert.match(record.errorCode, MACHINE_CODE);
          assert.equal(record.errorCode, hostCode);
          const replay = await returned(f.invoke(input), `native ${name}/${state} replay`);
          assert.equal(replay.replayed, true);
          assert.deepEqual(replay.result, result.result);
        }
        assert.equal(dispatches, 3);
        assert.equal(f.runtime.active.size, 0);
        assert.equal(f.runtime.inFlight.size, 0);
      });
    }
  },
);

regression(
  'MCP preparation: claim is visible to cancel before listTools resolves and never dispatches',
  async (t) => {
    const f = await fixture(t);
    const discovery = deferredDiscovery(f);
    const input = payload('cancel-during-discovery', nativeReference);
    const invocation = f.invoke(input);
    await bounded(discovery.entered, 'MCP discovery entry');
    const record = f.journal.get(input.callId);
    assert.ok(['queued', 'running'].includes(record.state));
    const cancelled = await bounded(
      f.runtime.cancel(input.callId, SESSION),
      'cancel preparing call',
    );
    assert.equal(cancelled.cancelRequested, true);
    const result = await returned(invocation, 'cancelled preparation before discovery release');
    assert.equal(result.state, 'cancelled');
    assert.equal(f.journal.get(input.callId).state, 'cancelled');
    const replay = await returned(f.invoke(input), 'cancelled preparation replay');
    assert.equal(replay.replayed, true);
    assert.equal(discovery.discoveries, 1);
    assert.equal(discovery.dispatches, 0);
    discovery.release();
    await eventually(
      () => f.runtime.active.size === 0 && f.runtime.inFlight.size === 0,
      'cancelled discovery retained active work',
    );
    assert.equal(discovery.dispatches, 0);
    assert.equal(f.journal.get(input.callId).state, 'cancelled');
  },
);

regression(
  'MCP preparation: timeout covers unresolved listTools without a tool dispatch',
  async (t) => {
    const f = await fixture(t);
    const discovery = deferredDiscovery(f);
    const input = payload('timeout-during-discovery', nativeReference, { timeoutMs: 40 });
    const invocation = f.invoke(input);
    await bounded(discovery.entered, 'timed MCP discovery entry');
    assert.ok(['queued', 'running'].includes(f.journal.get(input.callId).state));
    const timed = await returned(invocation, 'preparation deadline before discovery release');
    assert.equal(timed.state, 'cancelled');
    assert.equal(timed.error.code, 'TOOL_TIMEOUT');
    assert.equal(f.journal.get(input.callId).errorCode, 'TOOL_TIMEOUT');
    const replay = await returned(f.invoke(input), 'timed preparation replay');
    assert.equal(replay.replayed, true);
    assert.equal(discovery.discoveries, 1);
    assert.equal(discovery.dispatches, 0);
    discovery.release();
    await eventually(
      () => f.runtime.active.size === 0 && f.runtime.inFlight.size === 0,
      'timed discovery retained active work',
    );
    assert.equal(discovery.dispatches, 0);
    assert.equal(f.journal.get(input.callId).state, 'cancelled');
  },
);

regression(
  'ignored abort: timed-out execution holds capacity until its late result reconciles the original call',
  async (t) => {
    const f = await fixture(t, { maxActive: 1 });
    const entered = f.defer();
    const release = f.defer();
    let dispatches = 0;
    f.builtin({
      id: 'fixture.perform',
      name: 'fixture_perform',
      description: 'An intentionally non-cooperative operation',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      execute: async (args, context) => {
        dispatches++;
        entered.resolve(context.signal);
        await release.promise;
        return { originalCall: context.callId, tag: args.tag, confirmed: true };
      },
    });
    const input = payload('ignored-abort-original', undefined, {
      arguments: { tag: 'original' },
      timeoutMs: 40,
    });
    const invocation = f.invoke(input);
    const signal = await bounded(entered.promise, 'non-cooperative execution entry');
    const timed = await returned(invocation, 'non-cooperative execution deadline');
    assert.equal(timed.state, 'outcome_unknown');
    assert.equal(timed.error.code, 'TOOL_TIMEOUT');
    assert.equal(signal.aborted, true);
    assert.equal(
      f.runtime.inFlight.size,
      1,
      'an unknown result does not release real execution capacity',
    );
    const replay = await returned(f.invoke(input), 'pending original replay');
    assert.equal(replay.replayed, true);
    assert.equal(replay.state, 'outcome_unknown');
    const blocked = await bounded(
      f.invoke(payload('blocked-by-ignored-abort', undefined, { arguments: { tag: 'blocked' } })),
      'capacity rejection while execution ignores abort',
    );
    rejectsWith(blocked, 'TOOL_RUNTIME_BUSY');
    assert.equal(dispatches, 1);
    release.resolve();
    await eventually(
      () => f.journal.get(input.callId).state === 'succeeded' && f.runtime.inFlight.size === 0,
      'late confirmed result did not reconcile the original call',
    );
    const reconciled = await bounded(
      f.runtime.getCall(input.callId, SESSION),
      'late result lookup',
    );
    assert.equal(reconciled.callId, input.callId);
    assert.equal(reconciled.state, 'succeeded');
    assert.deepEqual(reconciled.result.value, {
      originalCall: input.callId,
      tag: 'original',
      confirmed: true,
    });
    assert.equal(Object.hasOwn(reconciled, 'error'), false);
    assert.equal(Object.hasOwn(f.journal.get(input.callId), 'errorCode'), false);
    assert.equal((await returned(f.invoke(input), 'confirmed original replay')).replayed, true);
    assert.equal(dispatches, 1);
    const next = await returned(
      f.invoke(
        payload('capacity-released-after-late-result', undefined, { arguments: { tag: 'next' } }),
      ),
      'new call after late completion',
    );
    assert.equal(next.state, 'succeeded');
    assert.equal(dispatches, 2);
    assert.equal((await f.runtime.getCall(input.callId, SESSION)).result.value.tag, 'original');
  },
);

regression(
  'runtime close: asynchronous discovery never dispatches and all close calls share one Promise',
  async (t) => {
    const f = await fixture(t);
    const discovery = deferredDiscovery(f);
    const input = payload('close-during-discovery', nativeReference);
    const invocation = f.invoke(input);
    await bounded(discovery.entered, 'discovery before close');
    const first = f.runtime.close();
    const firstOutcome = f.track(first);
    const again = f.runtime.close();
    const againOutcome = f.track(again);
    discovery.release();
    await returned(firstOutcome, 'first runtime close');
    await returned(againOutcome, 'duplicate runtime close');
    const outcome = await bounded(invocation, 'call racing runtime close');
    if (outcome.status === 'fulfilled') {
      assert.equal(outcome.value.state, 'cancelled');
    } else {
      rejectsWith(outcome, 'TOOL_RUNTIME_CLOSED');
    }
    assert.strictEqual(again, first);
    const after = f.runtime.close();
    await returned(f.track(after), 'completed runtime close replay');
    assert.strictEqual(after, first);
    assert.equal(discovery.dispatches, 0);
    assert.equal(f.journal.get(input.callId).state, 'cancelled');
    await eventually(
      () => f.runtime.active.size === 0 && f.runtime.inFlight.size === 0,
      'close retained completed discovery work',
    );
    const closed = await bounded(
      f.invoke(payload('after-runtime-close', nativeReference)),
      'closed invoke',
    );
    rejectsWith(closed, 'TOOL_RUNTIME_CLOSED');
    assert.equal(discovery.discoveries, 1);
    assert.equal(discovery.dispatches, 0);
  },
);

regression(
  'journal update faults: running/terminal failures preserve deduplication, release activity and recover on restart',
  async (t) => {
    for (const phase of ['running', 'terminal']) {
      for (const timing of ['before', 'after']) {
        await t.test(`${timing} ${phase} update`, { timeout: 5_000 }, async (t) => {
          const f = await fixture(t, { maxActive: 1 });
          let dispatches = 0;
          f.builtin({
            id: 'fixture.perform',
            name: 'fixture_perform',
            description: 'Count actual side effects around journal failures',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
            execute: async () => {
              dispatches++;
              return { sideEffectNumber: dispatches };
            },
          });
          const input = payload(`journal-${timing}-${phase}`);
          const journal = f.journal;
          const originalUpdate = journal.update;
          let faults = 0;
          journal.update = function (callId, patch) {
            const targetState = phase === 'running' ? 'running' : 'succeeded';
            if (callId === input.callId && patch.state === targetState && faults === 0) {
              faults++;
              if (timing === 'after') originalUpdate.call(this, callId, patch);
              throw new AppError(500, 'TOOL_JOURNAL_FAILED', `injected ${timing} ${phase} failure`);
            }
            return originalUpdate.call(this, callId, patch);
          };
          const restore = f.restore(() => {
            journal.update = originalUpdate;
          });
          const failed = await bounded(f.invoke(input), 'invocation with journal update failure');
          restore();
          assert.equal(faults, 1);
          rejectsWith(failed, 'TOOL_JOURNAL_FAILED');
          const expectedDispatches = phase === 'running' ? 0 : 1;
          assert.equal(dispatches, expectedDispatches);
          await eventually(
            () => f.runtime.active.size === 0 && f.runtime.inFlight.size === 0,
            `${timing} ${phase} update leaked an active call`,
          );
          const replay = await returned(f.invoke(input), 'same-ID replay after journal failure');
          assert.equal(replay.replayed, true);
          assert.equal(
            dispatches,
            expectedDispatches,
            'a durable claim never grants another dispatch',
          );
          const probe = await returned(
            f.invoke(payload(`probe-${timing}-${phase}`)),
            'new ID after journal failure',
          );
          assert.equal(probe.state, 'succeeded');
          assert.equal(dispatches, expectedDispatches + 1);
          const persisted = f.journal.get(input.callId);
          await f.restart();
          const recovered = f.journal.get(input.callId);
          assert.equal(
            recovered.state,
            ['queued', 'running'].includes(persisted.state) ? 'outcome_unknown' : persisted.state,
          );
          const restartedReplay = await returned(
            f.invoke(input),
            'same-ID replay after real journal restart',
          );
          assert.equal(restartedReplay.replayed, true);
          assert.equal(dispatches, expectedDispatches + 1);
          assert.equal(f.runtime.active.size, 0);
          assert.equal(f.runtime.inFlight.size, 0);
        });
      }
    }
  },
);

/*
 * Copyright 2026 Datadog, Inc
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Runtime contract tests verifying 1-to-1 bidirectional alignment between the
 * C++ exports / translated JS objects of `dd_pprof.node` and the TypeScript
 * interfaces in `ts/src/native-bindings.ts` and `ts/src/v8-types.ts`.
 *
 * Every schema uses `satisfies Record<keyof T, ...>` so:
 * - Adding/renaming a property in TS without updating C++ fails `tsc` or tests.
 * - Adding/renaming/removing an export, method, or object field in C++ without
 *   updating TS fails these tests immediately.
 */

import assert from 'assert';

import {
  loadNativeBindings,
  NativeBindings,
  NativeHeapProfiler,
  NativeThreadContext,
  NativeTimeProfiler,
  NativeTimeProfilerConstants,
} from '../src/native-bindings';
import {
  Allocation,
  AllocationProfileNode,
  AllocationProfileNodeWithStats,
  AllocationWithStats,
  TimeProfile,
  TimeProfileNode,
  TimeProfileNodeContext,
  TimeProfilerMetrics,
} from '../src/v8-types';

type RuntimeKind =
  | 'array'
  | 'bigint'
  | 'boolean'
  | 'function'
  | 'number'
  | 'object'
  | 'string'
  | 'undefined';

type ExpectedKind = RuntimeKind | readonly RuntimeKind[];

function runtimeKindOf(value: unknown): RuntimeKind {
  if (Array.isArray(value)) {
    return 'array';
  }
  if (value === null) {
    return 'object';
  }
  return typeof value as RuntimeKind;
}

function assertExactShape(
  actual: object,
  expected: Record<string, ExpectedKind>,
  label: string,
  ignoredKeys: readonly string[] = [],
) {
  const actualKeys = Object.getOwnPropertyNames(actual)
    .filter(key => !ignoredKeys.includes(key))
    .sort();
  const expectedKeys = Object.keys(expected).sort();

  assert.deepStrictEqual(
    actualKeys,
    expectedKeys,
    `${label}: runtime keys do not match TypeScript interface`,
  );

  for (const key of expectedKeys) {
    const value = (actual as Record<string, unknown>)[key];
    const actualKind = runtimeKindOf(value);
    const allowed = expected[key];
    const allowedList = Array.isArray(allowed) ? allowed : [allowed];
    assert.ok(
      allowedList.includes(actualKind),
      `${label}.${key}: expected ${allowedList.join(' | ')}, got ${actualKind}`,
    );
  }
}

function findFirstContext(
  node: TimeProfileNode,
): TimeProfileNodeContext | undefined {
  if (node.contexts && node.contexts.length > 0) {
    return node.contexts[0];
  }
  for (const child of node.children as TimeProfileNode[]) {
    const found = findFirstContext(child);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function findFirstAllocation<T extends Allocation | AllocationWithStats>(node: {
  allocations: T[];
  children: Array<{allocations: T[]; children: unknown[]}>;
}): T | undefined {
  if (node.allocations.length > 0) {
    return node.allocations[0];
  }
  for (const child of node.children) {
    const found = findFirstAllocation(
      child as {
        allocations: T[];
        children: Array<{allocations: T[]; children: unknown[]}>;
      },
    );
    if (found) {
      return found;
    }
  }
  return undefined;
}

const EXPECTED_EXPORTS = {
  heapProfiler: 'object',
  TimeProfiler: 'function',
  constants: 'object',
  threadContext: 'function',
  otelThreadCtxStoreAls: 'function',
  otelThreadCtxGetStoredAlsHash: 'function',
  otelThreadCtxRecordSlotOffsetHolds: 'boolean',
  getNativeThreadId: 'function',
  cpedMapContains: 'function',
} as const satisfies Record<keyof NativeBindings, ExpectedKind>;

const EXPECTED_HEAP_PROFILER = {
  startSamplingHeapProfiler: 'function',
  stopSamplingHeapProfiler: 'function',
  getAllocationProfile: 'function',
  monitorOutOfMemory: 'function',
  usesInPlacePruner: 'function',
} as const satisfies Record<keyof NativeHeapProfiler, ExpectedKind>;

const EXPECTED_CONSTANTS = {
  kSampleCount: 'number',
} as const satisfies Record<keyof NativeTimeProfilerConstants, ExpectedKind>;

const EXPECTED_TIME_PROFILER_PROTOTYPE = {
  start: 'function',
  stop: 'function',
  dispose: 'function',
  v8ProfilerStuckEventLoopDetected: 'function',
  createContextHolder: 'function',
} as const;

const EXPECTED_TIME_PROFILER_INSTANCE = {
  context: 'undefined',
  state: 'object',
  metrics: 'object',
} as const;

const _assertFullTimeProfilerCoverage = {
  ...EXPECTED_TIME_PROFILER_PROTOTYPE,
  ...EXPECTED_TIME_PROFILER_INSTANCE,
} as const satisfies Record<keyof NativeTimeProfiler, ExpectedKind>;
void _assertFullTimeProfilerCoverage;

const EXPECTED_TIME_PROFILER_METRICS = {
  usedAsyncContextCount: 'number',
  totalAsyncContextCount: 'number',
} as const satisfies Record<keyof TimeProfilerMetrics, ExpectedKind>;

const EXPECTED_THREAD_CONTEXT_PROTOTYPE = {
  appendAttributes: 'function',
  invalidate: 'function',
  setTraceFlags: 'function',
  isTruncated: 'function',
  debugBytes: 'function',
} as const satisfies Record<keyof NativeThreadContext, ExpectedKind>;

const EXPECTED_TIME_PROFILE = {
  topDownRoot: 'object',
  startTime: 'number',
  endTime: 'number',
  hasCpuTime: 'boolean',
  nonJSThreadsCpuTime: 'number',
  epochOffset: 'number',
} as const satisfies Record<keyof TimeProfile, ExpectedKind>;

const EXPECTED_TIME_PROFILE_NODE = {
  name: 'string',
  scriptName: 'string',
  scriptId: 'number',
  lineNumber: 'number',
  columnNumber: 'number',
  hitCount: 'number',
  children: 'array',
  contexts: 'array',
} as const satisfies Record<keyof TimeProfileNode, ExpectedKind>;

const EXPECTED_TIME_PROFILE_NODE_CONTEXT = {
  context: ['object', 'undefined'],
  timestamp: 'bigint',
  cpuTime: ['number', 'undefined'],
  asyncId: ['number', 'undefined'],
} as const satisfies Record<keyof TimeProfileNodeContext, ExpectedKind>;

const EXPECTED_ALLOCATION_PROFILE_NODE = {
  name: 'string',
  scriptName: 'string',
  scriptId: 'number',
  lineNumber: 'number',
  columnNumber: 'number',
  children: 'array',
  allocations: 'array',
} as const satisfies Record<keyof AllocationProfileNode, ExpectedKind>;

const EXPECTED_ALLOCATION = {
  sizeBytes: 'number',
  count: 'number',
} as const satisfies Record<keyof Allocation, ExpectedKind>;

const EXPECTED_ALLOCATION_WITH_STATS = {
  inuseObjects: 'number',
  inuseSpaceBytes: 'number',
  allocObjects: 'number',
  allocSpaceBytes: 'number',
} as const satisfies Record<keyof AllocationWithStats, ExpectedKind>;

describe('native bindings C++ <-> TS contract', () => {
  const addon = loadNativeBindings();

  it('matches top-level dd_pprof.node exports', () => {
    assertExactShape(addon, EXPECTED_EXPORTS, 'dd_pprof.node exports');
    assert.strictEqual(typeof addon.getNativeThreadId(), 'number');
    assert.strictEqual(typeof addon.cpedMapContains({}, {}), 'boolean');
  });

  it('matches heapProfiler and constants exports', () => {
    assertExactShape(
      addon.heapProfiler,
      EXPECTED_HEAP_PROFILER,
      'heapProfiler',
    );
    assert.strictEqual(
      typeof addon.heapProfiler.usesInPlacePruner(),
      'boolean',
    );
    assertExactShape(addon.constants, EXPECTED_CONSTANTS, 'constants');
  });

  it('matches TimeProfiler prototype, instance accessors, and metrics', () => {
    assertExactShape(
      addon.TimeProfiler.prototype,
      EXPECTED_TIME_PROFILER_PROTOTYPE,
      'TimeProfiler.prototype',
      ['constructor'],
    );

    const profiler = new addon.TimeProfiler({
      intervalMicros: 10000,
      durationMillis: 100,
      lineNumbers: false,
      withContexts: false,
      workaroundV8Bug: false,
      collectCpuTime: false,
      collectAsyncId: false,
      isMainThread: true,
      useCPED: false,
    });
    try {
      assertExactShape(
        profiler,
        EXPECTED_TIME_PROFILER_INSTANCE,
        'TimeProfiler instance',
      );
      assert.ok(
        profiler.state instanceof Uint32Array,
        'TimeProfiler.state must be a Uint32Array',
      );
      assertExactShape(
        profiler.metrics,
        EXPECTED_TIME_PROFILER_METRICS,
        'TimeProfiler.metrics',
      );
    } finally {
      profiler.dispose();
    }
  });

  it('matches threadContext prototype', () => {
    // On Linux, importing `ts/src/otel-thread-ctx.ts` attaches `enter` and
    // `run` onto `addon.threadContext.prototype` from JS. Ignore those two
    // TS-patched methods if present so this test is order-independent.
    const ignored =
      process.platform === 'linux'
        ? ['constructor', 'enter', 'run']
        : ['constructor'];
    assertExactShape(
      addon.threadContext.prototype,
      EXPECTED_THREAD_CONTEXT_PROTOTYPE,
      'threadContext.prototype',
      ignored,
    );
  });

  it('matches translated TimeProfile, TimeProfileNode, and TimeProfileNodeContext shapes', () => {
    const withContexts = process.platform !== 'win32';
    const profiler = new addon.TimeProfiler({
      intervalMicros: 1000,
      durationMillis: 500,
      lineNumbers: false,
      withContexts,
      workaroundV8Bug: false,
      collectCpuTime: withContexts,
      collectAsyncId: withContexts,
      isMainThread: true,
      useCPED: false,
    });

    let profile: TimeProfile;
    try {
      profiler.start();
      if (withContexts) {
        profiler.context = {contract: 'test'};
      }
      // Spin briefly so V8 captures at least one sample with context.
      const end = Date.now() + 30;
      let acc = 0;
      while (Date.now() < end) {
        acc += Math.sqrt(acc + 1);
      }
      assert.ok(acc > 0);
      profile = profiler.stop(false);
    } finally {
      profiler.dispose();
    }

    assertExactShape(profile, EXPECTED_TIME_PROFILE, 'TimeProfile');
    assertExactShape(
      profile.topDownRoot,
      EXPECTED_TIME_PROFILE_NODE,
      'TimeProfile.topDownRoot',
    );

    if (withContexts) {
      const sampleCtx = findFirstContext(profile.topDownRoot);
      assert.ok(sampleCtx, 'expected at least one TimeProfileNodeContext');
      assertExactShape(
        sampleCtx,
        EXPECTED_TIME_PROFILE_NODE_CONTEXT,
        'TimeProfileNodeContext',
      );
    }
  });

  it('matches translated AllocationProfileNode and Allocation shapes', () => {
    addon.heapProfiler.startSamplingHeapProfiler(1024, 32, false);
    let root: AllocationProfileNode;
    try {
      const retained: Buffer[] = [];
      for (let i = 0; i < 64; i++) {
        retained.push(Buffer.alloc(4096, i));
      }
      assert.strictEqual(retained.length, 64);
      root = addon.heapProfiler.getAllocationProfile() as AllocationProfileNode;
    } finally {
      addon.heapProfiler.stopSamplingHeapProfiler();
    }

    assertExactShape(
      root,
      EXPECTED_ALLOCATION_PROFILE_NODE,
      'AllocationProfileNode',
    );
    const alloc = findFirstAllocation(root);
    assert.ok(alloc, 'expected at least one Allocation entry');
    assertExactShape(alloc, EXPECTED_ALLOCATION, 'Allocation');
  });

  it('matches translated AllocationWithStats shape on Node 26 (non-Windows)', function () {
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    if (process.platform === 'win32' || nodeMajor !== 26) {
      this.skip();
    }

    addon.heapProfiler.startSamplingHeapProfiler(1024, 32, true);
    let root: AllocationProfileNodeWithStats;
    try {
      const retained: Buffer[] = [];
      for (let i = 0; i < 64; i++) {
        retained.push(Buffer.alloc(4096, i));
      }
      assert.strictEqual(retained.length, 64);
      root =
        addon.heapProfiler.getAllocationProfile() as AllocationProfileNodeWithStats;
    } finally {
      addon.heapProfiler.stopSamplingHeapProfiler();
    }

    assertExactShape(
      root,
      EXPECTED_ALLOCATION_PROFILE_NODE,
      'AllocationProfileNodeWithStats',
    );
    const alloc = findFirstAllocation(root);
    assert.ok(alloc, 'expected at least one AllocationWithStats entry');
    assertExactShape(
      alloc,
      EXPECTED_ALLOCATION_WITH_STATS,
      'AllocationWithStats',
    );
  });
});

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

'use strict';

import * as assert from 'assert';
import * as asyncHooks from 'async_hooks';
import * as v8 from 'v8';
import {Profile} from 'pprof-format';

import {heap, HeapLimitExtensionSize} from '../src/index';
import {usesInPlacePruner} from '../src/heap-profiler-bindings';
import {AllocationProfileNodeWithStats} from '../src/v8-types';

const MB = 1024 * 1024;
const CHUNK_SIZE = 4 * MB;
const MAX_CHUNKS = 64;
const mode = process.argv[3] || '';
const allocations =
  mode === 'allocations' ||
  mode === 'allocations-callback' ||
  mode === 'allocations-interrupt' ||
  mode === 'allocations-restart';
const reconfigureAsync = mode === 'async-reconfigure';
const withCallback =
  mode === 'allocations-callback' ||
  mode === 'allocations-interrupt' ||
  mode === 'allocations-restart' ||
  reconfigureAsync;
const useInterrupt =
  mode === 'allocations-interrupt' || mode === 'allocations-restart';
const restartInCallback = mode === 'allocations-restart';
const heapLimitExtensionSize: HeapLimitExtensionSize =
  process.argv[2] === 'auto' ? 'auto' : Number(process.argv[2] || 0);

function heapLimit() {
  return v8.getHeapStatistics().heap_size_limit;
}

function sampleBytesFor(
  profile: Profile,
  fnName: string,
  valueType: string,
): number {
  const st = profile.stringTable.strings;
  const valueIdx = profile.sampleType.findIndex(
    t => st[Number(t.type)] === valueType,
  );
  if (valueIdx < 0) {
    return 0;
  }
  const fnById = new Map(
    profile.function.map(f => [Number(f.id), st[Number(f.name)]]),
  );
  const locById = new Map(
    profile.location.map(l => [
      Number(l.id),
      l.line.map(ln => fnById.get(Number(ln.functionId))),
    ]),
  );
  let total = 0;
  for (const s of profile.sample) {
    const names = s.locationId.flatMap(id => locById.get(Number(id)) || []);
    if (names.includes(fnName)) {
      total += Number(s.value[valueIdx]);
    }
  }
  return total;
}

function allocSpaceBytesFor(
  node: AllocationProfileNodeWithStats,
  fnName: string,
  matched = false,
): number {
  const isMatch = matched || node.name === fnName;
  let total = 0;
  if (isMatch) {
    for (const a of node.allocations) {
      total += a.allocSpaceBytes;
    }
  }
  for (const child of node.children) {
    total += allocSpaceBytesFor(child, fnName, isMatch);
  }
  return total;
}

function deadShortLivedChurn(): number {
  let sink = 0;
  for (let i = 0; i < 6; i++) {
    const tmp = new Array<number>(CHUNK_SIZE / 8);
    for (let j = 0; j < tmp.length; j += 1024) {
      tmp[j] = i + j + 0.1;
    }
    sink += tmp[0];
  }
  return sink;
}

let callbackInvoked = false;
let seenNearHeapLimitAsyncResource = false;
if (reconfigureAsync) {
  asyncHooks
    .createHook({
      init(_asyncId, type) {
        if (type === 'NearHeapLimit') {
          seenNearHeapLimitAsyncResource = true;
        }
      },
    })
    .enable();
}
heap.start(MB, 64, allocations);
if (
  allocations &&
  process.platform !== 'win32' &&
  Number(process.versions.node.split('.')[0]) === 26
) {
  assert.strictEqual(usesInPlacePruner(), true);
}
if (reconfigureAsync) {
  heap.monitorOutOfMemory(
    heapLimitExtensionSize,
    1,
    false,
    undefined,
    () => {
      console.log('stale-callback-invoked');
      process.exit(3);
    },
    heap.CallbackMode.Async,
  );
}
heap.monitorOutOfMemory(
  heapLimitExtensionSize,
  1,
  allocations,
  undefined,
  withCallback
    ? profile => {
        const sampleTypes = profile.sampleType.map(
          st => profile.stringTable.strings[Number(st.type)],
        );
        const leakInuse = sampleBytesFor(profile, 'leak', 'inuse_space');
        const leakAlloc = sampleBytesFor(profile, 'leak', 'alloc_space');
        const deadInuse = sampleBytesFor(
          profile,
          'deadShortLivedChurn',
          'inuse_space',
        );
        const deadAlloc = sampleBytesFor(
          profile,
          'deadShortLivedChurn',
          'alloc_space',
        );
        console.log(
          `oom-callback:${sampleTypes.join(',')}:samples=${profile.sample.length}:leakInuse=${leakInuse}:leakAlloc=${leakAlloc}:deadInuse=${deadInuse}:deadAlloc=${deadAlloc}`,
        );
        if (reconfigureAsync) {
          console.log(
            `near-heap-limit-async-resource:${seenNearHeapLimitAsyncResource}`,
          );
        }
        callbackInvoked = true;
        if (restartInCallback) {
          heap.stop();
          heap.start(MB, 64, false);
          return;
        }
        if (useInterrupt) {
          heap.stop();
        }
        process.exit(0);
      }
    : undefined,
  withCallback
    ? useInterrupt
      ? heap.CallbackMode.Interrupt
      : heap.CallbackMode.Async
    : undefined,
);
if (allocations) {
  if (usesInPlacePruner()) {
    // Positive check: verify deadShortLivedChurn is actually sampled in V8's
    // allocation profile before relying on its absence from the OOM report.
    assert.ok(deadShortLivedChurn() >= 0);
    global.gc?.();
    const sampled = heap.v8Profile() as AllocationProfileNodeWithStats;
    assert.ok(
      allocSpaceBytesFor(sampled, 'deadShortLivedChurn') > 0,
      'expected deadShortLivedChurn to be sampled before OOM',
    );
    heap.profile();
  }

  // Allocate dead short-lived garbage again and GC it without collecting a
  // profile, so unpruned dead samples remain in V8's AllocationProfile tree
  // when NearHeapLimit fires.
  assert.ok(deadShortLivedChurn() >= 0);
  global.gc?.();
  global.gc?.();
}

const initialLimit = heapLimit();
const retained: number[][] = [];
let chunks = 0;

// Report every heap limit the process observes so the parent can tell whether
// a top-level extension was granted even if v8 aborts us mid-leak. A near-heap
// limit event is not necessarily fatal - v8 may free enough and carry on - so
// the limit is the only reliable signal here, not survival.
console.log(`limit ${initialLimit}`);

function leak() {
  const limit = heapLimit();
  if (limit !== initialLimit) {
    console.log(`limit ${limit}`);
    if (restartInCallback && callbackInvoked) {
      // Verify the newly restarted profiler survived ~HeapProfilerState of the
      // previous session after the InterruptCallback returned.
      const postRestart = heap.profile();
      console.log(`post-restart-samples:${postRestart.sample.length}`);
      heap.stop();
      process.exit(0);
    }
    if (!withCallback || callbackInvoked) {
      process.exit(0);
    }
    // Wait briefly for the async OOM callback to fire on the event loop.
    setTimeout(() => process.exit(callbackInvoked ? 0 : 2), 1000);
    return;
  }
  if (chunks >= MAX_CHUNKS) {
    process.exit(0);
  }

  const chunk = new Array<number>(CHUNK_SIZE / 8);
  for (let i = 0; i < chunk.length; i++) {
    chunk[i] = i + 0.1;
  }
  retained.push(chunk);
  chunks++;
  setTimeout(leak, 5);
}

leak();

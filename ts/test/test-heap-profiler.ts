/**
 * Copyright 2017 Google Inc. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {once} from 'node:events';

import * as sinon from 'sinon';

import * as heapProfiler from '../src/heap-profiler';
import * as v8HeapProfiler from '../src/heap-profiler-bindings';
import {
  AllocationProfileNode,
  AllocationProfileNodeWithStats,
  LabelSet,
} from '../src/v8-types';
import {collectCaptured} from './normalized-profile';
import {execFileSync, fork} from 'child_process';
import path from 'path';
import fs from 'fs';

import {
  heapProfileExcludePath,
  heapProfileIncludePath,
  heapProfileWithExternal,
  v8HeapProfile,
  v8HeapWithPathProfile,
  heapProfileIncludePathWithLabels,
} from './profiles-for-tests';

const copy = require('deep-copy');
const assert = require('assert');

function withAllocationStats(
  node: AllocationProfileNode,
): AllocationProfileNodeWithStats {
  return {
    ...node,
    allocations: node.allocations.map(alloc => ({
      inuseObjects: alloc.count,
      inuseSpaceBytes: alloc.sizeBytes * alloc.count,
      allocObjects: alloc.count,
      allocSpaceBytes: alloc.sizeBytes * alloc.count,
    })),
    children: node.children.map(withAllocationStats),
  };
}

const v8AllocationProfile: AllocationProfileNodeWithStats = {
  name: '(root)',
  scriptName: '(root)',
  scriptId: 0,
  lineNumber: 0,
  columnNumber: 0,
  allocations: [],
  children: [
    {
      name: 'allocatingFunction',
      scriptName: 'script1',
      scriptId: 1,
      lineNumber: 1,
      columnNumber: 1,
      allocations: [
        {
          inuseObjects: 4,
          inuseSpaceBytes: 400,
          allocObjects: 10,
          allocSpaceBytes: 1000,
        },
      ],
      children: [],
    },
  ],
};

describe('HeapProfiler', () => {
  let startStub: sinon.SinonStub<[number, number, boolean?], void>;
  let stopStub: sinon.SinonStub<[], void>;
  let usesInPlacePrunerStub: sinon.SinonStub<[], boolean>;
  let profileStub: sinon.SinonStub<
    [],
    AllocationProfileNode | AllocationProfileNodeWithStats
  >;
  let dateStub: sinon.SinonStub<[], number>;
  let memoryUsageStub: sinon.SinonStub<[], NodeJS.MemoryUsage>;
  beforeEach(() => {
    startStub = sinon.stub(v8HeapProfiler, 'startSamplingHeapProfiler');
    stopStub = sinon.stub(v8HeapProfiler, 'stopSamplingHeapProfiler');
    usesInPlacePrunerStub = sinon
      .stub(v8HeapProfiler, 'usesInPlacePruner')
      .returns(true);
    dateStub = sinon.stub(Date, 'now').returns(0);
  });

  afterEach(() => {
    heapProfiler.stop();
    startStub.restore();
    stopStub.restore();
    usesInPlacePrunerStub.restore();
    profileStub?.restore();
    dateStub.restore();
    memoryUsageStub?.restore();
  });
  describe('profile', () => {
    it('should return a profile equal to the expected profile when external memory is allocated', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 1024,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      const stackDepth = 32;
      heapProfiler.start(intervalBytes, stackDepth);
      const profile = heapProfiler.profile();
      assert.deepEqual(heapProfileWithExternal, profile);
    });

    it('should capture a profile matching the serialized one', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 1024,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      heapProfiler.start(intervalBytes, 32);
      const normalized = await collectCaptured(heapProfiler.capture());
      assert.strictEqual(normalized.period, intervalBytes);
      assert.strictEqual(
        normalized.samples.length,
        heapProfileWithExternal.sample.length,
      );
      assert.ok(normalized.frames.some(f => f.name === '(external)'));
    });

    it('should capture a profile to visit later', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 1024,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      heapProfiler.start(intervalBytes, 32);
      const captured = heapProfiler.capture();
      // The profile, with external memory, is the one at the capture
      sinon.assert.calledOnce(profileStub);
      memoryUsageStub.returns({
        external: 4096,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const visit = async () => {
        const values: number[][] = [];
        let period = 0;
        let frames = 0;
        const result = await captured.visit({
          metadata: metadata => {
            period = metadata.period;
          },
          frame: () => frames++,
          stack: () => 0,
          sample: sample => {
            values.push(sample.values);
          },
        });
        assert.deepStrictEqual(result, {hasMissingMapFiles: false});
        assert.strictEqual(period, intervalBytes);
        assert.ok(frames > 0);
        return values;
      };
      const expected = heapProfileWithExternal.sample.map(s => s.value);
      assert.deepStrictEqual(await visit(), expected);
      // Visiting doesn't change the profile
      assert.deepStrictEqual(await visit(), expected);
      sinon.assert.calledOnce(profileStub);
    });

    it('should return a profile equal to the expected profile when including all samples', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapWithPathProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 0,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      const stackDepth = 32;
      heapProfiler.start(intervalBytes, stackDepth);
      const profile = heapProfiler.profile();
      assert.deepEqual(heapProfileIncludePath, profile);
    });

    it('should return a profile equal to the expected profile when excluding profiler samples', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapWithPathProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 0,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      const stackDepth = 32;
      heapProfiler.start(intervalBytes, stackDepth);
      const profile = heapProfiler.profile('@google-cloud/profiler');
      assert.deepEqual(heapProfileExcludePath, profile);
    });

    it('should return a profile equal to the expected profile when adding labels', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapWithPathProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 0,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      const stackDepth = 32;
      heapProfiler.start(intervalBytes, stackDepth);
      const labels: LabelSet = {baz: 'bar'};
      const profile = heapProfiler.profile(undefined, undefined, () => {
        return labels;
      });
      assert.deepEqual(heapProfileIncludePathWithLabels, profile);
    });

    it('should prune in native without restarting from JS even when processing throws', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8AllocationProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 0,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      heapProfiler.start(1024 * 512, 32, true);
      startStub.resetHistory();
      assert.throws(
        () =>
          heapProfiler.profile(undefined, undefined, () => {
            throw new Error('boom');
          }),
        /boom/,
      );
      sinon.assert.calledOnce(profileStub);
      sinon.assert.notCalled(stopStub);
      sinon.assert.notCalled(startStub);
    });

    it('should use allocation profile mode when allocations is passed', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8AllocationProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 0,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      const stackDepth = 32;
      heapProfiler.start(intervalBytes, stackDepth, true);
      const profile = heapProfiler.profile();
      const sampleTypeNames = profile.sampleType.map(
        sampleType => profile.stringTable.strings[Number(sampleType.type)],
      );
      assert.deepEqual(sampleTypeNames, [
        'inuse_objects',
        'alloc_objects',
        'inuse_space',
        'alloc_space',
      ]);
      assert.deepEqual(profile.sample[0].value, [4, 10, 400, 1000]);
      assert.equal(profileStub.calledOnce, true);
      assert.equal(profileStub.firstCall.args.length, 0);
    });

    it('should preserve allocation stats for external memory in allocation mode', async () => {
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(withAllocationStats(copy(v8HeapProfile)));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 1024,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const intervalBytes = 1024 * 512;
      const stackDepth = 32;
      heapProfiler.start(intervalBytes, stackDepth, true);
      const profile = heapProfiler.profile();
      const externalSample = profile.sample.find(
        sample => sample.value[2] === 1024,
      );
      if (!externalSample) {
        throw new Error('expected (external) sample with inuse=1024');
      }
      assert.strictEqual(externalSample.value[0], 1);
      assert.strictEqual(externalSample.value[1], 0);
      assert.strictEqual(externalSample.value[3], 0);
    });

    it('should fall back to live-only mode when in-place pruner is inactive at start', async () => {
      usesInPlacePrunerStub.returns(false);
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 0,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      heapProfiler.start(1024 * 512, 32, true);
      const profile = heapProfiler.profile();
      const sampleTypeNames = profile.sampleType.map(
        sampleType => profile.stringTable.strings[Number(sampleType.type)],
      );
      assert.deepEqual(sampleTypeNames, ['inuse_objects', 'inuse_space']);
    });

    it('should downgrade to live-only mode when native pruner downgrades during collection', async () => {
      let prunerActive = true;
      usesInPlacePrunerStub.callsFake(() => prunerActive);
      profileStub = sinon.stub(v8HeapProfiler, 'getAllocationProfile');
      profileStub.onFirstCall().callsFake(() => {
        prunerActive = false;
        return copy(v8AllocationProfile);
      });
      profileStub.onSecondCall().returns(copy(v8HeapProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 0,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      heapProfiler.start(1024 * 512, 32, true);
      const first = heapProfiler.profile();
      assert.strictEqual(first.sampleType.length, 4);

      const second = heapProfiler.profile();
      const sampleTypeNames = second.sampleType.map(
        sampleType => second.stringTable.strings[Number(sampleType.type)],
      );
      assert.deepEqual(sampleTypeNames, ['inuse_objects', 'inuse_space']);
    });

    it('should capture allocation profiles with external stats and handle runtime downgrade', async () => {
      let prunerActive = true;
      usesInPlacePrunerStub.callsFake(() => prunerActive);
      profileStub = sinon.stub(v8HeapProfiler, 'getAllocationProfile');
      profileStub.onFirstCall().callsFake(() => {
        prunerActive = false;
        return copy(v8AllocationProfile);
      });
      profileStub.onSecondCall().returns(copy(v8HeapProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 1024,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      heapProfiler.start(1024 * 512, 32, true);

      const firstCaptured = heapProfiler.capture();
      const firstVisit = await collectCaptured(firstCaptured);
      assert.deepStrictEqual(
        firstVisit.sampleTypes.map(t => t.type),
        ['inuse_objects', 'alloc_objects', 'inuse_space', 'alloc_space'],
      );
      assert.ok(firstVisit.frames.some(f => f.name === '(external)'));
      assert.ok(
        firstVisit.samples.some(
          s =>
            s.values[0] === 1 &&
            s.values[1] === 0 &&
            s.values[2] === 1024 &&
            s.values[3] === 0,
        ),
      );
      assert.ok(
        firstVisit.samples.some(
          s =>
            s.values[0] === 4 &&
            s.values[1] === 10 &&
            s.values[2] === 400 &&
            s.values[3] === 1000,
        ),
      );

      // Second capture sees the downgrade to live-only mode.
      const secondCaptured = heapProfiler.capture();
      const secondVisit = await collectCaptured(secondCaptured);
      assert.deepStrictEqual(
        secondVisit.sampleTypes.map(t => t.type),
        ['inuse_objects', 'inuse_space'],
      );

      // Re-visiting first capture after stop still produces identical allocation stats.
      heapProfiler.stop();
      assert.deepStrictEqual(
        (await collectCaptured(firstCaptured)).samples.map(s => s.values),
        firstVisit.samples.map(s => s.values),
      );
    });

    it('should sync allocation mode across direct v8Profile and convertProfile on downgrade', () => {
      let prunerActive = true;
      usesInPlacePrunerStub.callsFake(() => prunerActive);
      profileStub = sinon.stub(v8HeapProfiler, 'getAllocationProfile');
      profileStub.onFirstCall().callsFake(() => {
        prunerActive = false;
        return copy(v8AllocationProfile);
      });
      profileStub.onSecondCall().returns(copy(v8HeapProfile));
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 1024,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      heapProfiler.start(1024 * 512, 32, true);

      // First v8Profile() returns allocation stats while Prune() downgrades.
      const raw1 = heapProfiler.v8Profile();
      const converted1 = heapProfiler.convertProfile(raw1);
      assert.deepStrictEqual(
        converted1.sampleType.map(
          st => converted1.stringTable.strings[Number(st.type)],
        ),
        ['inuse_objects', 'alloc_objects', 'inuse_space', 'alloc_space'],
      );
      assert.ok(
        converted1.sample.some(
          s =>
            s.value[0] === 4 &&
            s.value[1] === 10 &&
            s.value[2] === 400 &&
            s.value[3] === 1000,
        ),
      );
      assert.ok(
        converted1.sample.some(
          s =>
            s.value[0] === 1 &&
            s.value[1] === 0 &&
            s.value[2] === 1024 &&
            s.value[3] === 0,
        ),
      );

      // After downgrade, subsequent v8Profile()+convertProfile() use live-only mode.
      const raw2 = heapProfiler.v8Profile();
      const converted2 = heapProfiler.convertProfile(raw2);
      assert.deepStrictEqual(
        converted2.sampleType.map(
          st => converted2.stringTable.strings[Number(st.type)],
        ),
        ['inuse_objects', 'inuse_space'],
      );
    });

    it('should handle convertProfile on empty trees and mismatched root shapes with external memory', () => {
      memoryUsageStub = sinon.stub(process, 'memoryUsage').returns({
        external: 1024,
        rss: 2048,
        heapTotal: 4096,
        heapUsed: 2048,
        arrayBuffers: 512,
      });
      const emptyTree: AllocationProfileNode = {
        name: '(root)',
        scriptName: '(root)',
        scriptId: 0,
        lineNumber: 0,
        columnNumber: 0,
        allocations: [],
        children: [
          {
            name: 'emptyChild',
            scriptName: 'script1',
            scriptId: 1,
            lineNumber: 1,
            columnNumber: 1,
            allocations: [],
            children: [],
          },
        ],
      };

      // startedWithAllocations === true: empty tree falls back to 4-column mode.
      heapProfiler.start(1024 * 512, 32, true);
      const allocEmpty = heapProfiler.convertProfile(copy(emptyTree));
      assert.deepStrictEqual(
        allocEmpty.sampleType.map(
          st => allocEmpty.stringTable.strings[Number(st.type)],
        ),
        ['inuse_objects', 'alloc_objects', 'inuse_space', 'alloc_space'],
      );
      assert.deepStrictEqual(allocEmpty.sample[0].value, [1, 0, 1024, 0]);

      // Live-only tree passed while startedWithAllocations === true: hasAllocationStats === false wins.
      const liveInAllocMode = heapProfiler.convertProfile(copy(v8HeapProfile));
      assert.deepStrictEqual(
        liveInAllocMode.sampleType.map(
          st => liveInAllocMode.stringTable.strings[Number(st.type)],
        ),
        ['inuse_objects', 'inuse_space'],
      );

      // collectProfile() race: getAllocationProfile returns a live-only tree while allocation mode is active.
      profileStub = sinon
        .stub(v8HeapProfiler, 'getAllocationProfile')
        .returns(copy(v8HeapProfile));
      const raceProfile = heapProfiler.profile();
      assert.deepStrictEqual(
        raceProfile.sampleType.map(
          st => raceProfile.stringTable.strings[Number(st.type)],
        ),
        ['inuse_objects', 'inuse_space'],
      );
      heapProfiler.stop();

      // startedWithAllocations === false: empty tree uses 2-column live-only mode.
      heapProfiler.start(1024 * 512, 32, false);
      const liveEmpty = heapProfiler.convertProfile(copy(emptyTree));
      assert.deepStrictEqual(
        liveEmpty.sampleType.map(
          st => liveEmpty.stringTable.strings[Number(st.type)],
        ),
        ['inuse_objects', 'inuse_space'],
      );
      assert.deepStrictEqual(liveEmpty.sample[0].value, [1, 1024]);
    });

    it('should throw error when not started', () => {
      assert.throws(
        () => {
          heapProfiler.profile();
        },
        (err: Error) => {
          return err.message === 'Heap profiler is not enabled.';
        },
      );
    });

    it('should throw error when started then stopped', () => {
      const intervalBytes = 1024 * 512;
      const stackDepth = 32;
      heapProfiler.start(intervalBytes, stackDepth);
      heapProfiler.stop();
      assert.throws(
        () => {
          heapProfiler.profile();
        },
        (err: Error) => {
          return err.message === 'Heap profiler is not enabled.';
        },
      );
    });
  });

  describe('start', () => {
    it('should call startSamplingHeapProfiler', () => {
      const intervalBytes1 = 1024 * 512;
      const stackDepth1 = 32;
      heapProfiler.start(intervalBytes1, stackDepth1);
      assert.ok(
        startStub.calledWith(intervalBytes1, stackDepth1, false),
        'expected startSamplingHeapProfiler to be called',
      );
    });
    it('should pass allocations to startSamplingHeapProfiler', () => {
      const intervalBytes1 = 1024 * 512;
      const stackDepth1 = 32;
      heapProfiler.start(intervalBytes1, stackDepth1, true);
      assert.ok(
        startStub.calledWith(intervalBytes1, stackDepth1, true),
        'expected startSamplingHeapProfiler to be called with allocations',
      );
    });
    it('should throw error when enabled and started with different parameters', () => {
      const intervalBytes1 = 1024 * 512;
      const stackDepth1 = 32;
      heapProfiler.start(intervalBytes1, stackDepth1);
      assert.ok(
        startStub.calledWith(intervalBytes1, stackDepth1, false),
        'expected startSamplingHeapProfiler to be called',
      );
      startStub.resetHistory();
      const intervalBytes2 = 1024 * 128;
      const stackDepth2 = 64;
      try {
        heapProfiler.start(intervalBytes2, stackDepth2);
      } catch (e) {
        assert.strictEqual(
          (e as Error).message,
          'Heap profiler is already started  with intervalBytes 524288 and' +
            ' stackDepth 64',
        );
      }
      assert.ok(
        !startStub.called,
        'expected startSamplingHeapProfiler not to be called second time',
      );
    });
  });

  describe('stop', () => {
    it('should not call stopSamplingHeapProfiler if profiler not started', () => {
      heapProfiler.stop();
      assert.ok(!stopStub.called, 'stop() should have been no-op.');
    });
    it('should call stopSamplingHeapProfiler if profiler started', () => {
      heapProfiler.start(1024 * 512, 32);
      heapProfiler.stop();
      assert.ok(
        stopStub.called,
        'expected stopSamplingHeapProfiler to be called',
      );
    });
  });
});

it('should collect allocation profiles without forcing GC', function () {
  this.timeout(30000);
  if (Number(process.versions.node.split('.')[0]) < 26) this.skip();

  const output = execFileSync(
    process.execPath,
    [
      '--trace-gc',
      '-e',
      `
      const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
      heap.start(512 * 1024, 64, true);
      global.retained = Array.from({length: 200000}, (_, i) => ({i}));
      console.time('10 allocation profiles');
      for (let i = 0; i < 10; i++) heap.profile();
      console.timeEnd('10 allocation profiles');
      heap.stop();
    `,
    ],
    {encoding: 'utf8', timeout: 25000},
  );
  console.log(output.trim());
  assert.doesNotMatch(output, /sampling profiler/);
});

// Under the ASAN CI job, `node -e` child processes inherit LD_PRELOAD=libasan
// and run LeakSanitizer on exit, which trips a 32-byte leak inside Node's own
// ContextifyScript::New on Node 25. Keep ASAN enabled in the child while
// disabling LSAN leak detection at exit.
const CHILD_EXEC_OPTIONS = {
  encoding: 'utf8' as const,
  timeout: 25000,
  env: {...process.env, LSAN_OPTIONS: 'detect_leaks=0'},
};

it('should preserve live objects across allocation profiles without double-counting allocations', function () {
  this.timeout(30000);
  const major = Number(process.versions.node.split('.')[0]);
  if (process.platform === 'win32' || major !== 26) {
    this.skip();
  }

  execFileSync(
    process.execPath,
    [
      '--expose-gc',
      '-e',
      `
      const assert = require('assert');
      const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
      const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});

      let sink;
      function buildRetainedCache() {
        const chunks = [];
        for (let i = 0; i < 256; i++) chunks.push(new Array(16384).fill(i));
        return chunks;
      }
      function statsFor(profile, fnName) {
        const st = profile.stringTable.strings;
        const fnById = new Map(profile.function.map(f => [Number(f.id), st[Number(f.name)]]));
        const locById = new Map(profile.location.map(l => [Number(l.id), l.line.map(ln => fnById.get(Number(ln.functionId)))]));
        let inuse = 0, alloc = 0, totalAlloc = 0;
        for (const s of profile.sample) {
          const names = s.locationId.flatMap(id => locById.get(Number(id)) || []);
          if (names.includes('(external)')) continue;
          totalAlloc += Number(s.value[3]);
          if (names.includes(fnName)) {
            inuse += Number(s.value[2]);
            alloc += Number(s.value[3]);
          }
        }
        return {inuse, alloc, totalAlloc};
      }

      heap.start(256 * 1024, 64, true);
      assert.strictEqual(bindings.usesInPlacePruner(), true);

      let cache = buildRetainedCache();
      global.gc();
      const first = statsFor(heap.profile(), 'buildRetainedCache');
      assert(first.inuse > 16e6, 'expected retained cache on first profile: ' + first.inuse);
      assert(first.alloc > 16e6, 'expected retained cache allocs on first profile: ' + first.alloc);

      for (let i = 0; i < 5; i++) {
        for (let j = 0; j < 64; j++) sink = new Array(16384).fill(i + j);
        global.gc();
        const next = statsFor(heap.profile(), 'buildRetainedCache');
        assert.strictEqual(next.inuse, first.inuse, 'retained cache must stay tracked across uploads');
        assert.strictEqual(next.alloc, 0, 'retained cache must not be double-counted in alloc_space');
        assert(next.totalAlloc > 2e6, 'new churn allocations must still be reported');
      }

      cache = null;
      global.gc();
      global.gc();
      const afterRelease = statsFor(heap.profile(), 'buildRetainedCache');
      assert.strictEqual(afterRelease.inuse, 0, 'released cache must drop to 0 after GC');
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      heap.stop();
    `,
    ],
    CHILD_EXEC_OPTIONS,
  );
});

it('should not leak dead samples when initial collections contain only dead samples', function () {
  this.timeout(30000);
  const major = Number(process.versions.node.split('.')[0]);
  if (process.platform === 'win32' || major !== 26) {
    this.skip();
  }

  execFileSync(
    process.execPath,
    [
      '--expose-gc',
      '-e',
      `
      const assert = require('assert');
      const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
      const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});

      const countDeadWinNodes = root => {
        let count = root.name.startsWith('deadWin_') ? 1 : 0;
        for (const c of root.children) count += countDeadWinNodes(c);
        return count;
      };

      const hasFnName = (prof, prefix) =>
        prof.function.some(f =>
          prof.stringTable.strings[Number(f.name)].startsWith(prefix),
        );

      heap.start(2 * 1024 * 1024, 64, true);
      let sawDeadWin = 0;
      for (let w = 0; w < 12; w++) {
        const fn = new Function(
          'return function deadWin_' + w + '() {' +
            'let s = 0;' +
            'for (let j = 0; j < 20; j++) s += new Array(128 * 1024).fill(j)[0];' +
            'return s;' +
          '}();'
        );
        fn();
        global.gc();
        global.gc();
        const prof = heap.profile();
        if (hasFnName(prof, 'deadWin_' + w)) sawDeadWin++;
        // After profile(), any previous dead-only window must have been flushed
        // rather than accumulating across collections.
        assert(
          countDeadWinNodes(heap.v8Profile()) <= 1,
          'dead-only collections accumulated deadWin nodes at window ' + w,
        );
      }
      assert(sawDeadWin >= 6, 'expected deadWin_ functions to be sampled, saw ' + sawDeadWin);

      // Once a live object is sampled, OnWeakCallback resolves and continuous
      // in-place pruning stays active without losing live objects.
      function buildLaterCache() {
        const out = [];
        for (let i = 0; i < 16; i++) out.push(new Array(256 * 1024).fill(i));
        return out;
      }
      const cache = buildLaterCache();
      global.gc();
      const p1 = heap.profile();
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      const p2 = heap.profile();
      const inuseOf = (prof, fnName) => {
        const st = prof.stringTable.strings;
        const fnById = new Map(prof.function.map(f => [Number(f.id), st[Number(f.name)]]));
        const locById = new Map(prof.location.map(l => [Number(l.id), l.line.map(ln => fnById.get(Number(ln.functionId)))]));
        let inuse = 0;
        for (const s of prof.sample) {
          const names = s.locationId.flatMap(id => locById.get(Number(id)) || []);
          if (names.includes(fnName)) inuse += Number(s.value[2]);
        }
        return inuse;
      };
      assert(inuseOf(p1, 'buildLaterCache') > 4e6);
      assert.strictEqual(inuseOf(p2, 'buildLaterCache'), inuseOf(p1, 'buildLaterCache'));
      assert(cache.length > 0);
      heap.stop();
    `,
    ],
    CHILD_EXEC_OPTIONS,
  );
});

it('should detect external sampler replacement and downgrade cleanly to live-only mode', function () {
  this.timeout(30000);
  const major = Number(process.versions.node.split('.')[0]);
  if (process.platform === 'win32' || major !== 26) {
    this.skip();
  }

  execFileSync(
    process.execPath,
    [
      '--expose-gc',
      '-e',
      `
      const assert = require('assert');
      const inspector = require('inspector');
      const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
      const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});

      const statsFor = (prof, fnName) => {
        const st = prof.stringTable.strings;
        const fnById = new Map(prof.function.map(f => [Number(f.id), st[Number(f.name)]]));
        const locById = new Map(prof.location.map(l => [Number(l.id), l.line.map(ln => fnById.get(Number(ln.functionId)))]));
        const hasAlloc = prof.sampleType.length === 4;
        let inuse = 0, alloc = 0;
        for (const s of prof.sample) {
          const names = s.locationId.flatMap(id => locById.get(Number(id)) || []);
          if (names.includes(fnName)) {
            inuse += Number(s.value[hasAlloc ? 2 : 1]);
            if (hasAlloc) alloc += Number(s.value[3]);
          }
        }
        return {inuse, alloc};
      };

      const session = new inspector.Session();
      session.connect();
      const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, r) => e ? rej(e) : res(r)));

      (async () => {
        heap.start(256 * 1024, 64, true);
        const keep1 = Array.from({length: 192}, () => new Array(16384).fill(1.5));
        global.gc();
        heap.profile();
        assert.strictEqual(bindings.usesInPlacePruner(), true);

        await post('HeapProfiler.stopSampling');
        await post('HeapProfiler.startSampling', {
          samplingInterval: 256 * 1024,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        });

        function freshAfterInspector() {
          return Array.from({length: 64}, () => new Array(16384).fill(2.5));
        }
        const keep2 = freshAfterInspector();
        global.gc();
        const afterReplaceProf = heap.profile();
        const afterReplace = statsFor(afterReplaceProf, 'freshAfterInspector');
        assert(afterReplace.inuse > 4e6, 'expected fresh inuse after inspector replace: ' + afterReplace.inuse);
        assert(afterReplace.alloc > 4e6, 'expected fresh alloc after inspector replace: ' + afterReplace.alloc);
        assert.strictEqual(bindings.usesInPlacePruner(), false);

        // After downgrading to live-only mode, subsequent profiles emit 2-column
        // live-only samples and track new retained allocations accurately.
        function freshAfterDowngrade() {
          return Array.from({length: 64}, () => new Array(16384).fill(3.5));
        }
        const keep3 = freshAfterDowngrade();
        global.gc();
        const afterDowngradeProf = heap.profile();
        const types = afterDowngradeProf.sampleType.map(
          st => afterDowngradeProf.stringTable.strings[Number(st.type)],
        );
        assert.deepStrictEqual(types, ['inuse_objects', 'inuse_space']);
        const afterDowngrade = statsFor(afterDowngradeProf, 'freshAfterDowngrade');
        assert(afterDowngrade.inuse > 4e6, 'expected fresh inuse after downgrade: ' + afterDowngrade.inuse);
        assert.strictEqual(bindings.usesInPlacePruner(), false);
        assert(keep1.length + keep2.length + keep3.length > 0);
        heap.stop();
        session.disconnect();
      })().catch(err => { console.error(err); process.exit(1); });
    `,
    ],
    CHILD_EXEC_OPTIONS,
  );
});

it('should keep call-tree nodes bounded when distinct function names are created each window', function () {
  this.timeout(30000);
  const major = Number(process.versions.node.split('.')[0]);
  if (process.platform === 'win32' || major !== 26) {
    this.skip();
  }

  execFileSync(
    process.execPath,
    [
      '--expose-gc',
      '-e',
      `
      const assert = require('assert');
      const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
      const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});

      const countNodes = n => 1 + n.children.reduce((a, c) => a + countNodes(c), 0);

      heap.start(128 * 1024, 64, true);
      const keep = Array.from({length: 32}, () => new Array(16384).fill(1.5));
      global.gc();
      heap.profile();
      const baseNodes = countNodes(heap.v8Profile());

      let sink = 0;
      let sawDynWin = 0;
      for (let w = 0; w < 20; w++) {
        for (let i = 0; i < 20; i++) {
          const fn = new Function(
            'x',
            'return function dynWin_' + w + '_' + i + '(v) { return new Array(8192).fill(v)[0]; }(x);',
          );
          sink += fn(w * 20 + i);
        }
        global.gc();
        const prof = heap.profile();
        if (prof.function.some(f => prof.stringTable.strings[Number(f.name)].startsWith('dynWin_' + w + '_'))) {
          sawDynWin++;
        }
      }
      assert(sawDynWin >= 10, 'expected dynWin_ functions to be sampled before pruning, saw ' + sawDynWin);
      global.gc();
      heap.profile();
      const finalNodes = countNodes(heap.v8Profile());
      assert(finalNodes < baseNodes + 60, 'expected pruned call-tree nodes, got ' + finalNodes + ' (base ' + baseNodes + ')');
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      assert(keep.length > 0 && sink >= 0);
      heap.stop();
    `,
    ],
    CHILD_EXEC_OPTIONS,
  );
});

it('should fall back to live-only mode when an external sampler is already active at start', function () {
  this.timeout(30000);
  const major = Number(process.versions.node.split('.')[0]);
  if (process.platform === 'win32' || major !== 26) {
    this.skip();
  }

  execFileSync(
    process.execPath,
    [
      '-e',
      `
      const assert = require('assert');
      const inspector = require('inspector');
      const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
      const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});

      const session = new inspector.Session();
      session.connect();
      const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, r) => e ? rej(e) : res(r)));

      (async () => {
        await post('HeapProfiler.startSampling', {samplingInterval: 128 * 1024});
        heap.start(256 * 1024, 64, true);
        assert.strictEqual(bindings.usesInPlacePruner(), false);

        const prof = heap.profile();
        const types = prof.sampleType.map(st => prof.stringTable.strings[Number(st.type)]);
        assert.deepStrictEqual(types, ['inuse_objects', 'inuse_space']);
        assert.strictEqual(bindings.usesInPlacePruner(), false);

        heap.stop();
        session.disconnect();
      })().catch(err => { console.error(err); process.exit(1); });
    `,
    ],
    CHILD_EXEC_OPTIONS,
  );
});

it('should handle zero-sample profiles, start/stop mode switching, raw double-start, and capture', function () {
  this.timeout(30000);
  const major = Number(process.versions.node.split('.')[0]);
  if (process.platform === 'win32' || major !== 26) {
    this.skip();
  }

  execFileSync(
    process.execPath,
    [
      '--expose-gc',
      '-e',
      `
      const assert = require('assert');
      const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
      const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});
      const {collectCaptured} = require(${JSON.stringify(require.resolve('./normalized-profile'))});
      (async () => {

      const sampleTypes = prof =>
        prof.sampleType.map(st => prof.stringTable.strings[Number(st.type)]);
      const captureStatsFor = (visit, fnName) => {
        let inuse = 0, alloc = 0;
        for (const s of visit.samples) {
          const names = visit.stacks[s.stackId].map(id => visit.frames[id].name);
          if (names.includes('(external)')) continue;
          if (!fnName || names.includes(fnName)) {
            inuse += Number(s.values[2]);
            alloc += Number(s.values[3]);
          }
        }
        return {inuse, alloc};
      };
      const profileStats = (prof, fnName) => {
        const st = prof.stringTable.strings;
        const fnById = new Map(prof.function.map(f => [Number(f.id), st[Number(f.name)]]));
        const locById = new Map(prof.location.map(l => [Number(l.id), l.line.map(ln => fnById.get(Number(ln.functionId)))]));
        let inuse = 0, alloc = 0;
        for (const s of prof.sample) {
          const names = s.locationId.flatMap(id => locById.get(Number(id)) || []);
          if (names.includes('(external)')) continue;
          if (!fnName || names.includes(fnName)) {
            inuse += Number(s.value[2]);
            alloc += Number(s.value[3]);
          }
        }
        return {inuse, alloc};
      };
      const hasRawNode = (node, fnName) =>
        node.name === fnName || node.children.some(c => hasRawNode(c, fnName));

      assert.strictEqual(bindings.usesInPlacePruner(), false);

      // Cycle 1: zero-sample immediate profile.
      heap.start(256 * 1024, 64, true);
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      const emptyProf = heap.profile();
      assert.deepStrictEqual(sampleTypes(emptyProf), [
        'inuse_objects',
        'alloc_objects',
        'inuse_space',
        'alloc_space',
      ]);

      // capture() in allocation mode with real V8 samples (non-external) + watermark advance.
      function buildCapturedCache() {
        return Array.from({length: 64}, () => new Array(16384).fill(1.5));
      }
      const keep = buildCapturedCache();
      global.gc();
      const captured1 = heap.capture();
      const visit1 = await collectCaptured(captured1);
      assert.deepStrictEqual(
        visit1.sampleTypes.map(st => st.type),
        ['inuse_objects', 'alloc_objects', 'inuse_space', 'alloc_space'],
      );
      const cap1Stats = captureStatsFor(visit1, 'buildCapturedCache');
      assert(cap1Stats.inuse > 4e6, 'expected non-external captured inuse: ' + cap1Stats.inuse);
      assert(cap1Stats.alloc > 4e6, 'expected non-external captured alloc: ' + cap1Stats.alloc);
      assert.deepStrictEqual(
        (await collectCaptured(captured1)).samples.map(s => s.values),
        visit1.samples.map(s => s.values),
      );

      // Direct raw double-start (both allocations=true and false) AFTER profiling
      // must keep the active pruner and preserve watermark_ without double-counting.
      bindings.startSamplingHeapProfiler(256 * 1024, 64, true);
      bindings.startSamplingHeapProfiler(256 * 1024, 64, false);
      assert.strictEqual(bindings.usesInPlacePruner(), true);

      const captured2 = heap.capture();
      const cap2Stats = captureStatsFor(await collectCaptured(captured2), 'buildCapturedCache');
      assert.strictEqual(cap2Stats.inuse, cap1Stats.inuse);
      assert.strictEqual(cap2Stats.alloc, 0);

      heap.stop();
      assert.strictEqual(bindings.usesInPlacePruner(), false);

      // Cycle 2: re-start allocation mode -> watermark resets and dead-only window works with cached callback.
      heap.start(256 * 1024, 64, true);
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      function cycle2DeadChurn() {
        let s = 0;
        for (let i = 0; i < 64; i++) s += new Array(16384).fill(i)[0];
        return s;
      }
      const sink = cycle2DeadChurn();
      global.gc();
      global.gc();
      const deadOnlyProf = heap.profile();
      assert.deepStrictEqual(sampleTypes(deadOnlyProf), [
        'inuse_objects',
        'alloc_objects',
        'inuse_space',
        'alloc_space',
      ]);
      const deadStats = profileStats(deadOnlyProf, 'cycle2DeadChurn');
      assert(deadStats.alloc > 4e6, 'expected dead-only alloc_space > 4 MB: ' + deadStats.alloc);
      assert.strictEqual(deadStats.inuse, 0, 'expected 0 inuse_space for dead churn');
      assert.strictEqual(hasRawNode(heap.v8Profile(), 'cycle2DeadChurn'), false);
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      heap.stop();
      assert.strictEqual(bindings.usesInPlacePruner(), false);

      // Cycle 3: switch to live-only mode -> emits 2-column profile.
      heap.start(256 * 1024, 64, false);
      assert.strictEqual(bindings.usesInPlacePruner(), false);
      const liveProf = heap.profile();
      assert.deepStrictEqual(sampleTypes(liveProf), ['inuse_objects', 'inuse_space']);
      assert(keep.length > 0 && sink >= 0);
      heap.stop();
      })().catch(error => {
        console.error(error);
        process.exit(1);
      });
    `,
    ],
    CHILD_EXEC_OPTIONS,
  );
});

it('should enforce Node version / platform startup guards for allocation mode', function () {
  this.timeout(30000);
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 26) {
    execFileSync(
      process.execPath,
      [
        '-e',
        `
        const assert = require('assert');
        const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
        const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});
        assert.throws(
          () => heap.start(256 * 1024, 64, true),
          /requires Node\\.js 26 or newer/,
        );
        assert.strictEqual(bindings.usesInPlacePruner(), false);
        assert.throws(() => heap.profile(), /Heap profiler is not enabled/);
      `,
      ],
      CHILD_EXEC_OPTIONS,
    );
  } else if (process.platform === 'win32' || major > 26) {
    execFileSync(
      process.execPath,
      [
        '-e',
        `
        const assert = require('assert');
        const heap = require(${JSON.stringify(require.resolve('../src/heap-profiler'))});
        const bindings = require(${JSON.stringify(require.resolve('../src/heap-profiler-bindings'))});
        heap.start(256 * 1024, 64, true);
        assert.strictEqual(bindings.usesInPlacePruner(), false);
        const prof = heap.profile();
        const types = prof.sampleType.map(st => prof.stringTable.strings[Number(st.type)]);
        assert.deepStrictEqual(types, ['inuse_objects', 'inuse_space']);
        heap.stop();
      `,
      ],
      CHILD_EXEC_OPTIONS,
    );
  } else {
    this.skip();
  }
});

describe('foreign heap sampler', () => {
  // Regression test: V8's sampling heap profiler can be enabled by something
  // other than pprof (inspector, DevTools, another agent). getAllocationProfile
  // then sees a live V8 profile with no per-isolate state. Run in a child
  // process to catch a regression as a SIGSEGV.
  it('should not crash when V8 heap sampling was enabled outside of pprof', async function () {
    this.timeout(30000);

    const proc = fork(path.join(__dirname, 'heap-foreign-sampler.js'), {
      silent: true,
      // Under the asan CI job the child inherits LD_PRELOAD=libasan and runs
      // LeakSanitizer at exit. The child ends on process.exit(), so V8's heap
      // is never torn down and every live object is reported as leaked,
      // failing the child for reasons that have nothing to do with what this
      // test checks. ASAN itself stays on, so a genuine memory error in the
      // code under test is still caught.
      env: {...process.env, LSAN_OPTIONS: 'detect_leaks=0'},
    });
    let output = '';
    proc.stdout?.on('data', chunk => {
      output += chunk;
    });
    proc.stderr?.on('data', chunk => {
      output += chunk;
    });

    await new Promise<void>((resolve, reject) => {
      proc.on('error', reject);
      // 'close' rather than 'exit': it fires once the piped stdio has been
      // drained, so `output` is complete when it lands in the failure message.
      proc.on('close', (code, signal) => {
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `heap-foreign-sampler exited with code=${code} signal=${signal}\n${output}`,
            ),
          );
        }
      });
    });
  });
  it('should reject intervalBytes === 0 with RangeError without wedging state', () => {
    assert.throws(
      () => heapProfiler.start(0, 64, false),
      RangeError,
      'live mode with interval 0 must throw RangeError',
    );
    if (Number(process.versions.node.split('.')[0]) >= 26) {
      assert.throws(
        () => heapProfiler.start(0, 64, true),
        RangeError,
        'allocation mode with interval 0 must throw RangeError',
      );
    }
    // Verify JS enabled state was not wedged by the failed start calls.
    heapProfiler.start(64 * 1024, 64, false);
    try {
      const p = heapProfiler.profile();
      assert.ok(p.sampleType.length === 2);
    } finally {
      heapProfiler.stop();
    }
  });

  it('should ignore Object.prototype setters via CreateDataProperty during getAllocationProfile', () => {
    const major = Number(process.versions.node.split('.')[0]);
    const setter = () => {
      throw new Error('prototype setter must not be invoked');
    };
    Object.defineProperty(Object.prototype, 'children', {
      configurable: true,
      set: setter,
    });
    Object.defineProperty(Object.prototype, 'inuseObjects', {
      configurable: true,
      set: setter,
    });
    try {
      heapProfiler.start(64 * 1024, 64, major >= 26);
      const retained: number[][] = [];
      for (let i = 0; i < 16; i++) {
        retained.push(new Array<number>(16 * 1024).fill(i + 0.5));
      }
      assert.ok(retained.length === 16);
      const root = heapProfiler.v8Profile();
      assert.ok(Array.isArray(root.children));
    } finally {
      heapProfiler.stop();
      delete (Object.prototype as Record<string, unknown>).children;
      delete (Object.prototype as Record<string, unknown>).inuseObjects;
    }
  });
});

describe('OOMMonitoring', () => {
  const CONFIGURED_HEAP_EXTENSION = String(64 * 1024 * 1024);

  it('should dump a live-only OOM profile excluding dead churn in allocation mode', async function () {
    if (Number(process.versions.node.split('.')[0]) < 26) {
      this.skip();
    }
    this.timeout(30000);
    const {code, output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      CONFIGURED_HEAP_EXTENSION,
      'allocations',
    );
    assert.ok(output.includes('NearHeapLimit(count=1)'), output);
    assert.ok(output.includes(':leak:'), output);
    assert.ok(
      !output.includes(':deadShortLivedChurn:'),
      `dead churn must be excluded from OOM profile\n${output}`,
    );
    assert.strictEqual(code, 0, output);
  });

  function assertOomCallbackOutput(output: string) {
    assert.ok(output.includes('NearHeapLimit(count=1)'), output);
    assert.ok(
      !output.includes(':deadShortLivedChurn:'),
      `dead churn must be excluded from stderr OOM dump\n${output}`,
    );
    const expectFourFields =
      process.platform !== 'win32' &&
      Number(process.versions.node.split('.')[0]) === 26;
    const expectedTypes = expectFourFields
      ? 'inuse_objects,alloc_objects,inuse_space,alloc_space'
      : 'inuse_objects,inuse_space';
    const match = output.match(
      /oom-callback:([^:]+):samples=(\d+):leakInuse=(\d+):leakAlloc=(\d+):deadInuse=(\d+):deadAlloc=(\d+)/,
    );
    if (!match) {
      throw new Error(`expected oom-callback summary in output\n${output}`);
    }
    assert.strictEqual(match[1], expectedTypes, output);
    assert.ok(Number(match[2]) > 0, `expected samples > 0\n${output}`);
    assert.ok(Number(match[3]) > 0, `expected leak inuse_space > 0\n${output}`);
    assert.strictEqual(
      Number(match[5]),
      0,
      `expected deadShortLivedChurn inuse_space === 0\n${output}`,
    );
    if (expectFourFields) {
      assert.ok(
        Number(match[4]) > 0,
        `expected leak alloc_space > 0\n${output}`,
      );
      assert.ok(
        Number(match[6]) > 0,
        `expected deadShortLivedChurn alloc_space > 0\n${output}`,
      );
    }
  }

  it('should invoke OOM Async JS callback with allocation stats in allocation mode', async function () {
    if (Number(process.versions.node.split('.')[0]) < 26) {
      this.skip();
    }
    this.timeout(30000);
    const {code, output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      CONFIGURED_HEAP_EXTENSION,
      'allocations-callback',
    );
    assertOomCallbackOutput(output);
    assert.strictEqual(code, 0, output);
  });

  it('should invoke OOM Interrupt JS callback with allocation stats in allocation mode', async function () {
    if (Number(process.versions.node.split('.')[0]) < 26) {
      this.skip();
    }
    this.timeout(30000);
    const {code, output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      CONFIGURED_HEAP_EXTENSION,
      'allocations-interrupt',
    );
    assertOomCallbackOutput(output);
    assert.strictEqual(code, 0, output);
  });

  it('should keep a restarted profiler active when OOM callback calls stop() then start()', async function () {
    if (Number(process.versions.node.split('.')[0]) < 26) {
      this.skip();
    }
    this.timeout(30000);
    const {code, output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      CONFIGURED_HEAP_EXTENSION,
      'allocations-restart',
    );
    assert.ok(output.includes('NearHeapLimit(count=1)'), output);
    assert.ok(output.includes('post-restart-samples:'), output);
    assert.strictEqual(code, 0, output);
  });

  async function runOomFixture(script: string, ...args: string[]) {
    const proc = fork(path.join(__dirname, script), args, {
      env: {
        ...process.env,
        // Fixture children terminate via process.exit(0) without releasing
        // retained memory; disable LSAN leak detection on exit.
        LSAN_OPTIONS: 'detect_leaks=0',
      },
      execArgv: [
        '--expose-gc',
        '--max-old-space-size=64',
        '--max-semi-space-size=4',
        // V8 can grant and restore an early extension in the same GC.
        '--no-detect-ineffective-gcs-near-heap-limit',
      ],
      silent: true,
    });
    let output = '';

    proc.stdout?.on('data', chunk => {
      output += chunk;
    });
    proc.stderr?.on('data', chunk => {
      output += chunk;
    });

    const [code] = (await once(proc, 'close')) as [
      number | null,
      NodeJS.Signals | null,
    ];
    return {code, output};
  }

  async function assertHeapLimitIsRestored(heapLimitExtensionSize: string) {
    const {code, output} = await runOomFixture(
      'oom-restore-heap-limit.js',
      heapLimitExtensionSize,
    );
    assert.strictEqual(
      code,
      0,
      `oom-restore-heap-limit exited with ${code}\n${output}`,
    );
  }

  it('should restore an automatic heap limit extension', async function () {
    this.timeout(30000);
    await assertHeapLimitIsRestored('auto');
  });

  it('should restore a configured heap limit extension', async function () {
    this.timeout(30000);
    await assertHeapLimitIsRestored(CONFIGURED_HEAP_EXTENSION);
  });

  // The fixture runs under --max-old-space-size=64, and v8 reports
  // heap_size_limit as the old generation limit plus one maximum young
  // generation, so the young generation the automatic mode should grant is
  // recoverable from the first limit the fixture reports.
  const MAX_OLD_SPACE = 64 * 1024 * 1024;

  async function grantedHeapLimitExtension(heapLimitExtensionSize: string) {
    const {output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      heapLimitExtensionSize,
    );
    const limits = [...output.matchAll(/^limit (\d+)$/gm)].map(match =>
      Number(match[1]),
    );
    assert.ok(
      output.includes('NearHeapLimit(count='),
      `the near heap limit callback never ran\n${output}`,
    );
    assert.ok(limits.length > 0, `no heap limit was reported\n${output}`);
    return {
      granted: Math.max(...limits) - limits[0],
      youngGeneration: limits[0] - MAX_OLD_SPACE,
      output,
    };
  }

  it('should grant exactly one young generation when set to auto', async function () {
    this.timeout(30000);
    const {granted, youngGeneration, output} =
      await grantedHeapLimitExtension('auto');
    assert.strictEqual(
      granted,
      youngGeneration,
      `expected one young generation of headroom\n${output}`,
    );
  });

  // A size of 0 must keep meaning "grant no top-level extension" so that
  // upgrading does not silently start extending the heap of callers already
  // passing 0. Only the reentrant rescue grant that lets an in-progress
  // capture finish may raise the limit, and it is far below a young
  // generation.
  it('should not grant a top-level extension when the size is 0', async function () {
    this.timeout(30000);
    const {granted, youngGeneration, output} =
      await grantedHeapLimitExtension('0');
    assert.ok(
      granted < youngGeneration,
      `expected no young-generation extension, got ${granted}\n${output}`,
    );
  });

  // A dumped folded stack: "<frames> <count> <bytes>", with a nonzero count.
  const FOLDED_STACK_LINE = /allocateChunk:\d+ [1-9]\d* \d+/;

  async function assertOomProfileReported(script: string, marker: string) {
    const {code, output} = await runOomFixture(script);
    assert.strictEqual(code, 0, `fixture reported a failure\n${output}`);
    assert.ok(
      output.includes(marker),
      `the OOM callback did not report a checked profile\n${output}`,
    );
    assert.match(
      output,
      FOLDED_STACK_LINE,
      `the folded stack dump carried no allocations\n${output}`,
    );
  }

  // Regression guard: no yielding, so only an inline capture can dump. The
  // fixture has no callback and is expected to die, so only the dump is read.
  it('should capture the near-OOM profile without yielding', async function () {
    if (Number(process.versions.node.split('.')[0]) < 26) {
      this.skip();
    }
    this.timeout(30000);
    const {output} = await runOomFixture('oom-allocation-profile-sync.js');
    assert.match(
      output,
      FOLDED_STACK_LINE,
      `the folded stack dump carried no allocations\n${output}`,
    );
  });

  // Not version-gated: this translation branch must hold on every version.
  it('should report in-use stats in the near-OOM profile', async function () {
    this.timeout(30000);
    await assertOomProfileReported(
      'oom-inuse-profile.js',
      'inuseProfileChecked',
    );
  });

  it('should invoke the latest OOM Async JS callback after reconfiguration', async function () {
    this.timeout(30000);
    const {code, output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      CONFIGURED_HEAP_EXTENSION,
      'async-reconfigure',
    );
    assert.strictEqual(code, 0, output);
    assert.ok(output.includes('NearHeapLimit(count=1)'), output);
    assert.ok(
      !output.includes('stale-callback-invoked'),
      `stale callback should not run after reconfiguration\n${output}`,
    );
    assert.ok(
      output.includes('near-heap-limit-async-resource:true'),
      `expected NearHeapLimit AsyncResource hook to fire\n${output}`,
    );
    const match = output.match(
      /oom-callback:([^:]+):samples=(\d+):leakInuse=(\d+):/,
    );
    if (!match) {
      throw new Error(`expected oom-callback summary in output\n${output}`);
    }
    assert.strictEqual(match[1], 'inuse_objects,inuse_space', output);
    assert.ok(Number(match[2]) > 0, `expected samples > 0\n${output}`);
    assert.ok(Number(match[3]) > 0, `expected leak inuse_space > 0\n${output}`);
  });

  it('should call external process upon OOM', async function () {
    // this test is very slow on some configs (asan/valgrind)
    this.timeout(20000);
    const proc = fork(path.join(__dirname, 'oom.js'), {
      execArgv: ['--max-old-space-size=50'],
    });
    const checkFilePath = 'oom_check.log';
    if (fs.existsSync(checkFilePath)) {
      fs.unlinkSync(checkFilePath);
    }
    // wait for proc to exit
    await new Promise<void>((resolve, reject) => {
      proc.on('exit', code => {
        if (code === 0) {
          reject();
        } else {
          resolve();
        }
      });
    });
    const checkResult = fs.readFileSync(checkFilePath, 'utf8');
    fs.unlinkSync(checkFilePath);
    assert.strictEqual(checkResult, 'ok', `export check said: ${checkResult}`);
  });
});

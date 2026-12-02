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
import {collect} from './normalized-profile';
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
  let restartStub: sinon.SinonStub;
  let stopStub: sinon.SinonStub<[], void>;
  let profileStub: sinon.SinonStub<
    [],
    AllocationProfileNode | AllocationProfileNodeWithStats
  >;
  let dateStub: sinon.SinonStub<[], number>;
  let memoryUsageStub: sinon.SinonStub<[], NodeJS.MemoryUsage>;
  beforeEach(() => {
    startStub = sinon.stub(v8HeapProfiler, 'startSamplingHeapProfiler');
    restartStub = sinon.stub(v8HeapProfiler, 'restartSamplingHeapProfiler');
    stopStub = sinon.stub(v8HeapProfiler, 'stopSamplingHeapProfiler');
    dateStub = sinon.stub(Date, 'now').returns(0);
  });

  afterEach(() => {
    heapProfiler.stop();
    startStub.restore();
    stopStub.restore();
    restartStub.restore();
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
      const normalized = collect(heapProfiler.capture());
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
      const visit = () => {
        const values: number[][] = [];
        let period = 0;
        let frames = 0;
        const result = captured.visit({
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
      assert.deepStrictEqual(visit(), expected);
      // Visiting doesn't change the profile
      assert.deepStrictEqual(visit(), expected);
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

    it('should reset the allocation window even when processing throws', async () => {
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
      sinon.assert.notCalled(stopStub);
      sinon.assert.notCalled(startStub);
      sinon.assert.calledOnceWithExactly(restartStub, 1024 * 512, 32, true);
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

  function assertOomLiveOnlyCallbackOutput(output: string) {
    assert.ok(output.includes('NearHeapLimit(count=1)'), output);
    assert.ok(
      !output.includes(':deadShortLivedChurn:'),
      `dead churn must be excluded from stderr OOM dump\n${output}`,
    );
    const match = output.match(
      /oom-callback:inuse_objects,inuse_space:samples=(\d+):leak=(\d+):dead=(\d+)/,
    );
    if (!match) {
      throw new Error(`expected oom-callback summary in output\n${output}`);
    }
    assert.ok(Number(match[1]) > 0, `expected samples > 0\n${output}`);
    assert.ok(Number(match[2]) > 0, `expected leak inuse_space > 0\n${output}`);
    assert.strictEqual(
      Number(match[3]),
      0,
      `expected deadShortLivedChurn inuse_space === 0\n${output}`,
    );
  }

  it('should invoke OOM Async JS callback with a live-only profile excluding dead churn in allocation mode', async function () {
    if (Number(process.versions.node.split('.')[0]) < 26) {
      this.skip();
    }
    this.timeout(30000);
    const {code, output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      CONFIGURED_HEAP_EXTENSION,
      'allocations-callback',
    );
    assertOomLiveOnlyCallbackOutput(output);
    assert.strictEqual(code, 0, output);
  });

  it('should invoke OOM Interrupt JS callback with a live-only profile excluding dead churn in allocation mode', async function () {
    if (Number(process.versions.node.split('.')[0]) < 26) {
      this.skip();
    }
    this.timeout(30000);
    const {code, output} = await runOomFixture(
      'oom-heap-limit-extension.js',
      CONFIGURED_HEAP_EXTENSION,
      'allocations-interrupt',
    );
    assertOomLiveOnlyCallbackOutput(output);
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

  async function runOomFixture(
    script: string,
    heapLimitExtensionSize: string,
    mode = '',
  ) {
    const proc = fork(
      path.join(__dirname, script),
      [heapLimitExtensionSize, mode],
      {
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
      },
    );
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
    assert.equal(fs.readFileSync(checkFilePath), 'ok');
    fs.unlinkSync(checkFilePath);
  });
});

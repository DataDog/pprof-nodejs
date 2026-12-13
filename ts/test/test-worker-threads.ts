import {execFile, ChildProcess} from 'child_process';
import {promisify} from 'util';
import {Worker} from 'worker_threads';

const exec = promisify(execFile);

describe('Worker Threads', () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    // A mocha timeout rejects the test but leaves the spawned process running,
    // and `npm test` runs mocha without --exit, so mocha waits for the event
    // loop to drain before exiting. A live child keeps its process handle on
    // the loop, so a child that outlives its test holds the entire run open —
    // if that child is itself wedged, until the CI job limit rather than until
    // the test times out. Hooks still run after a timeout, so reap it here.
    if (child?.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    child = undefined;
  });

  // eslint-ignore-next-line prefer-array-callback
  it('should work', function () {
    this.timeout(20000);
    const nbWorkers = 2;
    const running = exec('node', ['./out/test/worker.js', String(nbWorkers)]);
    child = running.child;
    return running;
  });

  it('should not crash when worker is terminated', async function () {
    this.timeout(30000);
    const nruns = 5;
    const concurrentWorkers = 20;
    for (let i = 0; i < nruns; i++) {
      const workers = [];
      for (let j = 0; j < concurrentWorkers; j++) {
        const worker = new Worker('./out/test/worker2.js');
        worker.postMessage('hello');

        worker.on('message', () => {
          void worker.terminate();
        });

        workers.push(
          new Promise<void>((resolve, reject) => {
            worker.on('exit', exitCode => {
              if (exitCode === 1) {
                resolve();
              } else {
                reject(new Error('Worker exited with code 0'));
              }
            });
          }),
        );
      }
      await Promise.all(workers);
    }
  });

  it('should support concurrent worker threads using heap allocation profiling', async function () {
    const major = Number(process.versions.node.split('.')[0]);
    if (process.platform === 'win32' || major !== 26) {
      this.skip();
    }
    this.timeout(60000);
    const heapPath = require.resolve('../src/heap-profiler');
    const bindingsPath = require.resolve('../src/heap-profiler-bindings');
    const workerCode = `
      const assert = require('assert');
      const {parentPort} = require('worker_threads');
      const heap = require(${JSON.stringify(heapPath)});
      const bindings = require(${JSON.stringify(bindingsPath)});

      heap.start(128 * 1024, 64, true);
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      const retained = Array.from({length: 32}, () => new Array(8192).fill(1.5));
      for (let w = 0; w < 4; w++) {
        let sink = 0;
        for (let i = 0; i < 64; i++) sink += new Array(8192).fill(w + i)[0];
        const prof = heap.profile();
        const types = prof.sampleType.map(st => prof.stringTable.strings[Number(st.type)]);
        assert.deepStrictEqual(types, ['inuse_objects', 'alloc_objects', 'inuse_space', 'alloc_space']);
        const st = prof.stringTable.strings;
        const fnById = new Map(prof.function.map(f => [Number(f.id), st[Number(f.name)]]));
        const locById = new Map(prof.location.map(l => [Number(l.id), l.line.map(ln => fnById.get(Number(ln.functionId)))]));
        let jsInuse = 0, jsAlloc = 0;
        for (const s of prof.sample) {
          const names = s.locationId.flatMap(id => locById.get(Number(id)) || []);
          if (names.includes('(external)')) continue;
          jsInuse += Number(s.value[2]);
          jsAlloc += Number(s.value[3]);
        }
        assert(jsInuse > 0, 'expected non-zero inuse_space in worker window ' + w);
        assert(jsAlloc > 0, 'expected non-zero alloc_space in worker window ' + w);
        assert(sink >= 0);
      }
      assert(retained.length > 0);
      assert.strictEqual(bindings.usesInPlacePruner(), true);
      // Intentionally exit without calling heap.stop() to exercise cleanup hooks.
      parentPort.postMessage('ok');
    `;

    const workers = Array.from({length: 4}, () => {
      const worker = new Worker(workerCode, {eval: true});
      return new Promise<void>((resolve, reject) => {
        let gotOk = false;
        worker.on('message', msg => {
          if (msg === 'ok') gotOk = true;
        });
        worker.on('error', reject);
        worker.on('exit', code => {
          if (code === 0 && gotOk) {
            resolve();
          } else {
            reject(new Error(`worker exited with code=${code}, ok=${gotOk}`));
          }
        });
      });
    });
    await Promise.all(workers);
  });

  it('should not crash when workers running heap allocation profiling are terminated abruptly', async function () {
    const major = Number(process.versions.node.split('.')[0]);
    if (process.platform === 'win32' || major !== 26) {
      this.skip();
    }
    this.timeout(60000);
    const heapPath = require.resolve('../src/heap-profiler');
    const bindingsPath = require.resolve('../src/heap-profiler-bindings');
    const workerCode = `
      const {parentPort} = require('worker_threads');
      const heap = require(${JSON.stringify(heapPath)});
      const bindings = require(${JSON.stringify(bindingsPath)});

      heap.start(128 * 1024, 64, true);
      if (!bindings.usesInPlacePruner()) {
        throw new Error('expected active in-place pruner in worker');
      }
      // Allocate >2 MB retained + churned objects and run two profile/prune
      // cycles before signaling ready so pruning has genuinely executed.
      const retained = Array.from({length: 36}, () => new Array(8192).fill(1.5));
      let sink = 0;
      for (let p = 0; p < 2; p++) {
        for (let i = 0; i < 64; i++) sink += new Array(8192).fill(p + i)[0];
        heap.profile();
      }
      if (retained.length === 0 || sink < 0) {
        throw new Error('unexpected worker state');
      }
      parentPort.postMessage('ready');

      let tick = 0;
      setInterval(() => {
        retained.push(new Array(4096).fill(tick++));
        if (retained.length > 40) retained.shift();
        heap.profile();
      }, 5);
    `;

    const rounds = 2;
    const concurrentWorkers = 4;
    for (let r = 0; r < rounds; r++) {
      const workers = Array.from({length: concurrentWorkers}, () => {
        const worker = new Worker(workerCode, {eval: true});
        return new Promise<void>((resolve, reject) => {
          worker.on('message', () => {
            void worker.terminate();
          });
          worker.on('error', reject);
          worker.on('exit', exitCode => {
            if (exitCode === 1) {
              resolve();
            } else {
              reject(new Error(`Expected worker exit code 1, got ${exitCode}`));
            }
          });
        });
      });
      await Promise.all(workers);
    }
  });
});

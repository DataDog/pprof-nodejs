/**
 * Copyright 2026 Datadog, Inc.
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

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import workerThreads from 'node:worker_threads';

import * as sinon from 'sinon';
import sourceMap from 'source-map';

import {
  CapturedProfile,
  heap,
  PprofProfileBuilder,
  ProfileSourceMapper,
  SourceMapper,
} from '../src';
import {logger} from '../src/logger';
import {
  CaptureOptions,
  captureTimeProfile,
  CaptureSourceMapper,
  TimeProfileNormalizerOptions,
} from '../src/profile-normalizer';
import {TimeProfileNode} from '../src/v8-types';

function capture(
  files: Array<
    [file: string, line: number, scriptId: number, hitCount?: number]
  >,
  options: Partial<CaptureOptions<TimeProfileNormalizerOptions>> = {},
): TestCapture {
  const children: TimeProfileNode[] = files.map(
    ([scriptName, lineNumber, scriptId, hitCount = 1]) => ({
      name: 'run',
      scriptName,
      scriptId,
      lineNumber,
      columnNumber: 1,
      hitCount,
      children: [],
    }),
  );
  const profile = {
    startTime: 1,
    endTime: 2_001,
    topDownRoot: {
      name: '(root)',
      scriptName: '',
      scriptId: 0,
      lineNumber: 0,
      columnNumber: 0,
      hitCount: 0,
      children,
    },
  };
  return {
    withSourceMapper: sourceMapper =>
      captureTimeProfile(profile, {
        intervalMicros: 1_000,
        ...options,
        sourceMapper,
      }),
  };
}

/** A capture that is not taken until it is given its source mapper. */
interface TestCapture {
  withSourceMapper(sourceMapper?: CaptureSourceMapper): CapturedProfile;
}

function prepare(
  mapper: CaptureSourceMapper,
  profile: TestCapture,
): CapturedProfile {
  return profile.withSourceMapper(mapper);
}

function heapCapture(): TestCapture {
  return {withSourceMapper: sourceMapper => heap.capture({sourceMapper})};
}

function map(source: string, file?: string, mappings = 'AAAA;AAAA'): string {
  return JSON.stringify({
    version: 3,
    sources: [source],
    names: [],
    mappings,
    file,
  });
}

async function buildMappedProfile(
  mapperOrRoot: ProfileSourceMapper | string,
  profile: TestCapture,
) {
  const mapper =
    typeof mapperOrRoot === 'string'
      ? new ProfileSourceMapper(mapperOrRoot)
      : mapperOrRoot;
  const builder = new PprofProfileBuilder();
  await prepare(mapper, profile).visit(builder.visitor());
  return builder.build();
}

describe('ProfileSourceMapper', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'pprof-profile-maps-'),
    );
    sinon.stub(Date, 'now').returns(0);
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(root, {recursive: true, force: true});
  });

  function write(name: string, content: string): string {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content);
    return file;
  }

  function writeLargeMap(name: string): string {
    return write(
      name + '.map',
      JSON.stringify({
        version: 3,
        sources: [name + '.ts'],
        names: [],
        mappings: 'AAAA',
        sourcesContent: [' '.repeat(512 * 1024)],
      }),
    );
  }

  it('generates labels when visited, after reading the sampled annotated maps', async () => {
    const file = write('bundle.cjs', '//# sourceMappingURL=bundle.cjs.map\n');
    write('bundle.cjs.map', map('bundle.ts'));
    write('unrelated.js.map', 'invalid JSON');
    const dependency = write('node_modules/dependency.cjs', '');
    const unused = write(
      'unused.cjs',
      '//# sourceMappingURL=missing.cjs.map\n',
    );
    const directoryReads = sinon.spy(fs.promises, 'opendir');
    const scriptReads = sinon
      .spy(fs.promises, 'open')
      .withArgs(sinon.match(/\.[cm]?js$/));
    let label = 'at capture';
    const mapper = new ProfileSourceMapper(root);
    const pending = prepare(
      mapper,
      capture(
        [
          [file, 1, 1],
          [file, 3, 1],
          [dependency, 1, 2],
          [unused, 1, 3, 0],
        ],
        {
          generateLabels: () => ({label}),
        },
      ),
    );
    label = 'after capture';

    const builder = new PprofProfileBuilder();
    assert.deepEqual(await pending.visit(builder.visitor()), {
      hasMissingMapFiles: false,
    });
    const strings = builder.build().stringTable.strings;
    assert.ok(strings.includes('after capture'));
    assert.ok(strings.includes(path.join(root, 'bundle.ts')));
    assert.ok(!strings.includes('at capture'));
    assert.equal(directoryReads.callCount, 0);
    assert.equal(scriptReads.callCount, 1);
    const repeat = await buildMappedProfile(
      mapper,
      capture([
        [file, 1, 1],
        [file, 3, 1],
      ]),
    );
    assert.ok(
      repeat.stringTable.strings.includes(path.join(root, 'bundle.ts')),
    );
    assert.equal(scriptReads.callCount, 1);
  });

  it('leaves unrelated maps unread when a sampled script has no map', async () => {
    const file = write('unmapped.cjs', '');
    write('maps/alternate.cjs.map', map('source.ts', '../unmapped.cjs'));
    const directoryReads = sinon.spy(fs.promises, 'opendir');
    const output = await buildMappedProfile(root, capture([[file, 1, 1]]));
    assert.ok(output.stringTable.strings.includes(file));
    assert.equal(directoryReads.callCount, 0);
    const eager = await SourceMapper.create([root]);
    assert.equal(
      eager.mappingInfo({file, line: 1, column: 1}).file,
      path.join(root, 'maps/source.ts'),
    );
  });

  it('uses the adjacent sidecar for the sampled file', async () => {
    const file = write('app.js', '');
    const other = write('other.js', '');
    write('app.js.map', map('original.ts', 'other.js'));
    const output = await buildMappedProfile(root, capture([[file, 1, 1]]));
    const expected = path.join(root, 'original.ts');
    assert.ok(output.stringTable.strings.includes(expected));
    const eager = await SourceMapper.create([root]);
    assert.equal(
      eager.mappingInfo({file: other, line: 1, column: 1}).file,
      expected,
    );
  });

  it('skips a symlink to an adjacent sidecar', async function () {
    const file = write('app.js', '');
    const target = write('original.map', map('original.ts'));
    try {
      fs.symlinkSync(target, file + '.map', 'file');
    } catch (error) {
      if (
        process.platform === 'win32' &&
        error instanceof Error &&
        'code' in error &&
        error.code === 'EPERM'
      ) {
        this.skip();
      }
      throw error;
    }

    const output = await buildMappedProfile(root, capture([[file, 1, 1]]));
    assert.ok(
      !output.stringTable.strings.includes(path.join(root, 'original.ts')),
    );
    assert.ok(output.stringTable.strings.includes(file));
  });

  it('caches a script without a map until the next mapper', async () => {
    const file = write('late.cjs', '');
    const mapper = new ProfileSourceMapper(root);
    const scriptReads = sinon
      .spy(fs.promises, 'open')
      .withArgs(sinon.match(/\.[cm]?js$/));
    const before = await buildMappedProfile(mapper, capture([[file, 1, 1]]));
    assert.ok(before.stringTable.strings.includes(file));

    write('late.cjs.map', map('late.ts'));
    const warm = await buildMappedProfile(mapper, capture([[file, 2, 1]]));
    assert.ok(warm.stringTable.strings.includes(file));
    assert.equal(scriptReads.callCount, 1);

    const after = await buildMappedProfile(root, capture([[file, 2, 1]]));
    assert.ok(after.stringTable.strings.includes(path.join(root, 'late.ts')));
    assert.equal(scriptReads.callCount, 2);
  });

  it('keeps a missing annotation marked on warm captures', async () => {
    const file = write('missing.js', '//# sourceMappingURL=missing.map\n');
    const mapper = new ProfileSourceMapper(root);
    const scriptReads = sinon
      .spy(fs.promises, 'open')
      .withArgs(sinon.match(/\.[cm]?js$/));
    for (const line of [1, 2]) {
      const builder = new PprofProfileBuilder();
      assert.deepEqual(
        await prepare(mapper, capture([[file, line, 1]])).visit(
          builder.visitor(),
        ),
        {hasMissingMapFiles: true},
      );
      assert.ok(builder.build().stringTable.strings.includes(file));
    }
    assert.equal(scriptReads.callCount, 1);
  });

  it('retries an unreadable annotation before caching a fallback', async () => {
    const file = write('retry.js', '//# sourceMappingURL=original.map\n');
    const annotated = write('original.map', map('original.ts'));
    write('retry.js.map', map('fallback.ts'));
    const open = sinon.stub(fs.promises, 'open').callThrough();
    open
      .withArgs(annotated)
      .onFirstCall()
      .rejects(
        Object.assign(new Error('Temporary access failure'), {code: 'EACCES'}),
      );
    const mapper = new ProfileSourceMapper(root);

    for (const expected of ['fallback.ts', 'original.ts', 'original.ts']) {
      const mappedProfile = await buildMappedProfile(
        mapper,
        capture([[file, 1, 1]]),
      );
      assert.ok(
        mappedProfile.stringTable.strings.includes(path.join(root, expected)),
      );
    }
    assert.equal(open.withArgs(annotated).callCount, 2);
  });

  it('retries an unavailable root on the next capture', async () => {
    const positions: [string, number, number][] = [];
    for (let index = 0; index < 12; index++) {
      const name = `script-${index}.js`;
      const file = write(name, '');
      write(name + '.map', map('original.ts'));
      positions.push([file, 1, index + 1]);
    }
    const realpath = sinon.stub(fs.promises, 'realpath').callThrough();
    const rootReads = realpath.withArgs(root);
    rootReads
      .onFirstCall()
      .rejects(
        Object.assign(new Error('Temporary access failure'), {code: 'EACCES'}),
      );
    const mapper = new ProfileSourceMapper(root);
    const original = path.join(root, 'original.ts');

    const captured = await Promise.all([
      buildMappedProfile(mapper, capture(positions.slice(0, 11))),
      buildMappedProfile(mapper, capture(positions.slice(11))),
    ]);
    assert.equal(rootReads.callCount, 1);
    for (const profile of captured) {
      assert.ok(!profile.stringTable.strings.includes(original));
    }

    const recovered = await buildMappedProfile(mapper, capture(positions));
    assert.ok(recovered.stringTable.strings.includes(original));
    assert.equal(rootReads.callCount, 2);
  });

  it('shares a cold lookup between overlapping captures', async () => {
    const file = write('bundle.js', '//# sourceMappingURL=bundle.js.map\n');
    write('bundle.js.map', map('bundle.ts'));
    const scriptReads = sinon
      .spy(fs.promises, 'open')
      .withArgs(sinon.match(/\.[cm]?js$/));
    const mapper = new ProfileSourceMapper(root);
    const outputs = [new PprofProfileBuilder(), new PprofProfileBuilder()];
    const profile = capture([[file, 1, 1]]);

    await Promise.all(
      outputs.map(output => prepare(mapper, profile).visit(output.visitor())),
    );

    assert.ok(
      outputs[0]
        .build()
        .stringTable.strings.includes(path.join(root, 'bundle.ts')),
    );
    assert.deepEqual(outputs[0].build(), outputs[1].build());
    assert.equal(scriptReads.callCount, 1);
  });

  it('maps a native heap capture with an encoded file URL', async () => {
    write(
      'path with spaces/alloc.mjs',
      'export function allocate() {\n' +
        '  return Array.from({length: 10000}, (_, index) => ({index}));\n' +
        '}\n//# sourceMappingURL=alloc.mjs.map\n',
    );
    write(
      'path with spaces/alloc.mjs.map',
      map('alloc.ts', undefined, 'AAAA;AAAA;AAAA'),
    );
    // Keep import() native when TypeScript emits this test as CommonJS.
    const loader = write(
      'load.cjs',
      'module.exports = import("./path with spaces/alloc.mjs");\n',
    );
    const {allocate} = (await createRequire(__filename)(loader)) as {
      allocate: () => Array<{index: number}>;
    };

    heap.start(256, 64);
    try {
      const retained = allocate();
      const mapper = new ProfileSourceMapper(root);
      const output = await buildMappedProfile(mapper, heapCapture());
      assert.equal(retained.length, 10000);
      assert.ok(
        output.stringTable.strings.includes(
          path.join(root, 'path with spaces/alloc.ts'),
        ),
      );
    } finally {
      heap.stop();
    }
  });

  for (const mode of ['eager', 'on-demand']) {
    it(`maps native samples with a differently cased filename in ${mode} mode`, async function () {
      write(
        'Build/Scripts/Allocate.cjs',
        'module.exports = function allocate() {\n' +
          '  return Array.from({length: 10000}, (_, index) => ({index}));\n' +
          '};\n//# sourceMappingURL=Allocate.cjs.map\n',
      );
      write(
        'Build/Scripts/Allocate.cjs.map',
        map('allocate.ts', undefined, 'AAAA;AAAA;AAAA'),
      );
      const searchDir = fs.realpathSync.native(path.join(root, 'Build'));
      const alias = path.join(
        path.dirname(searchDir),
        'build',
        'scripts',
        'allocate.CJS',
      );
      if (!fs.existsSync(alias)) this.skip();

      const sourceMapper =
        mode === 'eager'
          ? await SourceMapper.create([searchDir])
          : new ProfileSourceMapper(searchDir);
      const allocate = createRequire(__filename)(alias) as () => Array<{
        index: number;
      }>;
      const output = new PprofProfileBuilder();
      heap.start(256, 64);
      try {
        const retained = allocate();
        await heap.capture({sourceMapper}).visit(output.visitor());
        if (sourceMapper instanceof SourceMapper) {
          assert.ok(sourceMapper.hasMappingInfo(alias));
        }

        assert.equal(retained.length, 10000);
        assert.ok(
          output
            .build()
            .stringTable.strings.includes(
              path.join(searchDir, 'Scripts', 'allocate.ts'),
            ),
        );
      } finally {
        heap.stop();
      }
    });
  }

  it('keeps files with an on-disk uppercase extension unmapped', async () => {
    const file = write('app.CJS', '//# sourceMappingURL=app.CJS.map\n');
    write('app.CJS.map', map('original.ts'));

    const reads = sinon.spy(fs.promises, 'open');
    const output = await buildMappedProfile(root, capture([[file, 1, 1]]));

    assert.equal(reads.callCount, 0);
    assert.ok(output.stringTable.strings.includes(file));
  });

  it('keeps scripts reached through case aliases of excluded directories unmapped', async function () {
    write('node_modules/ignored.cjs', '//# sourceMappingURL=ignored.cjs.map\n');
    write('node_modules/ignored.cjs.map', map('ignored.ts'));
    const alias = path.join(root, 'NODE_MODULES', 'ignored.cjs');
    if (!fs.existsSync(alias)) this.skip();

    const reads = sinon.spy(fs.promises, 'open');
    const output = await buildMappedProfile(root, capture([[alias, 1, 1]]));

    assert.equal(reads.callCount, 0);
    assert.ok(output.stringTable.strings.includes(alias));
  });

  // A directory whose name folds to the root's is outside the root. A
  // symlink to the root is not: its scripts' real paths are within it.
  for (const kind of ['directory', 'symlink']) {
    it(`handles a distinct ${kind} with the same folded name as the root`, async function () {
      const file = write(
        'Allowed/app.cjs',
        '//# sourceMappingURL=app.cjs.map\n',
      );
      write('Allowed/app.cjs.map', map('allowed.ts'));
      const approved = path.dirname(file);
      const alias = path.join(root, 'allowed');
      if (fs.existsSync(alias)) this.skip();

      if (kind === 'symlink') {
        fs.symlinkSync(approved, alias, 'junction');
      } else {
        write('allowed/app.cjs', '//# sourceMappingURL=app.cjs.map\n');
        write('allowed/app.cjs.map', map('outside.ts'));
      }

      const input = path.join(alias, 'app.cjs');
      const reads = sinon.spy(fs.promises, 'open');
      const output = await buildMappedProfile(
        new ProfileSourceMapper(approved),
        capture([[input, 1, 1]]),
      );

      const strings = output.stringTable.strings;
      if (kind === 'symlink') {
        assert.ok(strings.includes(path.join(approved, 'allowed.ts')));
      } else {
        assert.equal(reads.callCount, 0);
        assert.ok(strings.includes(input));
      }
    });
  }

  it('maps a case alias of an explicitly approved symlinked root', async function () {
    const file = write(
      'releases/1/app.cjs',
      '//# sourceMappingURL=../app.map\n',
    );
    write('app.map', map('original.ts'));
    const release = fs.realpathSync.native(path.dirname(file));
    const approved = path.join(root, 'Current');
    const alias = path.join(root, 'current');
    fs.symlinkSync(release, approved, 'junction');
    if (!fs.existsSync(alias)) this.skip();

    const eager = await SourceMapper.create([approved]);
    const mapper = new ProfileSourceMapper(approved);
    for (const dir of [approved, alias]) {
      const script = path.join(dir, 'app.cjs');
      assert.equal(
        eager.mappingInfo({file: script, line: 1, column: 1}).file,
        path.join(root, 'original.ts'),
      );
      const output = await buildMappedProfile(
        mapper,
        capture([[script, 1, 1]]),
      );
      assert.ok(
        output.stringTable.strings.includes(path.join(root, 'original.ts')),
      );
    }
  });

  it('maps native samples under the canonical path of a symlinked root', async () => {
    const script = write(
      'release/alloc.cjs',
      'module.exports = function allocate() {\n' +
        '  return Array.from({length: 10000}, (_, index) => ({index}));\n' +
        '};\n//# sourceMappingURL=alloc.cjs.map\n',
    );
    write(
      'release/alloc.cjs.map',
      map('alloc.ts', undefined, 'AAAA;AAAA;AAAA'),
    );
    const release = path.dirname(script);
    const alias = path.join(root, 'current');
    fs.symlinkSync(release, alias, 'junction');
    const target = write('release/feature/linked.cjs', '');
    const child = path.join(release, 'linked');
    fs.symlinkSync(path.dirname(target), child, 'junction');
    const excluded = write('release/node_modules/ignored.cjs', '');
    const requireScript = createRequire(__filename);
    const entry = path.join(alias, 'alloc.cjs');
    const generated = requireScript.resolve(entry);
    const allocate = requireScript(entry) as () => Array<{index: number}>;
    const mapper = new ProfileSourceMapper(alias);

    heap.start(256, 64);
    try {
      const retained = allocate();
      const output = await buildMappedProfile(mapper, heapCapture());
      assert.equal(retained.length, 10000);
      const files = output.stringTable.strings;
      const mapped = path.join(path.dirname(generated), 'alloc.ts');
      assert.ok(
        files.includes(mapped),
        `expected ${mapped}, saw ${files.filter(file => file.includes('alloc.')).join(', ')}`,
      );
    } finally {
      heap.stop();
    }

    // A script reached through a symlinked directory within the search
    // directory is read, as sampled: its real path is within it. One in an
    // excluded directory is not read.
    const reads = sinon.spy(fs.promises, 'open');
    const output = new PprofProfileBuilder();
    await prepare(
      mapper,
      capture([
        [path.join(child, 'linked.cjs'), 1, 1],
        [excluded, 1, 2],
      ]),
    ).visit(output.visitor());
    assert.equal(reads.withArgs(path.join(child, 'linked.cjs')).callCount, 1);
    assert.equal(reads.withArgs(excluded).callCount, 0);
    assert.equal(reads.withArgs(fs.realpathSync(excluded)).callCount, 0);
  });

  for (const kind of [
    'relative URL',
    'file URL',
    'absolute path',
    'literal percent',
  ] as const) {
    it('resolves a map annotation using a ' + kind, async () => {
      const dir = kind === 'literal percent' ? 'maps%20dir' : 'maps dir';
      const sidecar = write(path.join(dir, 'app.map'), map('app.ts'));
      let annotation = 'maps%20dir/app.map';
      if (kind === 'file URL') {
        annotation = pathToFileURL(sidecar).href;
      } else if (kind === 'absolute path') {
        annotation = encodeURI(sidecar.replaceAll(path.sep, '/'));
      }
      const file = write('app.js', '//# sourceMappingURL=' + annotation + '\n');
      const output = await buildMappedProfile(root, capture([[file, 1, 1]]));
      const expected = path.join(root, dir, 'app.ts');
      assert.ok(output.stringTable.strings.includes(expected));
      const eager = await SourceMapper.create([root]);
      assert.equal(
        eager.mappingInfo({file, line: 1, column: 1}).file,
        expected,
      );
    });
  }

  it('reads only the bounded tail of a large script with a small external map', async () => {
    const file = write(
      'large.js',
      '// generated\n'.repeat(64 * 1024) + '//# sourceMappingURL=small.map\n',
    );
    write('small.map', map('original.ts'));
    const workers = sinon.spy(workerThreads, 'Worker');
    const output = await buildMappedProfile(root, capture([[file, 1, 1]]));
    assert.ok(
      output.stringTable.strings.includes(path.join(root, 'original.ts')),
    );
    assert.equal(workers.callCount, 0);
  });

  for (const kind of ['annotated', 'adjacent', 'inline'] as const) {
    it(`resolves a large ${kind} map in a worker`, async () => {
      const content = JSON.stringify({
        version: 3,
        sources: ['large.ts'],
        names: [],
        mappings: 'AAAA',
        sourcesContent: ['// bundled\n'.repeat(64 * 1024)],
      });
      const annotation =
        kind === 'inline'
          ? 'data:application/json;base64,' +
            Buffer.from(content).toString('base64')
          : 'large.js.map';
      const file = write(
        'large.js',
        kind === 'adjacent' ? '' : `//# sourceMappingURL=${annotation}\n`,
      );
      if (kind !== 'inline') write('large.js.map', content);

      const scriptReads = sinon
        .spy(fs.promises, 'open')
        .withArgs(sinon.match(/\.[cm]?js$/));
      const mainThreadDecoders = sinon.spy(sourceMap, 'SourceMapConsumer');
      const workers = sinon.spy(workerThreads, 'Worker');
      const debug = sinon.spy(logger, 'debug');
      const mapper = new ProfileSourceMapper(root, true);
      const profile = await buildMappedProfile(mapper, capture([[file, 1, 1]]));
      assert.ok(
        profile.stringTable.strings.includes(path.join(root, 'large.ts')),
      );
      assert.equal(mainThreadDecoders.callCount, 0);
      assert.equal(scriptReads.callCount, 1);
      assert.equal(workers.callCount, 1);
      const env = workers.firstCall.args[1]?.env;
      assert.ok(typeof env === 'object' && env.NODE_OPTIONS === '');
      assert.ok(debug.calledWithMatch('Source map lookup succeeded'));
    });
  }

  it('shares a worker across large lookups and releases it after overlapping captures', async () => {
    const first = write('first.js', '//# sourceMappingURL=first.map\n');
    const second = write('second.js', '//# sourceMappingURL=second.map\n');
    writeLargeMap('first');
    const secondMap = writeLargeMap('second');

    let releaseRead!: () => void;
    const firstReply = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    const open = fs.promises.open;
    sinon
      .stub(fs.promises, 'open')
      .callThrough()
      .withArgs(secondMap)
      .callsFake(async (...args) => {
        await firstReply;
        return open(...args);
      });

    let exits = 0;
    const Worker = workerThreads.Worker;
    const workers = sinon
      .stub(workerThreads, 'Worker')
      .callsFake((filename, options) => {
        const worker = new Worker(filename, options);
        worker.once('message', releaseRead);
        worker.once('exit', () => {
          exits++;
          releaseRead();
        });
        return worker;
      });

    const mapper = new ProfileSourceMapper(root);
    const wall = new PprofProfileBuilder();
    const heap = new PprofProfileBuilder();
    await Promise.all([
      prepare(
        mapper,
        capture([
          [first, 1, 1],
          [second, 1, 2],
        ]),
      ).visit(wall.visitor()),
      prepare(mapper, capture([[second, 1, 2]])).visit(heap.visitor()),
    ]);

    assert.equal(workers.callCount, 1);
    assert.equal(exits, 1);
    const wallFiles = wall.build().stringTable.strings;
    assert.ok(wallFiles.includes(path.join(root, 'first.ts')));
    assert.ok(wallFiles.includes(path.join(root, 'second.ts')));
    assert.ok(
      heap.build().stringTable.strings.includes(path.join(root, 'second.ts')),
    );
  });

  it('resolves the remaining maps after a worker exits during a lookup', async () => {
    const first = write('first.js', '//# sourceMappingURL=first.map\n');
    const second = write('second.js', '//# sourceMappingURL=second.map\n');
    writeLargeMap('first');
    writeLargeMap('second');

    const Worker = workerThreads.Worker;
    const workers = sinon
      .stub(workerThreads, 'Worker')
      .callsFake((filename, options) => {
        const worker = new Worker(filename, options);
        if (workers.callCount === 1) void worker.terminate();
        return worker;
      });

    const mappedProfile = await buildMappedProfile(
      root,
      capture([
        [first, 1, 1],
        [second, 1, 2],
      ]),
    );

    assert.equal(workers.callCount, 2);
    const files = mappedProfile.stringTable.strings;
    assert.equal(
      files.filter(file => file === first || file === second).length,
      1,
    );
    assert.equal(files.filter(file => file.endsWith('.ts')).length, 1);
  });

  it('discards embedded source text from basic and indexed lookup maps', async () => {
    const basic = {
      version: 3,
      sources: ['app.ts'],
      names: [],
      mappings: 'AAAA',
      sections: null,
    };
    const withSource = {...basic, sourcesContent: ['embedded code']};
    const offset = {line: 0, column: 0};
    const annotated = write('app.js', '//# sourceMappingURL=app.map\n');
    write('app.map', JSON.stringify(withSource));
    const adjacent = write('bundle.js', '');
    write(
      'bundle.js.map',
      `)]}'\n${JSON.stringify({version: 3, sections: [{offset, map: withSource}]})}`,
    );
    const createConsumer = sinon.spy(sourceMap, 'SourceMapConsumer');
    const mapper = new ProfileSourceMapper(root);

    for (const [file, expected] of [
      [annotated, basic],
      [adjacent, {version: 3, sections: [{offset, map: basic}]}],
    ] as const) {
      const mappedProfile = await buildMappedProfile(
        mapper,
        capture([[file, 1, 1]]),
      );
      assert.ok(
        mappedProfile.stringTable.strings.includes(path.join(root, 'app.ts')),
      );
      assert.deepEqual(createConsumer.lastCall.args[0], expected);
    }
  });

  it('reports a non-file annotation as missing after a worker lookup', async function () {
    if (process.platform === 'win32') this.skip();
    const file = write(
      'large.js',
      ' '.repeat(512 * 1024) + '//# sourceMappingURL=/dev/null\n',
    );
    const workers = sinon.spy(workerThreads, 'Worker');
    const output = new PprofProfileBuilder();
    const result = await prepare(
      new ProfileSourceMapper(root),
      capture([[file, 1, 1]]),
    ).visit(output.visitor());
    assert.deepEqual(result, {hasMissingMapFiles: true});
    assert.equal(workers.callCount, 1);
    assert.ok(output.build().stringTable.strings.includes(file));
  });

  const brokenMaps = [
    [
      'indexed',
      3,
      JSON.stringify({
        version: 3,
        sections: [
          {offset: {line: 0, column: 0}, map: JSON.parse(map('partial.ts'))},
          {
            offset: {line: 2, column: 0},
            map: JSON.parse(map('invalid.ts', undefined, '!')),
          },
        ],
      }),
    ],
    ['basic', 2, map('partial.ts', undefined, 'AAAA;AKAA')],
  ] as const;
  for (const [kind, invalidLine, content] of brokenMaps) {
    it(`falls back for all positions and caches the failure when a ${kind} map fails to decode`, async () => {
      const file = write('bundle.js', '//# sourceMappingURL=broken.map\n');
      const broken = write('broken.map', content);
      const mapper = new ProfileSourceMapper(root);
      const validSection = new PprofProfileBuilder();
      await prepare(mapper, capture([[file, 1, 1]])).visit(
        validSection.visitor(),
      );
      assert.ok(
        validSection
          .build()
          .stringTable.strings.includes(path.join(root, 'partial.ts')),
      );

      for (const lines of [
        [1, invalidLine],
        [invalidLine, 1],
      ]) {
        const mappedProfile = await buildMappedProfile(
          mapper,
          capture(lines.map(line => [file, line, 1])),
        );
        const strings = mappedProfile.stringTable.strings;
        assert.ok(strings.includes(file));
        assert.ok(!strings.includes(path.join(root, 'partial.ts')));
      }

      // The map cannot be decoded until it changes, so this mapper doesn't
      // read it again, and doesn't look for a sidecar written later. A new
      // mapper does.
      const mapReads = sinon.spy(fs.promises, 'open').withArgs(broken);
      write('bundle.js.map', map('fallback.ts', undefined, 'AAAA;AAAA;AAAA'));
      const lines = capture([
        [file, 1, 1],
        [file, invalidLine, 1],
      ]);
      const cached = await buildMappedProfile(mapper, lines);
      assert.ok(
        !cached.stringTable.strings.includes(path.join(root, 'fallback.ts')),
      );
      assert.equal(mapReads.callCount, 0);
      const fallback = await buildMappedProfile(root, lines);
      assert.ok(
        fallback.stringTable.strings.includes(path.join(root, 'fallback.ts')),
      );

      const repeated = await buildMappedProfile(
        mapper,
        capture([[file, 1, 1]]),
      );
      assert.deepEqual(repeated, validSection.build());
    });
  }

  it('remembers scripts whose maps it does not read', async () => {
    const excluded = write(
      'node_modules/dependency/index.js',
      '//# sourceMappingURL=index.js.map\n',
    );
    write('node_modules/dependency/index.js.map', map('dependency.ts'));
    const outside = path.join(path.dirname(root), 'outside.js');
    const files = [excluded, outside];
    const realpath = sinon.spy(fs.promises, 'realpath');
    const mapper = new ProfileSourceMapper(root);

    for (let round = 0; round < 2; round++) {
      const output = await buildMappedProfile(
        mapper,
        capture(files.map((file, index) => [file, 1, index + 1])),
      );
      for (const file of files) {
        assert.ok(output.stringTable.strings.includes(file));
      }
    }
    for (const file of files) {
      assert.equal(realpath.withArgs(file).callCount, 1);
    }
  });

  it('reads an annotated sidecar once when its map is broken', async () => {
    const file = write('broken.js', '//# sourceMappingURL=broken.js.map\n');
    const sidecar = write('broken.js.map', 'invalid JSON');
    const reads = sinon.spy(fs.promises, 'open');

    const output = await buildMappedProfile(root, capture([[file, 1, 1]]));
    assert.ok(output.stringTable.strings.includes(file));
    assert.equal(reads.withArgs(sidecar).callCount, 1);
  });

  it('maps an annotated map with an XSSI prefix', async () => {
    const file = write('xssi.js', '//# sourceMappingURL=xssi.js.map\n');
    write('xssi.js.map', ")]}'\n" + map('xssi.ts'));

    const output = await buildMappedProfile(root, capture([[file, 1, 1]]));
    assert.ok(output.stringTable.strings.includes(path.join(root, 'xssi.ts')));
  });

  it('evicts resolved positions when their text exceeds the cache limit', async () => {
    const first = write('first.js', '//# sourceMappingURL=first.js.map\n');
    const second = write('second.js', '//# sourceMappingURL=second.js.map\n');
    const third = write('third.js', '//# sourceMappingURL=third.js.map\n');
    const original = `${'source'.repeat(60_000)}.ts`;
    write('first.js.map', map(original));
    write('second.js.map', map(original));
    write('third.js.map', map(original));
    const scriptReads = sinon
      .spy(fs.promises, 'open')
      .withArgs(sinon.match(/\.[cm]?js$/));
    const mapper = new ProfileSourceMapper(root);

    for (const file of [first, second, third, first]) {
      const mappedProfile = await buildMappedProfile(
        mapper,
        capture([[file, 1, 1]]),
      );
      assert.ok(
        mappedProfile.stringTable.strings.includes(path.join(root, original)),
      );
    }
    assert.equal(scriptReads.callCount, 4);
  });

  it('evicts the least recently used positions first', async () => {
    const files = ['first', 'second', 'third'].map(name => {
      write(`${name}.js.map`, map(`${name}${'source'.repeat(60_000)}.ts`));
      return write(`${name}.js`, `//# sourceMappingURL=${name}.js.map\n`);
    });
    const [first, second, third] = files;
    const scriptReads = sinon
      .spy(fs.promises, 'open')
      .withArgs(sinon.match(/\.[cm]?js$/));
    const mapper = new ProfileSourceMapper(root);

    // The cache holds two of these positions. Using the first one again keeps
    // it cached when the third one evicts the second.
    for (const file of [first, second, first, third, first]) {
      await buildMappedProfile(mapper, capture([[file, 1, 1]]));
    }
    assert.deepEqual(
      scriptReads.getCalls().map(call => call.args[0]),
      [first, second, third],
    );
  });

  it('preserves callback order and visitor IDs for distinct mapped frames', async () => {
    const file = write('distinct.js', '//# sourceMappingURL=distinct.js.map\n');
    write('distinct.js.map', map('distinct.ts', undefined, 'AAAA;AACA'));
    const calls: Array<string | [string, number]> = [];
    const mapper = new ProfileSourceMapper(root);

    await prepare(
      mapper,
      capture([
        [file, 1, 1],
        [file, 2, 1],
      ]),
    ).visit({
      metadata() {
        calls.push('metadata');
      },
      frame(frame) {
        assert.equal(frame.file, path.join(root, 'distinct.ts'));
        assert.ok(frame.line !== undefined);
        calls.push(['frame', frame.line]);
        return 100 + frame.line;
      },
      stack(frames) {
        assert.equal(frames.length, 1);
        calls.push(['stack', frames[0]]);
        return 200 + frames[0];
      },
      sample(sample) {
        calls.push(['sample', sample.stackId]);
      },
      end() {
        calls.push('end');
      },
    });

    assert.deepEqual(calls, [
      'metadata',
      ['frame', 2],
      ['stack', 102],
      ['sample', 302],
      ['frame', 1],
      ['stack', 101],
      ['sample', 301],
      'end',
    ]);
  });

  it('matches eager output for adjacent, inline and missing maps', async () => {
    const main = write('main.js', '//# sourceMappingURL=main.js.map\n');
    write('main.js.map', map('main.ts'));
    const fallback = write(
      'fallback.mjs',
      '//# sourceMappingURL=missing.mjs.map\n',
    );
    write('fallback.mjs.map', map('fallback.ts'));
    const adjacent = write('adjacent.js', '');
    write('adjacent.js.map', map('adjacent.ts', '../missing/adjacent.js'));
    const inline = write(
      'inline.js',
      `//# sourceMappingURL=data:application/json,${encodeURIComponent(map('inline.ts'))}\n`,
    );
    const missing = write(
      'missing.js',
      '//# sourceMappingURL=missing.js.map\n',
    );
    const files: Array<[string, number, number]> = [
      [main, 1, 1],
      [main, 2, 1],
      [pathToFileURL(fallback).href, 1, 3],
      [inline, 2, 4],
      [missing, 1, 5],
      [write('plain.js', ''), 1, 6],
      [adjacent, 1, 7],
    ];

    const eager = new PprofProfileBuilder({columnNumbers: 'emit'});
    await capture(files)
      .withSourceMapper(await SourceMapper.create([root]))
      .visit(eager.visitor());

    const mapper = new ProfileSourceMapper(root);
    const output = new PprofProfileBuilder({columnNumbers: 'emit'});
    const second = new PprofProfileBuilder({columnNumbers: 'emit'});
    const directoryReads = sinon.spy(fs.promises, 'opendir');
    const results = await Promise.all([
      prepare(mapper, capture(files)).visit(output.visitor()),
      prepare(mapper, capture(files)).visit(second.visitor()),
    ]);
    assert.deepEqual(results, [
      {hasMissingMapFiles: true},
      {hasMissingMapFiles: true},
    ]);
    assert.deepEqual(output.build(), eager.build());
    assert.deepEqual(second.build(), eager.build());
    assert.equal(directoryReads.callCount, 0);
  });

  it('keeps generated positions for malformed maps and excluded scripts', async () => {
    const broken = write('broken.js', '//# sourceMappingURL=broken.js.map\n');
    const valid = write('good.js', '//# sourceMappingURL=good.js.map\n');
    const excluded = write(
      'node_modules/ignored.js',
      '//# sourceMappingURL=ignored.js.map\n',
    );
    write('broken.js.map', map('broken.ts', undefined, '!'));
    write('good.js.map', map('good.ts'));
    write('node_modules/ignored.js.map', map('ignored.ts'));
    const output = new PprofProfileBuilder();
    const files: Array<[string, number, number]> = [
      [broken, 1, 1],
      [valid, 1, 2],
      [excluded, 1, 3],
      ['node:internal/process/task_queues', 1, 4],
    ];

    const mapper = new ProfileSourceMapper(root, true);
    const result = await prepare(mapper, capture(files)).visit(
      output.visitor(),
    );
    assert.deepEqual(result, {hasMissingMapFiles: false});
    const strings = output.build().stringTable.strings;
    assert.ok(strings.includes(broken));
    assert.ok(strings.includes(excluded));
    assert.ok(strings.includes(path.join(root, 'good.ts')));
    assert.ok(!strings.includes(path.join(root, 'broken.ts')));
    assert.ok(!strings.includes(path.join(root, 'node_modules/ignored.ts')));
  });
});

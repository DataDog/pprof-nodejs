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
import * as os from 'node:os';
import * as path from 'node:path';

import * as sinon from 'sinon';

import {
  CapturedProfile,
  PprofProfileBuilder,
  ProfileSourceMapper,
  SourceMapper,
} from '../src';
import {
  TimeProfileNormalizerOptions,
  visitTimeProfile,
} from '../src/profile-normalizer';
import {TimeProfileNode} from '../src/v8-types';

function capture(
  files: Array<
    [file: string, line: number, scriptId: number, hitCount?: number]
  >,
  options: Partial<TimeProfileNormalizerOptions> = {},
): CapturedProfile {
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
    visit: visitor =>
      visitTimeProfile(profile, visitor, {intervalMicros: 1_000, ...options}),
  };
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

describe('ProfileSourceMapper', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pprof-profile-maps-'));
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

  it('snapshots labels before reading the sampled annotated maps', async () => {
    const file = write('bundle.cjs', '//# sourceMappingURL=bundle.cjs.map\n');
    write('bundle.cjs.map', map('bundle.ts'));
    write('unrelated.js.map', 'invalid JSON');
    const dependency = write('node_modules/dependency.cjs', '');
    const unused = write(
      'unused.cjs',
      '//# sourceMappingURL=missing.cjs.map\n',
    );
    const directoryReads = sinon.spy(fs.promises, 'opendir');
    const scriptReads = sinon.spy(fs.promises, 'open');
    let label = 'at capture';
    const mapper = new ProfileSourceMapper(root);
    const pending = mapper.prepare(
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
    assert.ok(strings.includes('at capture'));
    assert.ok(strings.includes(path.join(root, 'bundle.ts')));
    assert.ok(!strings.includes('after capture'));
    assert.equal(directoryReads.callCount, 0);
    assert.equal(scriptReads.callCount, 1);
    const repeat = new PprofProfileBuilder();
    await mapper
      .prepare(
        capture([
          [file, 1, 1],
          [file, 3, 1],
        ]),
      )
      .visit(repeat.visitor());
    assert.ok(
      repeat.build().stringTable.strings.includes(path.join(root, 'bundle.ts')),
    );
    assert.equal(scriptReads.callCount, 1);
    await assert.rejects(
      pending.visit(new PprofProfileBuilder().visitor()),
      /only be visited once/,
    );
  });

  it('finds a new adjacent sidecar after the fallback index was built', async () => {
    const file = write('late.cjs', '');
    const mapper = new ProfileSourceMapper(root);
    const directoryReads = sinon.spy(fs.promises, 'opendir');
    const before = new PprofProfileBuilder();
    await mapper.prepare(capture([[file, 1, 1]])).visit(before.visitor());
    assert.ok(before.build().stringTable.strings.includes(file));

    write('late.cjs.map', map('late.ts'));
    const after = new PprofProfileBuilder();
    await mapper.prepare(capture([[file, 1, 1]])).visit(after.visitor());
    assert.ok(
      after.build().stringTable.strings.includes(path.join(root, 'late.ts')),
    );
    assert.equal(directoryReads.callCount, 1);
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
    it(`falls back for all positions when a cached ${kind} map fails to decode`, async () => {
      const file = write('bundle.js', '//# sourceMappingURL=broken.map\n');
      write('broken.map', content);
      const mapper = new ProfileSourceMapper(root);
      const validSection = new PprofProfileBuilder();
      await mapper
        .prepare(capture([[file, 1, 1]]))
        .visit(validSection.visitor());
      assert.ok(
        validSection
          .build()
          .stringTable.strings.includes(path.join(root, 'partial.ts')),
      );

      for (const lines of [
        [1, invalidLine],
        [invalidLine, 1],
      ]) {
        const builder = new PprofProfileBuilder();
        await mapper
          .prepare(capture(lines.map(line => [file, line, 1])))
          .visit(builder.visitor());
        const strings = builder.build().stringTable.strings;
        assert.ok(strings.includes(file));
        assert.ok(!strings.includes(path.join(root, 'partial.ts')));
      }

      write('bundle.js.map', map('fallback.ts', undefined, 'AAAA;AAAA;AAAA'));
      const fallback = new PprofProfileBuilder();
      await mapper
        .prepare(
          capture([
            [file, 1, 1],
            [file, invalidLine, 1],
          ]),
        )
        .visit(fallback.visitor());
      assert.ok(
        fallback
          .build()
          .stringTable.strings.includes(path.join(root, 'fallback.ts')),
      );

      const repeated = new PprofProfileBuilder();
      await mapper.prepare(capture([[file, 1, 1]])).visit(repeated.visitor());
      assert.deepEqual(repeated.build(), validSection.build());
    });
  }

  it('evicts resolved positions when their text exceeds the cache limit', async () => {
    const first = write('first.js', '//# sourceMappingURL=first.js.map\n');
    const second = write('second.js', '//# sourceMappingURL=second.js.map\n');
    const original = `${'source'.repeat(100_000)}.ts`;
    write('first.js.map', map(original));
    write('second.js.map', map(original));
    const scriptReads = sinon.spy(fs.promises, 'open');
    const mapper = new ProfileSourceMapper(root);

    for (const file of [first, second, first]) {
      const builder = new PprofProfileBuilder();
      await mapper.prepare(capture([[file, 1, 1]])).visit(builder.visitor());
      assert.ok(
        builder.build().stringTable.strings.includes(path.join(root, original)),
      );
    }
    assert.equal(scriptReads.callCount, 3);
  });

  it('matches eager output for fallback, inline and missing maps', async () => {
    const main = write('main.js', '//# sourceMappingURL=main.js.map\n');
    const other = write('other.js', '');
    write('main.js.map', map('shared.ts', 'other.js'));
    const renamed = write(
      'renamed.mjs',
      '//# sourceMappingURL=missing.mjs.map\n',
    );
    write('maps/name.js.map', map('../renamed.ts', '../renamed.mjs'));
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
      [other, 1, 2],
      [`file://${renamed}`, 1, 3],
      [inline, 2, 4],
      [missing, 1, 5],
      [write('plain.js', ''), 1, 6],
      [adjacent, 1, 7],
    ];

    const eager = new PprofProfileBuilder({columnNumbers: 'emit'});
    capture(files, {sourceMapper: await SourceMapper.create([root])}).visit(
      eager.visitor(),
    );

    const mapper = new ProfileSourceMapper(root);
    const output = new PprofProfileBuilder({columnNumbers: 'emit'});
    const second = new PprofProfileBuilder({columnNumbers: 'emit'});
    const directoryReads = sinon.spy(fs.promises, 'opendir');
    const results = await Promise.all([
      mapper.prepare(capture(files)).visit(output.visitor()),
      mapper.prepare(capture(files)).visit(second.visitor()),
    ]);
    assert.deepEqual(results, [
      {hasMissingMapFiles: true},
      {hasMissingMapFiles: true},
    ]);
    assert.deepEqual(output.build(), eager.build());
    assert.deepEqual(second.build(), eager.build());
    assert.equal(directoryReads.callCount, 2);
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
    const result = await mapper.prepare(capture(files)).visit(output.visitor());
    assert.deepEqual(result, {hasMissingMapFiles: false});
    const strings = output.build().stringTable.strings;
    assert.ok(strings.includes(broken));
    assert.ok(strings.includes(excluded));
    assert.ok(strings.includes(path.join(root, 'good.ts')));
    assert.ok(!strings.includes(path.join(root, 'broken.ts')));
    assert.ok(!strings.includes(path.join(root, 'node_modules/ignored.ts')));
  });
});

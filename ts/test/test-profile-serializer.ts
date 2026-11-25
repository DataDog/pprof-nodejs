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
import * as sinon from 'sinon';
import * as tmp from 'tmp';

import {
  NON_JS_THREADS_FUNCTION_NAME,
  PprofProfileBuilder,
  serializeHeapProfile,
  serializeTimeProfile,
} from '../src/profile-serializer';
import {visitTimeProfile} from '../src/profile-normalizer';
import {SourceMapper} from '../src/sourcemapper/sourcemapper';
import {Label, Profile} from 'pprof-format';
import {
  AllocationProfileNodeWithStats,
  AllocationWithStats,
  TimeProfile,
  TimeProfileNode,
} from '../src/v8-types';
import {
  anonymousFunctionHeapProfile,
  getAndVerifyPresence,
  getAndVerifyString,
  heapProfile,
  heapSourceProfile,
  labelEncodingProfile,
  mapDirPath,
  timeProfile,
  timeSourceProfile,
  v8AnonymousFunctionHeapProfile,
  v8HeapGeneratedProfile,
  v8HeapProfile,
  v8TimeGeneratedProfile,
  v8TimeProfile,
} from './profiles-for-tests';

const assert = require('assert');

function getNonJSThreadsSample(profile: Profile): number[] | null {
  for (const sample of profile.sample!) {
    const locationId = sample.locationId[0];
    const location = getAndVerifyPresence(
      profile.location!,
      locationId as number,
    );
    const functionId = location.line![0].functionId;
    const fn = getAndVerifyPresence(profile.function!, functionId as number);
    const fn_name = profile.stringTable.strings[fn.name as number];
    if (fn_name === NON_JS_THREADS_FUNCTION_NAME) {
      return sample.value as number[];
    }
  }

  return null;
}

describe('profile-serializer', () => {
  let dateStub: sinon.SinonStub<[], number>;

  before(() => {
    dateStub = sinon.stub(Date, 'now').returns(0);
  });
  after(() => {
    dateStub.restore();
  });

  describe('serializeTimeProfile', () => {
    it('should produce expected profile', () => {
      const timeProfileOut = serializeTimeProfile(v8TimeProfile, 1000);
      assert.deepEqual(timeProfileOut, timeProfile);
    });

    it('does not pack the column for frames without a missing source map, even when columnNumbers is "pack"', () => {
      // Packing is scoped to frames whose source map was declared but missing
      // (dd:has-missing-map-files) — the ones bound for server-side
      // unminification. A frame that never went through a missing map (here:
      // no source mapper at all) keeps its plain line even under 'pack', so
      // profiles that skip server-side unminification never carry packed lines.
      const leaf = {
        name: 'alpha',
        scriptName: '/opt/app/.next/server/chunks/58844.js',
        scriptId: 1,
        lineNumber: 1,
        columnNumber: 15665,
        hitCount: 3,
        children: [],
      };
      const bundleProfile: TimeProfile = {
        startTime: 0,
        endTime: 10 * 1000 * 1000,
        hasCpuTime: true,
        nonJSThreadsCpuTime: 0,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [leaf],
        },
      };

      const lineOf = (profile: Profile) => {
        const location = profile.location![0];
        return BigInt(location.line![0].line);
      };

      // Neither 'drop' (default) nor 'pack' packs the column when there is no
      // missing source map — there is no server-side unminification to feed.
      assert.strictEqual(lineOf(serializeTimeProfile(bundleProfile, 1000)), 1n);
      assert.strictEqual(
        lineOf(
          serializeTimeProfile(
            bundleProfile,
            1000,
            undefined,
            false,
            undefined,
            [],
            'pack',
          ),
        ),
        1n,
      );
    });

    it('should omit non-jS threads CPU time when profile has no CPU time', () => {
      const timeProfile: TimeProfile = {
        startTime: 0,
        endTime: 10 * 1000 * 1000,
        hasCpuTime: false,
        nonJSThreadsCpuTime: 1000,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [],
        },
      };
      const timeProfileOut = serializeTimeProfile(timeProfile, 1000);
      assert.equal(getNonJSThreadsSample(timeProfileOut), null);
      const timeProfileOutWithLabels = serializeTimeProfile(
        timeProfile,
        1000,
        undefined,
        false,
        () => {
          return {foo: 'bar'};
        },
      );
      assert.equal(getNonJSThreadsSample(timeProfileOutWithLabels), null);
    });

    it('should omit non-jS threads CPU time when it is zero', () => {
      const timeProfile: TimeProfile = {
        startTime: 0,
        endTime: 10 * 1000 * 1000,
        hasCpuTime: true,
        nonJSThreadsCpuTime: 0,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [],
        },
      };
      const timeProfileOut = serializeTimeProfile(timeProfile, 1000);
      assert.equal(getNonJSThreadsSample(timeProfileOut), null);
      const timeProfileOutWithLabels = serializeTimeProfile(
        timeProfile,
        1000,
        undefined,
        false,
        () => {
          return {foo: 'bar'};
        },
      );
      assert.equal(getNonJSThreadsSample(timeProfileOutWithLabels), null);
    });

    it('should produce Non-JS thread sample with zero wall time', () => {
      const timeProfile: TimeProfile = {
        startTime: 0,
        endTime: 10 * 1000 * 1000,
        hasCpuTime: true,
        nonJSThreadsCpuTime: 1000,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [],
        },
      };
      const timeProfileOut = serializeTimeProfile(timeProfile, 1000);
      const values = getNonJSThreadsSample(timeProfileOut);
      assert.notEqual(values, null);
      assert.equal(values![0], 0);
      assert.equal(values![1], 0);
      assert.equal(values![2], 1000);
      const timeProfileOutWithLabels = serializeTimeProfile(
        timeProfile,
        1000,
        undefined,
        false,
        () => {
          return {foo: 'bar'};
        },
      );
      const valuesWithLabels = getNonJSThreadsSample(timeProfileOutWithLabels);
      assert.notEqual(valuesWithLabels, null);
      assert.equal(valuesWithLabels![0], 0);
      assert.equal(valuesWithLabels![1], 0);
      assert.equal(valuesWithLabels![2], 1000);
    });
  });

  describe('frame identity', () => {
    const makeProfile = (children: TimeProfileNode[]): TimeProfile => ({
      startTime: 0,
      endTime: 10 * 1000 * 1000,
      topDownRoot: {
        name: '(root)',
        scriptName: 'root',
        scriptId: 0,
        lineNumber: 0,
        columnNumber: 0,
        hitCount: 0,
        children,
      },
    });
    const leaf = (props: Partial<TimeProfileNode>): TimeProfileNode => ({
      name: 'foo',
      scriptName: 'script.js',
      scriptId: 1,
      lineNumber: 1,
      columnNumber: 1,
      hitCount: 1,
      children: [],
      ...props,
    });

    it('should keep frames from different original files apart', () => {
      // One generated script whose two positions map to different original
      // files, with the same function name and position
      const sourceMapper = {
        mappingInfo: (loc: {line: number}) => ({
          file: loc.line === 1 ? '/app/a.ts' : '/app/b.ts',
          line: 1,
          column: 1,
          name: 'render',
        }),
      } as unknown as SourceMapper;
      const profile = serializeTimeProfile(
        makeProfile([
          leaf({scriptId: 42, lineNumber: 1, columnNumber: 5}),
          leaf({scriptId: 42, lineNumber: 2, columnNumber: 5}),
        ]),
        1000,
        sourceMapper,
      );
      const strings = profile.stringTable.strings;
      assert.deepStrictEqual(
        profile.function.map(f => strings[Number(f.filename)]).sort(),
        ['/app/a.ts', '/app/b.ts'],
      );
      assert.strictEqual(profile.location.length, 2);
    });

    it('should keep named and anonymous functions apart', () => {
      // A function named like an anonymous function's position
      const profile = serializeTimeProfile(
        makeProfile([
          leaf({name: '1:1', lineNumber: 5, columnNumber: 5}),
          leaf({name: '', lineNumber: 1, columnNumber: 1}),
        ]),
        1000,
      );
      const strings = profile.stringTable.strings;
      assert.deepStrictEqual(
        profile.function.map(f => strings[Number(f.name)]).sort(),
        ['(anonymous:L#1:C#1)', '1:1'],
      );
    });
  });

  describe('label builder', () => {
    it('should accept strings, numbers, and bigints', () => {
      const profileOut = serializeTimeProfile(labelEncodingProfile, 1000);
      const st = profileOut.stringTable;
      assert.deepEqual(profileOut.sample[0].label, [
        new Label({key: st.dedup('someStr'), str: st.dedup('foo')}),
        new Label({key: st.dedup('someNum'), num: 42}),
        new Label({key: st.dedup('someBigint'), num: 18446744073709551557n}),
      ]);
    });

    it('shares cached labels without changing label values or order', () => {
      const values = [42, 42n, 42n, 42, 'same', 'same'];
      const zeroValues = ['', 0n, NaN, -0, '', 0];
      const {topDownRoot} = labelEncodingProfile;
      const leaf: TimeProfileNode = {
        ...topDownRoot.children[0],
        hitCount: values.length,
        contexts: values.map((value, index) => ({
          context: {cached: value, zero: zeroValues[index], uncached: 'same'},
          timestamp: BigInt(index + 1),
        })),
      };
      const profile = serializeTimeProfile(
        {
          ...labelEncodingProfile,
          topDownRoot: {...topDownRoot, children: [leaf]},
        },
        1000,
        undefined,
        false,
        undefined,
        ['cached', 'zero'],
      );
      const labels = profile.sample.map(sample => sample.label);
      const strings = profile.stringTable.strings;
      assert.deepStrictEqual(
        labels.map(sample =>
          sample.map(label => [
            strings[Number(label.key)],
            strings[Number(label.str)],
            label.num,
          ]),
        ),
        values.map(value => [
          [
            'cached',
            typeof value === 'string' ? value : '',
            typeof value === 'string' ? 0 : value,
          ],
          ['zero', '', 0],
          ['uncached', 'same', 0],
        ]),
      );
      assert.strictEqual(labels[0][0], labels[3][0]);
      assert.notStrictEqual(labels[1][0], labels[2][0]);
      assert.strictEqual(labels[4][0], labels[5][0]);
      assert.ok(labels.every(sample => sample[1] === labels[0][1]));
      assert.strictEqual(
        new Set(labels.map(sample => sample[2])).size,
        values.length,
      );
    });
  });

  describe('serializeHeapProfile', () => {
    it('should produce expected profile', () => {
      const heapProfileOut = serializeHeapProfile(v8HeapProfile, 0, 512 * 1024);
      assert.deepEqual(heapProfileOut, heapProfile);
    });
    it('does not pack the column without a missing source map, even when columnNumbers is "pack"', () => {
      // Packing is scoped to frames with a missing source map (bound for
      // server-side unminification). v8HeapProfile has no source mapper, so no
      // frame is missing a map and lines stay plain under both 'drop' and 'pack'.
      const packed = serializeHeapProfile(
        v8HeapProfile,
        0,
        512 * 1024,
        undefined,
        undefined,
        undefined,
        false,
        'pack',
      );
      for (const location of packed.location!) {
        assert.strictEqual(
          BigInt(location.line![0].line) >> 32n,
          0n,
          'column must not be packed without a missing source map',
        );
      }
      const dropped = serializeHeapProfile(v8HeapProfile, 0, 512 * 1024);
      for (const location of dropped.location!) {
        assert.strictEqual(BigInt(location.line![0].line) >> 32n, 0n);
      }
    });
    it('should produce expected profile when there is anonymous function', () => {
      const heapProfileOut = serializeHeapProfile(
        v8AnonymousFunctionHeapProfile,
        0,
        512 * 1024,
      );
      assert.deepEqual(heapProfileOut, anonymousFunctionHeapProfile);
    });
    it('should emit in-use and allocation values when allocations are enabled', () => {
      const prof: AllocationProfileNodeWithStats = {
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
      const heapProfileOut = serializeHeapProfile(
        prof,
        0,
        512 * 1024,
        undefined,
        undefined,
        undefined,
        true,
      );
      const sampleTypeNames = heapProfileOut.sampleType.map(
        sampleType =>
          heapProfileOut.stringTable.strings[Number(sampleType.type)],
      );
      assert.deepEqual(sampleTypeNames, [
        'inuse_objects',
        'alloc_objects',
        'inuse_space',
        'alloc_space',
      ]);
      assert.deepEqual(heapProfileOut.sample[0].value, [4, 10, 400, 1000]);
    });

    it('should throw when allocation values are missing in allocation mode', () => {
      assert.throws(
        () => {
          serializeHeapProfile(
            {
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
                      // allocObjects/allocSpaceBytes intentionally missing
                    } as AllocationWithStats,
                  ],
                  children: [],
                },
              ],
            },
            0,
            512 * 1024,
            undefined,
            undefined,
            undefined,
            true,
          );
        },
        (err: Error) => {
          return err.message === 'Allocation profile is missing allocObjects.';
        },
      );
    });
  });

  describe('source map specified', () => {
    let sourceMapper: SourceMapper;
    before(async () => {
      sourceMapper = await SourceMapper.create([mapDirPath]);
    });

    describe('serializeHeapProfile', () => {
      it('should produce expected profile', () => {
        const heapProfileOut = serializeHeapProfile(
          v8HeapGeneratedProfile,
          0,
          512 * 1024,
          undefined,
          sourceMapper,
        );
        assert.deepEqual(heapProfileOut, heapSourceProfile);
      });
    });

    describe('serializeTimeProfile', () => {
      it('should produce expected profile', () => {
        const timeProfileOut = serializeTimeProfile(
          v8TimeGeneratedProfile,
          1000,
          sourceMapper,
        );
        assert.deepEqual(timeProfileOut, timeSourceProfile);
      });
    });

    after(() => {
      tmp.setGracefulCleanup();
    });
  });

  describe('missing source map file reporting', () => {
    let sourceMapper: SourceMapper;
    let missingJsPath: string;

    before(async () => {
      const fs = await import('fs');
      const path = await import('path');
      const testDir = tmp.dirSync().name;
      missingJsPath = path.join(testDir, 'missing-map.js');
      // JS file that declares a sourceMappingURL but the map file doesn't exist.
      fs.writeFileSync(
        missingJsPath,
        '//# sourceMappingURL=nonexistent.js.map\n',
      );
      sourceMapper = await SourceMapper.create([testDir]);
    });

    function makeSingleNodeTimeProfile(scriptName: string) {
      return {
        startTime: 0,
        endTime: 1000000,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [
            {
              name: 'foo',
              scriptName,
              scriptId: 1,
              lineNumber: 1,
              columnNumber: 1,
              hitCount: 1,
              children: [],
            },
          ],
        },
      };
    }

    function assertHasMissingMapToken(profile: Profile) {
      const st = profile.stringTable;
      const tokenId = st.dedup('dd:has-missing-map-files');
      const comments = profile.comment as number[];
      assert.ok(
        Array.isArray(comments) && comments.includes(tokenId),
        'expected dd:has-missing-map-files token in profile comments',
      );
    }

    it('serializeTimeProfile emits missing-map token when a map is declared but absent', () => {
      const profile = serializeTimeProfile(
        makeSingleNodeTimeProfile(missingJsPath),
        1000,
        sourceMapper,
      );
      assertHasMissingMapToken(profile);
    });

    it('packs the column for a missing-map frame when columnNumbers is "pack"', () => {
      // The frame's map is declared but missing, so it is bound for server-side
      // unminification (same condition as the missing-map token). Its generated
      // column (1) is packed into the high 32 bits of the emitted line.
      const profile = serializeTimeProfile(
        makeSingleNodeTimeProfile(missingJsPath),
        1000,
        sourceMapper,
        false,
        undefined,
        [],
        'pack',
      );
      assertHasMissingMapToken(profile);
      assert.strictEqual(
        BigInt(profile.location![0].line![0].line),
        (1n << 32n) | 1n,
      );
    });

    it('emits the real column in the pprof Line.column field and keeps the line plain when columnNumbers is "emit"', () => {
      // 'emit' never packs: the line field stays plain and the generated column
      // (1) is written to the dedicated pprof Line.column field. The backend
      // performs the line/column packing itself for Node.js profiles.
      const profile = serializeTimeProfile(
        makeSingleNodeTimeProfile(missingJsPath),
        1000,
        sourceMapper,
        false,
        undefined,
        [],
        'emit',
      );
      assertHasMissingMapToken(profile);
      const line = profile.location![0].line![0];
      assert.strictEqual(BigInt(line.line), 1n);
      assert.strictEqual(BigInt(line.column), 1n);
    });

    it('does not carry a column under "emit" for a frame with no missing map', () => {
      // 'emit' is scoped to the same frames as 'pack': only those whose map was
      // declared but missing locally. With no source mapper the frame is neither
      // resolved nor flagged missing, so no column is emitted (Line.column
      // defaults to 0) and the line stays plain.
      const profile = serializeTimeProfile(
        makeSingleNodeTimeProfile(missingJsPath),
        1000,
        undefined,
        false,
        undefined,
        [],
        'emit',
      );
      assert.ok(
        !profile.comment || profile.comment.length === 0,
        'expected no missing-map token without a source mapper',
      );
      const line = profile.location![0].line![0];
      assert.strictEqual(BigInt(line.line), 1n);
      assert.strictEqual(BigInt(line.column), 0n);
    });

    it('leaves a missing-map frame line plain under the default "drop"', () => {
      const profile = serializeTimeProfile(
        makeSingleNodeTimeProfile(missingJsPath),
        1000,
        sourceMapper,
      );
      assert.strictEqual(BigInt(profile.location![0].line![0].line), 1n);
    });

    it('serializeHeapProfile emits missing-map token when a map is declared but absent', () => {
      // serialize() iterates root.children, so the node with allocations must
      // be a child of the root passed to serializeHeapProfile.
      const heapNode = {
        name: '(root)',
        scriptName: '',
        scriptId: 0,
        lineNumber: 0,
        columnNumber: 0,
        allocations: [],
        children: [
          {
            name: 'foo',
            scriptName: missingJsPath,
            scriptId: 1,
            lineNumber: 1,
            columnNumber: 1,
            allocations: [{sizeBytes: 100, count: 1}],
            children: [],
          },
        ],
      };
      const profile = serializeHeapProfile(
        heapNode,
        0,
        512 * 1024,
        undefined,
        sourceMapper,
      );
      assertHasMissingMapToken(profile);
    });

    it('does not emit missing-map token when no source mapper is used', () => {
      const profile = serializeTimeProfile(
        makeSingleNodeTimeProfile(missingJsPath),
        1000,
      );
      assert.ok(
        !profile.comment || profile.comment.length === 0,
        'expected no comments when no source mapper is provided',
      );
    });

    it('does not emit missing-map token when all maps are found', () => {
      const {
        mapDirPath,
        v8TimeGeneratedProfile,
      } = require('./profiles-for-tests');
      return SourceMapper.create([mapDirPath]).then(sm => {
        const profile = serializeTimeProfile(v8TimeGeneratedProfile, 1000, sm);
        assert.ok(
          !profile.comment || profile.comment.length === 0,
          'expected no comments when all maps are resolved',
        );
      });
    });

    after(() => {
      tmp.setGracefulCleanup();
    });
  });

  describe('source map with column 0 (LineTick simulation)', () => {
    // This tests the LEAST_UPPER_BOUND fallback for when V8's LineTick
    // doesn't provide column information (column=0)
    let sourceMapper: SourceMapper;
    let testMapDir: string;

    // Line in source.ts that the first call maps to (column 10)
    const FIRST_CALL_SOURCE_LINE = 100;
    // Line in source.ts that the second call maps to (column 25)
    const SECOND_CALL_SOURCE_LINE = 200;

    before(async () => {
      // Create a source map simulating: return fib(n-1) + fib(n-2)
      // Same function called twice on the same line at different columns
      testMapDir = tmp.dirSync().name;
      const {SourceMapGenerator} = await import('source-map');
      const fs = await import('fs');
      const path = await import('path');

      const mapGen = new SourceMapGenerator({file: 'generated.js'});

      // First fib() call at column 10 -> maps to source line 100
      mapGen.addMapping({
        source: path.join(testMapDir, 'source.ts'),
        name: 'fib',
        generated: {line: 5, column: 10},
        original: {line: FIRST_CALL_SOURCE_LINE, column: 0},
      });

      // Second fib() call at column 25 -> maps to source line 200
      mapGen.addMapping({
        source: path.join(testMapDir, 'source.ts'),
        name: 'fib',
        generated: {line: 5, column: 25},
        original: {line: SECOND_CALL_SOURCE_LINE, column: 0},
      });

      fs.writeFileSync(
        path.join(testMapDir, 'generated.js.map'),
        mapGen.toString(),
      );
      fs.writeFileSync(path.join(testMapDir, 'generated.js'), '');

      sourceMapper = await SourceMapper.create([testMapDir]);
    });

    it('should map column 0 to first mapping on line (LEAST_UPPER_BOUND fallback)', () => {
      const path = require('path');
      // Simulate LineTick entry with column=0 (no column info from V8 < 14)
      // This is the fallback behavior when LineTick.column is not available
      const childNode: TimeProfileNode = {
        name: 'fib',
        scriptName: path.join(testMapDir, 'generated.js'),
        scriptId: 1,
        lineNumber: 5,
        columnNumber: 0, // LineTick has no column in V8 < 14
        hitCount: 1,
        children: [],
      };
      const v8Profile: TimeProfile = {
        startTime: 0,
        endTime: 1000000,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [childNode],
        },
      };

      const profile = serializeTimeProfile(v8Profile, 1000, sourceMapper);

      assert.strictEqual(profile.location!.length, 1);
      const loc = profile.location![0];
      const line = loc.line![0];
      const func = getAndVerifyPresence(
        profile.function!,
        line.functionId as number,
      );
      const filename = getAndVerifyString(
        profile.stringTable,
        func,
        'filename',
      );

      // Should be mapped to source.ts
      assert.ok(
        filename.includes('source.ts'),
        `Expected source.ts but got ${filename}`,
      );
      // With column 0 and LEAST_UPPER_BOUND, should map to FIRST mapping (line 100)
      assert.strictEqual(
        line.line,
        FIRST_CALL_SOURCE_LINE,
        'Column 0 should use LEAST_UPPER_BOUND to find first mapping on line',
      );
    });

    it('should map to second call when column points to it (V8 14+ with LineTick.column)', () => {
      const path = require('path');
      // Simulate V8 14+ behavior where LineTick has actual column data
      // Column 26 is after the second mapping at column 25
      const childNode: TimeProfileNode = {
        name: 'fib',
        scriptName: path.join(testMapDir, 'generated.js'),
        scriptId: 1,
        lineNumber: 5,
        columnNumber: 26, // V8 14+ provides actual column from LineTick
        hitCount: 1,
        children: [],
      };
      const v8Profile: TimeProfile = {
        startTime: 0,
        endTime: 1000000,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [childNode],
        },
      };

      const profile = serializeTimeProfile(v8Profile, 1000, sourceMapper);

      assert.strictEqual(profile.location!.length, 1);
      const loc = profile.location![0];
      const line = loc.line![0];

      // Column 26 with GREATEST_LOWER_BOUND should map to second call (line 200)
      assert.strictEqual(
        line.line,
        SECOND_CALL_SOURCE_LINE,
        'Column 26 should use GREATEST_LOWER_BOUND to find mapping at column 25',
      );
    });

    it('should map to first call when column points to it (V8 14+ with LineTick.column)', () => {
      const path = require('path');
      // Simulate V8 14+ behavior where LineTick has actual column data
      // Column 11 is after the first mapping at column 10 but before second at 25
      const childNode: TimeProfileNode = {
        name: 'fib',
        scriptName: path.join(testMapDir, 'generated.js'),
        scriptId: 1,
        lineNumber: 5,
        columnNumber: 11, // V8 14+ provides actual column from LineTick
        hitCount: 1,
        children: [],
      };
      const v8Profile: TimeProfile = {
        startTime: 0,
        endTime: 1000000,
        topDownRoot: {
          name: '(root)',
          scriptName: 'root',
          scriptId: 0,
          lineNumber: 0,
          columnNumber: 0,
          hitCount: 0,
          children: [childNode],
        },
      };

      const profile = serializeTimeProfile(v8Profile, 1000, sourceMapper);

      assert.strictEqual(profile.location!.length, 1);
      const loc = profile.location![0];
      const line = loc.line![0];

      // Column 11 with GREATEST_LOWER_BOUND should map to first call (line 100)
      assert.strictEqual(
        line.line,
        FIRST_CALL_SOURCE_LINE,
        'Column 11 should use GREATEST_LOWER_BOUND to find mapping at column 10',
      );
    });
  });

  describe('PprofProfileBuilder', () => {
    it('builds the same profile as serializeTimeProfile', () => {
      const sourceMapper = new SourceMapper();
      sinon.stub(sourceMapper, 'mappingInfo').callsFake(frame => ({
        ...frame,
        column: 17,
        missingMapFile: true,
      }));
      const builder = new PprofProfileBuilder({columnNumbers: 'emit'});
      visitTimeProfile(v8TimeProfile, builder.visitor(), {
        intervalMicros: 1000,
        sourceMapper,
      });
      const expected = serializeTimeProfile(
        v8TimeProfile,
        1000,
        sourceMapper,
        false,
        undefined,
        [],
        'emit',
      );
      const profile = builder.build();
      assert.ok(
        profile.location.some(location =>
          location.line.some(line => Number(line.column) === 17),
        ),
      );
      assert.deepStrictEqual(profile.encode(), expected.encode());
    });

    it('can build again after callers change the returned profile arrays', () => {
      const builder = new PprofProfileBuilder();
      visitTimeProfile(v8TimeProfile, builder.visitor(), {
        intervalMicros: 1000,
      });
      const profile = builder.build();
      const expected = profile.encode();

      profile.sample.length = 0;
      profile.location.length = 0;
      profile.function.length = 0;

      assert.deepStrictEqual(builder.build().encode(), expected);
    });

    it('takes samples from a visitor that emits them itself', () => {
      const builder = new PprofProfileBuilder();
      const visitor = builder.visitor();
      const timeline = {type: 'timeline', unit: 'nanoseconds'};
      visitor.metadata({
        sampleTypes: [timeline],
        periodType: timeline,
        period: 1,
        timeNanos: 5n,
      });
      const stackId = visitor.stack([]);
      visitor.sample({
        stackId,
        values: [7],
        labels: [
          ['event', 'gc'],
          ['end_timestamp_ns', 9n],
        ],
        timestamp: 9n,
      });
      visitor.end!({hasMissingMapFiles: true});
      const profile = Profile.decode(builder.build().encode());
      const strings = profile.stringTable.strings;
      assert.strictEqual(profile.sample.length, 1);
      const [sample] = profile.sample;
      assert.deepStrictEqual(sample.locationId, []);
      assert.deepStrictEqual(sample.value.map(Number), [7]);
      assert.deepStrictEqual(
        sample.label.map(l => [
          strings[Number(l.key)],
          l.str ? strings[Number(l.str)] : Number(l.num),
        ]),
        [
          ['event', 'gc'],
          ['end_timestamp_ns', 9],
        ],
      );
      assert.deepStrictEqual(
        profile.comment.map(c => strings[Number(c)]),
        ['dd:has-missing-map-files'],
      );
    });

    it('encodes sample timestamps as the label the options name', () => {
      const builder = new PprofProfileBuilder({
        timestampLabel: 'end_timestamp_ns',
      });
      const visitor = builder.visitor();
      const wall = {type: 'wall', unit: 'nanoseconds'};
      visitor.metadata({
        sampleTypes: [wall],
        periodType: wall,
        period: 1,
        timeNanos: 0n,
      });
      const stackId = visitor.stack([]);
      // Beyond Number.MAX_SAFE_INTEGER, like real epoch nanoseconds
      const timestamp = 1_700_000_000_123_456_789n;
      visitor.sample({
        stackId,
        values: [10],
        labels: [['thread name', 'Main Event Loop']],
        timestamp,
      });
      visitor.sample({stackId, values: [20], labels: []});
      visitor.end!({hasMissingMapFiles: false});
      const profile = Profile.decode(builder.build().encode());
      const strings = profile.stringTable.strings;
      const labels = profile.sample.map(s =>
        s.label.map(l => [
          strings[Number(l.key)],
          l.str ? strings[Number(l.str)] : BigInt(l.num),
        ]),
      );
      assert.deepStrictEqual(labels, [
        [
          ['thread name', 'Main Event Loop'],
          ['end_timestamp_ns', timestamp],
        ],
        [],
      ]);
    });

    it('takes a single visit', () => {
      const builder = new PprofProfileBuilder();
      builder.visitor();
      assert.throws(() => builder.visitor(), /single profile/);
    });

    it('is exported from the package', async () => {
      const pprof = await import('../src');
      assert.strictEqual(pprof.PprofProfileBuilder, PprofProfileBuilder);
    });
  });
});

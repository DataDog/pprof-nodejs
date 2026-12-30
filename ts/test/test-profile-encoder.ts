/**
 * Copyright 2019 Google Inc. All Rights Reserved.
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

import {promisify} from 'util';
import {gunzip as gunzipCallback, gunzipSync} from 'zlib';

import {Profile, StringTable} from 'pprof-format';
import {encode, encodeSync} from '../src/profile-encoder';

import {decodedTimeProfile, timeProfile} from './profiles-for-tests';

const assert = require('assert');
const gunzip = promisify(gunzipCallback);

class TrackedProfile extends Profile {
  rawBuffer?: Uint8Array;

  encodeAsyncWithAllocator(allocate: (length: number) => Uint8Array) {
    this.rawBuffer = allocate(this.length);
    return Promise.resolve(this.encode(this.rawBuffer));
  }
}

function profileWithEncodedLength(length: number): TrackedProfile {
  const stringTable = new StringTable();
  // The empty entry and the string field header take six bytes at this size.
  stringTable.dedup('x'.repeat(length - 6));
  const profile = new TrackedProfile({stringTable});
  assert.strictEqual(profile.length, length);
  return profile;
}

describe('profile-encoded', () => {
  describe('encode', () => {
    it('should encode profile such that the encoded profile can be decoded', async () => {
      const encoded = await encode(timeProfile);
      const unzipped = await gunzip(encoded);
      const decoded = Profile.decode(unzipped);
      assert.deepEqual(decoded, decodedTimeProfile);
    });

    it('reuses the raw buffer only after gzip finishes', async () => {
      const larger = new TrackedProfile({comment: [1000, 2000, 3000]});
      const smaller = new TrackedProfile({period: 1});
      await encode(larger);
      const backing = larger.rawBuffer?.buffer;
      assert.ok(backing);

      const first = encode(smaller);
      // Gzip starts on the next microtask for a settled encode promise.
      await Promise.resolve();
      const [smallGzip, largeGzip] = await Promise.all([first, encode(larger)]);
      assert.strictEqual(smaller.rawBuffer?.buffer, backing);
      assert.notStrictEqual(larger.rawBuffer?.buffer, backing);
      const [smallBytes, largeBytes] = await Promise.all([
        gunzip(smallGzip),
        gunzip(largeGzip),
      ]);
      assert.deepStrictEqual(smallBytes, Buffer.from(smaller.encode()));
      assert.deepStrictEqual(largeBytes, Buffer.from(larger.encode()));
    });

    it('reuses a 2 MiB buffer and discards the next size', async () => {
      const maxLength = 2 * 1024 * 1024;
      const withinLimit = profileWithEncodedLength(maxLength);
      await encode(withinLimit);
      const cached = withinLimit.rawBuffer?.buffer;
      assert.ok(cached);
      await encode(withinLimit);
      assert.ok(withinLimit.rawBuffer?.buffer === cached, 'reuse at 2 MiB');

      const aboveLimit = profileWithEncodedLength(maxLength + 1);
      await encode(aboveLimit);
      const uncached = aboveLimit.rawBuffer?.buffer;
      assert.ok(uncached);
      await encode(aboveLimit);
      assert.ok(
        aboveLimit.rawBuffer?.buffer !== uncached,
        'discard above 2 MiB',
      );
    });

    it('uses the custom async encoder when a profile overrides it', async () => {
      const expected = timeProfile.encode();
      class CustomProfile extends TrackedProfile {
        async encodeAsync() {
          return expected;
        }
      }
      const profile = new CustomProfile({});
      const bytes = await gunzip(await encode(profile));
      assert.strictEqual(profile.rawBuffer, undefined);
      assert.deepStrictEqual(bytes, Buffer.from(expected));
    });
  });
  describe('encodeSync', () => {
    it('should encode profile such that the encoded profile can be decoded', () => {
      const encoded = encodeSync(timeProfile);
      const unzipped = gunzipSync(encoded);
      const decoded = Profile.decode(unzipped);
      assert.deepEqual(decoded, decodedTimeProfile);
    });
  });
});

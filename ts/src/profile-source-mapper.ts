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

import {
  DeferredSourceMapper,
  GeneratedLocation,
  LocationMapper,
  OnDemandSourceMapper,
  ProfilePosition,
  SourceLocation,
} from './sourcemapper/sourcemapper';

/**
 * Resolves maps on demand for captures from one profiling run. Pass it as the
 * `sourceMapper` of `time.stopAndCapture()` or `heap.capture()`; visiting the
 * capture then reads the maps of its sampled scripts. The search directory
 * limits lookups to annotations and adjacent sidecars for sampled scripts.
 * Recreate the mapper when the application's source maps change.
 */
export class ProfileSourceMapper implements DeferredSourceMapper {
  readonly #mapper: OnDemandSourceMapper;

  constructor(searchDir: string, debug = false) {
    this.#mapper = new OnDemandSourceMapper(searchDir, debug);
  }

  async resolveLocations(
    positions: readonly ProfilePosition[],
  ): Promise<LocationMapper> {
    return new ResolvedLocations(
      positions,
      await this.#mapper.resolve(positions),
    );
  }
}

/**
 * The locations resolved for a capture's positions. A location is looked up
 * by its generated position; the normalizer then deduplicates frames that
 * resolve to the same location, as it does with an eager source mapper.
 * Positions whose map cannot be used stay generated.
 */
class ResolvedLocations implements LocationMapper {
  readonly #locations = new Map<string, SourceLocation>();

  constructor(
    positions: readonly ProfilePosition[],
    resolved: ReadonlyArray<SourceLocation | undefined>,
  ) {
    for (let index = 0; index < positions.length; index++) {
      const location = resolved[index];
      if (location !== undefined) {
        this.#locations.set(positionKey(positions[index]), location);
      }
    }
  }

  mappingInfo(location: GeneratedLocation): SourceLocation {
    return this.#locations.get(positionKey(location)) ?? location;
  }
}

function positionKey({file, line, column, name}: GeneratedLocation): string {
  return `${file.length}:${file}:${line}:${column}:${name}`;
}

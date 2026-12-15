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
  CapturedProfile,
  Frame,
  ProfileVisitor,
  VisitResult,
} from './profile-normalizer';
import {
  GeneratedLocation,
  LocationMapper,
  OnDemandSourceMapper,
  SourceLocation,
} from './sourcemapper/sourcemapper';

/** An owned capture that resolves source maps before visiting the output. */
export interface SourceMappedProfile {
  /** Resolves and visits this capture once. */
  visit(visitor: ProfileVisitor): Promise<VisitResult>;
}

/**
 * Resolves maps on demand for captures from one profiling run. The search
 * directory limits lookups to annotations and adjacent sidecars for sampled
 * scripts. Recreate the mapper when the application's source maps change.
 */
export class ProfileSourceMapper {
  readonly #mapper: OnDemandSourceMapper;

  constructor(searchDir: string, debug = false) {
    this.#mapper = new OnDemandSourceMapper(searchDir, debug);
  }

  /**
   * Stage a capture from `time.stopAndCapture()` or `heap.capture()` with
   * generated locations. The returned visit visits the capture twice: first
   * to find the generated locations of its sampled frames, then, once it read
   * their maps asynchronously, to pass the profile to the visitor with the
   * resolved locations. Labels are generated on both visits, and the second
   * visit's labels are the ones in the output. Locations whose map cannot be
   * used stay generated.
   */
  prepare(profile: CapturedProfile): SourceMappedProfile {
    const mapper = this.#mapper;
    let visited = false;
    return {
      async visit(visitor) {
        if (visited) {
          throw new Error('A source-mapped capture can only be visited once');
        }
        visited = true;
        const frames = collectSampledFrames(profile);
        const resolved = await mapper.resolve(frames.frames, frames.used);
        return profile.visit(
          visitor,
          new ResolvedLocations(frames.frames, resolved),
        );
      },
    };
  }
}

/**
 * Visits the capture only for its frames, and which of them sampled stacks
 * use. The normalizer delivers each distinct generated position once.
 */
function collectSampledFrames(profile: CapturedProfile): {
  frames: Frame[];
  used: boolean[];
} {
  const frames: Frame[] = [];
  const used: boolean[] = [];
  profile.visit({
    metadata() {},
    frame(frame) {
      return frames.push(frame) - 1;
    },
    stack(stack) {
      for (const frame of stack) used[frame] = true;
      return 0;
    },
    sample() {},
  });
  return {frames, used};
}

/**
 * The locations resolved for a capture's frames, as the source mapper of its
 * second visit. A frame is looked up by its generated position; the
 * normalizer then deduplicates frames that resolve to the same location, as
 * it does with an eager {@link SourceMapper}.
 */
class ResolvedLocations implements LocationMapper {
  readonly #locations = new Map<string, SourceLocation>();

  constructor(
    frames: readonly Frame[],
    resolved: ReadonlyArray<SourceLocation | undefined>,
  ) {
    for (let index = 0; index < frames.length; index++) {
      const location = resolved[index];
      if (location !== undefined) {
        this.#locations.set(positionKey(frames[index]), location);
      }
    }
  }

  mappingInfo(location: GeneratedLocation): SourceLocation {
    return this.#locations.get(positionKey(location)) ?? location;
  }
}

function positionKey({file, line, column, name}: SourceLocation): string {
  return `${file?.length}:${file}:${line}:${column}:${name}`;
}

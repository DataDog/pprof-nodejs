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
  mappedFrameKey,
  NormalizedSample,
  ProfileMetadata,
  ProfileVisitor,
  VisitResult,
} from './profile-normalizer';
import {
  isGeneratedLocation,
  OnDemandSourceMapper,
  SourceLocation,
} from './sourcemapper/sourcemapper';

/** An owned capture that resolves source maps before visiting the output. */
export interface SourceMappedProfile {
  /** Resolves and visits this capture once. */
  visit(visitor: ProfileVisitor): Promise<VisitResult>;
}

type Event = {frame: number} | {stack: number[]} | {sample: NormalizedSample};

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
   * generated locations. Sample labels and metadata are read synchronously.
   * The returned visit reads maps asynchronously and falls back to generated
   * locations if a map cannot be used.
   */
  prepare(profile: CapturedProfile): SourceMappedProfile {
    let metadata: ProfileMetadata | undefined;
    let stackCount = 0;
    const frames: Frame[] = [];
    const usedFrames: boolean[] = [];
    const events: Event[] = [];
    profile.visit({
      metadata(info) {
        metadata = info;
      },
      frame(frame) {
        const index = frames.length;
        frames.push(frame);
        events.push({frame: index});
        return index;
      },
      stack(stack) {
        for (const frame of stack) usedFrames[frame] = true;
        events.push({stack});
        return stackCount++;
      },
      sample(sample) {
        events.push({sample});
      },
    });
    if (metadata === undefined) {
      throw new Error('The capture did not provide profile metadata');
    }

    const snapshot = metadata;
    const mapper = this.#mapper;
    let visited = false;
    return {
      async visit(visitor) {
        if (visited) {
          throw new Error('A source-mapped capture can only be visited once');
        }
        visited = true;
        try {
          const resolved = await mapper.resolve(frames, usedFrames);
          visitor.metadata(snapshot);
          return visitResolved(visitor, frames, resolved, events);
        } finally {
          frames.length = 0;
          usedFrames.length = 0;
          events.length = 0;
        }
      },
    };
  }
}

function visitResolved(
  visitor: ProfileVisitor,
  frames: Frame[],
  resolved: Array<SourceLocation | undefined>,
  events: Event[],
): VisitResult {
  const framesByIdentity = new Map<string, number>();
  const frameIndices = new Array<number>(frames.length);
  const frameIds = new Array<number>(frames.length);
  const stackIds: number[] = [];
  let hasMissingMapFiles = false;
  let mergedFrames = false;

  for (let index = 0; index < frames.length; index++) {
    const raw = frames[index];
    const loc = resolved[index];
    const frame =
      loc === undefined || loc === raw
        ? raw
        : {
            name: loc.name,
            file: loc.file || '',
            line: loc.line,
            column: loc.column,
            scriptId: raw.scriptId,
            missingMapFile: loc.missingMapFile === true,
          };
    if (frame.missingMapFile) hasMissingMapFiles = true;
    const key = isGeneratedLocation(raw)
      ? mappedFrameKey(frame.scriptId, frame, frame.file)
      : undefined;
    const representative =
      key === undefined ? undefined : framesByIdentity.get(key);
    if (representative !== undefined) {
      frameIndices[index] = representative;
      mergedFrames = true;
    } else {
      frames[index] = frame;
      frameIndices[index] = index;
      if (key !== undefined) framesByIdentity.set(key, index);
    }
  }

  // Distinct input stacks can only converge when source mapping merges frames.
  const stacksByIdentity = mergedFrames ? new Map<string, number>() : undefined;
  for (const event of events) {
    if ('frame' in event) {
      const index = event.frame;
      if (frameIndices[index] === index) {
        frameIds[index] = visitor.frame(frames[index]);
      }
    } else if ('stack' in event) {
      const stack = event.stack;
      let key: string | undefined;
      let id: number | undefined;
      if (stacksByIdentity !== undefined) {
        for (let index = 0; index < stack.length; index++) {
          stack[index] = frameIndices[stack[index]];
        }
        key = stack.join(',');
        id = stacksByIdentity.get(key);
      }
      if (id === undefined) {
        for (let index = 0; index < stack.length; index++) {
          stack[index] = frameIds[stack[index]];
        }
        id = visitor.stack(stack);
        if (key !== undefined) stacksByIdentity!.set(key, id);
      }
      stackIds.push(id);
    } else {
      event.sample.stackId = stackIds[event.sample.stackId];
      visitor.sample(event.sample);
    }
  }

  const result = {hasMissingMapFiles};
  visitor.end?.(result);
  return result;
}

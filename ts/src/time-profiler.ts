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

import {setTimeout} from 'timers/promises';

import {Profile} from 'pprof-format';
import {
  ColumnNumbers,
  DEFAULT_COLUMN_NUMBERS,
  serializeTimeProfile,
} from './profile-serializer';
import {
  CapturedProfile,
  CaptureOptions,
  captureTimeProfile,
  GARBAGE_COLLECTION_FUNCTION_NAME,
  NON_JS_THREADS_FUNCTION_NAME,
  TimeProfileNormalizerOptions,
} from './profile-normalizer';
import {SourceMapper} from './sourcemapper/sourcemapper';
import {
  TimeProfiler,
  getNativeThreadId,
  constants as profilerConstants,
} from './time-profiler-bindings';
import {
  GenerateTimeLabelsFunction,
  TimeProfile,
  TimeProfilerMetrics,
} from './v8-types';
import {isMainThread} from 'worker_threads';
import {AsyncLocalStorage} from 'async_hooks';
const {kSampleCount} = profilerConstants;

const DEFAULT_INTERVAL_MICROS: Microseconds = 1000;
const DEFAULT_DURATION_MILLIS: Milliseconds = 60000;

type Microseconds = number;
type Milliseconds = number;

let gProfiler: InstanceType<typeof TimeProfiler> | undefined;
let gStore: AsyncLocalStorage<unknown> | undefined;
let gSourceMapper: SourceMapper | undefined;
let gIntervalMicros: Microseconds;
let gColumnNumbers: ColumnNumbers = DEFAULT_COLUMN_NUMBERS;
let gV8ProfilerStuckEventLoopDetected = 0;

function handleStopRestart() {
  if (!gProfiler) {
    return;
  }
  gV8ProfilerStuckEventLoopDetected =
    gProfiler.v8ProfilerStuckEventLoopDetected();
  // Workaround for v8 bug, where profiler event processor thread is stuck in
  // a loop eating 100% CPU, leading to empty profiles.
  // Fully stop and restart the profiler to reset the profile to a valid state.
  if (gV8ProfilerStuckEventLoopDetected > 0) {
    gProfiler.stop(false);
    gProfiler.start();
  }
}

function handleStopNoRestart() {
  gV8ProfilerStuckEventLoopDetected = 0;
  gProfiler?.dispose();
  gProfiler = undefined;
  gSourceMapper = undefined;
  if (gStore !== undefined) {
    gStore.disable();
    gStore = undefined;
  }
}

/** Make sure to stop profiler before node shuts down, otherwise profiling
 * signal might cause a crash if it occurs during shutdown */
process.once('exit', () => {
  if (isStarted()) stop();
});

export interface TimeProfilerOptions {
  /** time in milliseconds for which to collect profile. */
  durationMillis?: Milliseconds;
  /** average time in microseconds between samples */
  intervalMicros?: Microseconds;
  sourceMapper?: SourceMapper;

  /**
   * This configuration option is experimental.
   * When set to true, functions will be aggregated at the line level, rather
   * than at the function level.
   * This defaults to false.
   */
  lineNumbers?: boolean;
  withContexts?: boolean;
  workaroundV8Bug?: boolean;
  collectCpuTime?: boolean;
  collectAsyncId?: boolean;
  useCPED?: boolean;

  /**
   * Controls how frame column numbers are represented in the serialized
   * profile. Defaults to `'drop'` (column omitted) to preserve the historical
   * line-number semantics for existing consumers. Set to `'pack'` to pack the
   * column into the high 32 bits of the line field, or `'emit'` to populate the
   * dedicated pprof `Line.column` field, for backends that support it (e.g.
   * Datadog's JS/Node deobfuscation). See {@link ColumnNumbers}.
   */
  columnNumbers?: ColumnNumbers;
}

const DEFAULT_OPTIONS = {
  durationMillis: DEFAULT_DURATION_MILLIS,
  intervalMicros: DEFAULT_INTERVAL_MICROS,
  lineNumbers: false,
  withContexts: false,
  workaroundV8Bug: true,
  collectCpuTime: false,
  collectAsyncId: false,
  useCPED: false,
  columnNumbers: DEFAULT_COLUMN_NUMBERS,
} satisfies Required<Omit<TimeProfilerOptions, 'sourceMapper'>>;

export async function profile(
  options: TimeProfilerOptions = {},
): Promise<Profile> {
  const resolvedOptions = {...DEFAULT_OPTIONS, ...options};
  start(resolvedOptions);
  await setTimeout(resolvedOptions.durationMillis);
  return stop();
}

// Temporarily retained for backwards compatibility with older tracer
export function start(options: TimeProfilerOptions = {}) {
  const resolvedOptions = {...DEFAULT_OPTIONS, ...options};
  if (gProfiler) {
    throw new Error('Wall profiler is already started');
  }

  const store = resolvedOptions.useCPED ? new AsyncLocalStorage() : undefined;
  gProfiler = new TimeProfiler({
    ...resolvedOptions,
    CPEDKey: store,
    isMainThread,
  });
  gSourceMapper = resolvedOptions.sourceMapper;
  gIntervalMicros = resolvedOptions.intervalMicros;
  gColumnNumbers = resolvedOptions.columnNumbers ?? DEFAULT_COLUMN_NUMBERS;
  gV8ProfilerStuckEventLoopDetected = 0;

  gProfiler.start();
  gStore = store;

  // If contexts are enabled without using CPED, set an initial empty context
  if (resolvedOptions.withContexts && !resolvedOptions.useCPED) {
    setContext({});
  }
}

export function stop(
  restart = false,
  generateLabels?: GenerateTimeLabelsFunction,
  lowCardinalityLabels?: string[],
): Profile {
  return stopAndProcess(restart, profile =>
    serializeTimeProfile(
      profile,
      gIntervalMicros,
      gSourceMapper,
      true,
      generateLabels,
      lowCardinalityLabels,
      gColumnNumbers,
    ),
  );
}

function stopAndProcess<T>(
  restart: boolean,
  processProfile: (profile: TimeProfile) => T,
): T {
  if (!gProfiler) {
    throw new Error('Wall profiler is not started');
  }

  const profile = gProfiler.stop(restart);

  if (restart) {
    // Restart the profiler *before* processing so the cost of processing is
    // captured in the next profile. handleStopRestart() does not dispose of the
    // source mapper, so the source-map resolution below is unaffected.
    handleStopRestart();
    return processProfile(profile);
  }

  try {
    return processProfile(profile);
  } finally {
    // Tear down *after* processing: handleStopNoRestart() clears gSourceMapper
    // (and disposes gProfiler), so processing afterwards would drop source-map
    // resolution and leave transpiled frames pointing at the generated files
    // instead of the original sources. Tear down even if processing throws,
    // since the native profiler has already stopped.
    handleStopNoRestart();
  }
}

/** Options of a time profile's normalization, set when it is captured. */
export type TimeProfileCaptureOptions = Pick<
  CaptureOptions<TimeProfileNormalizerOptions>,
  'generateLabels' | 'samplePerContext' | 'sourceMapper'
>;

/**
 * Like stop(), but captures the profile to be visited later, instead of
 * serializing it as pprof: see {@link CapturedProfile}. Stopping (and
 * restarting) happens now, so visiting the profile is safe whatever the
 * profiler does in the meantime. `generateLabels` runs when the profile is
 * visited.
 */
export function stopAndCapture(
  restart: boolean,
  options: TimeProfileCaptureOptions = {},
): CapturedProfile {
  return stopAndProcess(restart, profile => {
    // The profiler's state, e.g. the source mapper, which a stop without
    // restart clears, is the profile's as it is captured
    return captureTimeProfile(profile, {
      ...options,
      intervalMicros: gIntervalMicros,
      // A source mapper given here, e.g. a deferred one, replaces the one the
      // profiler was started with.
      sourceMapper: options.sourceMapper ?? gSourceMapper,
      recomputeSamplingInterval: true,
    });
  });
}

export function getState() {
  if (!gProfiler) {
    throw new Error('Wall profiler is not started');
  }
  return gProfiler.state;
}

export function setContext(context?: object) {
  if (!gProfiler) {
    throw new Error('Wall profiler is not started');
  }
  gProfiler.context = context;
}

export function runWithContext<R, TArgs extends unknown[]>(
  context: object,
  f: (...args: TArgs) => R,
  ...args: TArgs
): R {
  if (!gProfiler) {
    throw new Error('Wall profiler is not started');
  } else if (!gStore) {
    throw new Error('Can only use runWithContext with AsyncContextFrame');
  }
  return gStore.run(gProfiler.createContextHolder(context), f, ...args);
}

export function getContext() {
  if (!gProfiler) {
    throw new Error('Wall profiler is not started');
  }
  return gProfiler.context;
}

export function getMetrics(): TimeProfilerMetrics {
  if (!gProfiler) {
    throw new Error('Wall profiler is not started');
  }
  return gProfiler.metrics;
}

export function isStarted() {
  return !!gProfiler;
}

// Return 0 if no issue detected, 1 if possible issue, 2 if issue detected for certain
export function v8ProfilerStuckEventLoopDetected() {
  return gV8ProfilerStuckEventLoopDetected;
}

export const constants = {
  kSampleCount,
  GARBAGE_COLLECTION_FUNCTION_NAME,
  NON_JS_THREADS_FUNCTION_NAME,
};
export {getNativeThreadId};

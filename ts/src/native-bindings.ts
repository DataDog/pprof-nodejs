/*
 * Copyright 2026 Datadog, Inc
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

import {AsyncLocalStorage} from 'node:async_hooks';
import {join} from 'path';

import {
  AllocationProfileNode,
  AllocationProfileNodeWithStats,
  TimeProfile,
  TimeProfilerMetrics,
} from './v8-types';

export type NearHeapLimitCallback = (
  profile: AllocationProfileNode | AllocationProfileNodeWithStats,
) => void;

export interface NativeHeapProfiler {
  startSamplingHeapProfiler(): void;
  startSamplingHeapProfiler(
    intervalBytes: number,
    stackDepth: number,
    allocations?: boolean,
  ): void;
  stopSamplingHeapProfiler(): void;
  getAllocationProfile():
    | AllocationProfileNode
    | AllocationProfileNodeWithStats;
  monitorOutOfMemory(
    heapLimitExtensionSize: number,
    maxHeapLimitExtensionCount: number,
    dumpHeapProfileOnSdterr: boolean,
    exportCommand: string[],
    callback: NearHeapLimitCallback | undefined,
    callbackMode: number,
    isMainThread: boolean,
    automaticHeapLimitExtension: boolean,
  ): void;
  usesInPlacePruner(): boolean;
}

export interface NativeTimeProfilerOptions {
  intervalMicros: number;
  durationMillis: number;
  lineNumbers: boolean;
  withContexts: boolean;
  workaroundV8Bug: boolean;
  collectCpuTime: boolean;
  collectAsyncId: boolean;
  isMainThread: boolean;
  useCPED: boolean;
  CPEDKey?: object;
}

export interface NativeTimeProfiler {
  context: object | undefined;
  readonly state: Uint32Array;
  readonly metrics: TimeProfilerMetrics;
  start(): void;
  stop(restart: boolean): TimeProfile;
  dispose(): void;
  v8ProfilerStuckEventLoopDetected(): number;
  createContextHolder(context: object): object;
}

export interface NativeTimeProfilerCtor {
  new (options: NativeTimeProfilerOptions): NativeTimeProfiler;
  readonly prototype: NativeTimeProfiler;
}

export interface NativeTimeProfilerConstants {
  readonly kSampleCount: number;
}

export interface NativeThreadContext {
  appendAttributes(
    attributes: Array<string | null | undefined> | undefined,
  ): void;
  invalidate(): void;
  setTraceFlags(traceFlags: number): void;
  isTruncated(): boolean;
  debugBytes(): Uint8Array;
}

export interface NativeThreadContextCtor {
  new (
    traceId: Uint8Array,
    spanId: Uint8Array,
    traceFlags?: number,
    attributes?: Array<string | null | undefined>,
  ): NativeThreadContext;
  readonly prototype: NativeThreadContext;
}

/**
 * Typed contract for every export exposed by the `dd_pprof.node` native addon
 * (`bindings/binding.cc` and its subsystem `Init` hooks).
 */
export interface NativeBindings {
  heapProfiler: NativeHeapProfiler;
  TimeProfiler: NativeTimeProfilerCtor;
  constants: NativeTimeProfilerConstants;
  threadContext: NativeThreadContextCtor;
  otelThreadCtxStoreAls(als: AsyncLocalStorage<NativeThreadContext>): void;
  otelThreadCtxGetStoredAlsHash(): number;
  otelThreadCtxRecordSlotOffsetHolds: boolean;
  getNativeThreadId(): number;
  cpedMapContains(key: unknown, value: unknown): boolean;
}

let cachedBindings: NativeBindings | undefined;

/**
 * Lazily loads and memoizes `dd_pprof.node` with the typed {@link NativeBindings}
 * interface so importing this module does not eagerly load the native addon.
 */
export function loadNativeBindings(): NativeBindings {
  if (!cachedBindings) {
    const findBinding = require('node-gyp-build');
    cachedBindings = findBinding(join(__dirname, '..', '..')) as NativeBindings;
  }
  return cachedBindings;
}

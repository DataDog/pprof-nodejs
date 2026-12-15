/**
 * Copyright 2018 Google Inc. All Rights Reserved.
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

import {loadNativeBindings, NearHeapLimitCallback} from './native-bindings';
import {
  AllocationProfileNode,
  AllocationProfileNodeWithStats,
} from './v8-types';

export {NearHeapLimitCallback};

const {heapProfiler} = loadNativeBindings();

// Wrappers around native heap profiler functions.

export function startSamplingHeapProfiler(
  heapIntervalBytes: number,
  heapStackDepth: number,
  allocations = false,
) {
  heapProfiler.startSamplingHeapProfiler(
    heapIntervalBytes,
    heapStackDepth,
    allocations,
  );
}

export function stopSamplingHeapProfiler() {
  heapProfiler.stopSamplingHeapProfiler();
}

export function getAllocationProfile():
  | AllocationProfileNode
  | AllocationProfileNodeWithStats {
  return heapProfiler.getAllocationProfile();
}

export function usesInPlacePruner(): boolean {
  return heapProfiler.usesInPlacePruner();
}

export function monitorOutOfMemory(
  heapLimitExtensionSize: number,
  maxHeapLimitExtensionCount: number,
  dumpHeapProfileOnSdterr: boolean,
  exportCommand: Array<string>,
  callback: NearHeapLimitCallback | undefined,
  callbackMode: number,
  isMainThread: boolean,
  automaticHeapLimitExtension: boolean,
) {
  heapProfiler.monitorOutOfMemory(
    heapLimitExtensionSize,
    maxHeapLimitExtensionCount,
    dumpHeapProfileOnSdterr,
    exportCommand,
    callback,
    callbackMode,
    isMainThread,
    automaticHeapLimitExtension,
  );
}

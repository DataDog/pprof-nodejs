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

#pragma once

#include <v8.h>

namespace dd {

class HeapProfiler {
 public:
  // Signature:
  // startSamplingHeapProfiler()
  static void StartSamplingHeapProfiler(
      const v8::FunctionCallbackInfo<v8::Value>& info);

  // Signature:
  // stopSamplingHeapProfiler()
  static void StopSamplingHeapProfiler(
      const v8::FunctionCallbackInfo<v8::Value>& info);

  // Signature:
  // getAllocationProfile(): AllocationProfileNode
  static void GetAllocationProfile(
      const v8::FunctionCallbackInfo<v8::Value>& info);

  static void MonitorOutOfMemory(
      const v8::FunctionCallbackInfo<v8::Value>& info);

  static void UsesInPlacePruner(
      const v8::FunctionCallbackInfo<v8::Value>& info);

  static void Init(v8::Local<v8::Object> target);
};

}  // namespace dd

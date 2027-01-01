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

#include "heap.hh"

#include "allocation-profile.hh"
#include "near-oom.hh"
#include "per-isolate-data.hh"
#include "sampling-heap-pruner.hh"
#include "translate-heap-profile.hh"
#include "v8-compat.hh"
#include "v8-utils.hh"

#include <memory>

#include <node.h>
#include <v8-profiler.h>

namespace dd {

void HeapProfiler::StartSamplingHeapProfiler(
    const v8::FunctionCallbackInfo<v8::Value>& info) {
  auto isolate = info.GetIsolate();

  bool has_args = false;
  uint64_t sample_interval = 0;
  int stack_depth = 0;
  bool allocations = false;

  if (info.Length() == 2 || info.Length() == 3) {
    if (!info[0]->IsUint32()) {
      return ThrowTypeError(isolate, "First argument type must be uint32.");
    }
    if (!info[1]->IsNumber()) {
      return ThrowTypeError(isolate, "Second argument type must be Integer.");
    }
    if (info.Length() == 3 && !info[2]->IsBoolean()) {
      return ThrowTypeError(isolate, "Third argument type must be boolean.");
    }

    has_args = true;
    sample_interval = info[0].As<v8::Integer>()->Value();
    if (sample_interval == 0) {
      return ThrowRangeError(isolate,
                             "Sample interval must be greater than 0.");
    }
    stack_depth = info[1].As<v8::Integer>()->Value();
    allocations = info.Length() == 3 && info[2].As<v8::Boolean>()->Value();
#if !DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS
    if (allocations) {
      return ThrowError(isolate,
                        "Allocation profiling requires Node.js 26 or newer.");
    }
#endif
  } else if (info.Length() != 0) {
    return ThrowTypeError(
        isolate, "StartSamplingHeapProfiler must have 0, 2, or 3 arguments.");
  }

  auto& state = PerIsolateData::For(isolate)->GetHeapProfilerState();
  if (!state) {
    state = std::make_shared<HeapProfilerState>(isolate);
  } else if (state->pruner.IsActive()) {
    // V8's StartSamplingHeapProfiler is a no-op while already running; keep
    // the active pruner attached instead of leaking a MajorGC|MinorGC session.
    return;
  }

  state->pruner.Reset();
  if (!has_args) {
    isolate->GetHeapProfiler()->StartSamplingHeapProfiler();
  } else if (allocations) {
    state->pruner.Start(isolate, sample_interval, stack_depth);
  } else {
    isolate->GetHeapProfiler()->StartSamplingHeapProfiler(
        sample_interval, stack_depth, v8::HeapProfiler::kSamplingNoFlags);
  }
}

// Signature:
// stopSamplingHeapProfiler()
void HeapProfiler::StopSamplingHeapProfiler(
    const v8::FunctionCallbackInfo<v8::Value>& info) {
  auto isolate = info.GetIsolate();

  // Uninstall explicitly rather than leaving it to ~HeapProfilerState. reset()
  // only destroys the state if this is the last reference, and it need not be:
  // NearHeapLimit and InterruptCallback both take a shared_ptr copy for the
  // duration of the call, so a stop() reached from inside one of them (the
  // near-heap-limit JS callback calling heapProfiler.stop(), say) would leave
  // the state alive, the destructor unrun, and this callback still registered
  // with V8 while the per-isolate slot is already empty. The next
  // near-heap-limit GC would then enter NearHeapLimit with no state at all.
  // Marking stopped prevents a stale ~HeapProfilerState from stopping a newer
  // session started before that shared_ptr is released.
  auto& state = PerIsolateData::For(isolate)->GetHeapProfilerState();
  if (state) {
    state->stopped = true;
    state->UninstallNearHeapLimitCallback();
    state->pruner.Reset();
  }
  isolate->GetHeapProfiler()->StopSamplingHeapProfiler();
  state.reset();
}

// Signature:
// getAllocationProfile(): AllocationProfileNode
void HeapProfiler::GetAllocationProfile(
    const v8::FunctionCallbackInfo<v8::Value>& info) {
  auto isolate = info.GetIsolate();
  // Deliberate by-value copy to pin HeapProfilerState for this call.
  auto state = PerIsolateData::For(isolate)->GetHeapProfilerState();

  std::unique_ptr<v8::AllocationProfile> profile(
      isolate->GetHeapProfiler()->GetAllocationProfile());
  if (!profile) {
    if (state) {
      state->pruner.Reset();
    }
    return ThrowError(isolate, "Heap profiler is not enabled.");
  }
  // A non-null profile only proves V8's sampling heap profiler is running; it
  // does not imply we are the one who started it. Anything else in the process
  // (the inspector's HeapProfiler.startSampling, another agent) can enable it
  // without ever going through StartSamplingHeapProfiler, in which case there
  // is no per-isolate state. Serve the profile without allocation stats rather
  // than dereferencing an empty shared_ptr.
  const bool allocations = state && state->pruner.IsActive();
  v8::AllocationProfile::Node* root = profile->GetRootNode();
  {
    AllocationProfileNodeStatsMap allocation_stats;
    if (allocations) {
      allocation_stats = state->pruner.BuildStats(profile->GetSamples());
    }

    if (state) {
      state->OnNewProfile();
    }
    info.GetReturnValue().Set(TranslateAllocationProfile(
        root, allocations ? &allocation_stats : nullptr));
  }

  // Destroy v8::AllocationProfile (and allocation_stats above) before pruning
  // V8's internal samples. Prune() is pure C++ and never runs JS or allocates
  // on the V8 heap, so run it even if a pending exception was raised so a
  // pending downgrade is never stranded.
  profile.reset();
  if (allocations &&
      state == PerIsolateData::For(isolate)->GetHeapProfilerState()) {
    state->pruner.Prune(isolate);
  }
}

void HeapProfiler::UsesInPlacePruner(
    const v8::FunctionCallbackInfo<v8::Value>& info) {
  auto isolate = info.GetIsolate();
  auto& state = PerIsolateData::For(isolate)->GetHeapProfilerState();
  const bool active = state && state->pruner.IsActive();
  info.GetReturnValue().Set(active);
}

void HeapProfiler::Init(v8::Local<v8::Object> target) {
  v8::Isolate* isolate = v8::Isolate::GetCurrent();
  v8::Local<v8::Context> context = isolate->GetCurrentContext();
  v8::Local<v8::Object> heapProfiler = v8::Object::New(isolate);
  NODE_SET_METHOD(
      heapProfiler, "startSamplingHeapProfiler", StartSamplingHeapProfiler);
  NODE_SET_METHOD(
      heapProfiler, "stopSamplingHeapProfiler", StopSamplingHeapProfiler);
  NODE_SET_METHOD(heapProfiler, "getAllocationProfile", GetAllocationProfile);
  NODE_SET_METHOD(heapProfiler, "monitorOutOfMemory", MonitorOutOfMemory);
  NODE_SET_METHOD(heapProfiler, "usesInPlacePruner", UsesInPlacePruner);
  target
      ->Set(context,
            v8::String::NewFromUtf8Literal(isolate, "heapProfiler"),
            heapProfiler)
      .Check();
}

}  // namespace dd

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

#pragma once

#include "allocation-profile.hh"

#include <cstddef>
#include <cstdint>
#include <vector>

#include <v8-profiler.h>
#include <v8.h>

namespace dd {

// Keeps V8's sampling heap profiler running continuously in allocation mode by
// pruning already-GC'd samples after each upload via V8's own OnWeakCallback.
// Owns the sample_id watermark. If the platform/Node version is unsupported or
// V8's internal layout does not match, Start() falls back directly to live-only
// mode (kSamplingNoFlags) instead of restarting allocation mode every window.
class SamplingHeapPruner {
 public:
  // Starts V8 sampling in allocation mode and attaches if the internal layout
  // matches. No-op if already active. On unsupported platforms or layout
  // mismatch, downgrades V8 to live-only mode (kSamplingNoFlags) leaving
  // IsActive() == false. If V8 is already running a foreign sampler, leaves it
  // untouched with IsActive() == false.
  void Start(v8::Isolate* isolate, uint64_t sample_interval, int stack_depth);

  // Verifies session continuity, builds allocation stats (filtering out old
  // samples using watermark_ when active), and advances watermark_.
  AllocationProfileNodeStatsMap BuildStats(
      const std::vector<v8::AllocationProfile::Sample>& samples);

  // Read-only variant of BuildStats() for NearHeapLimit: checks session
  // continuity and applies watermark_ on a local copy without mutating pruner
  // state or scheduling a downgrade.
  AllocationProfileNodeStatsMap BuildStatsReadOnly(
      const std::vector<v8::AllocationProfile::Sample>& samples) const;

  // Prunes dead samples (cleared by GC) with sample_id <= watermark_. Must run
  // on the JS thread right after BuildStats() and v8::AllocationProfile
  // destruction. If OnWeakCallback is not yet resolved and only dead samples
  // exist, restarts once inline to flush them. On session or layout mismatch,
  // downgrades V8 to live-only mode (kSamplingNoFlags).
  void Prune(v8::Isolate* isolate);

  // Detaches before V8 stops/destroys SamplingHeapProfiler.
  void Reset() { *this = {}; }

  bool IsActive() const { return profiler_ != nullptr; }

 private:
  void DowngradeToLive(v8::Isolate* isolate);

  const void* slot_ = nullptr;
  void* profiler_ = nullptr;
  uint64_t watermark_ = 0;
  size_t last_dead_count_ = 0;
  uint64_t interval_ = 0;
  int stack_depth_ = 0;
  bool pending_downgrade_ = false;
};

}  // namespace dd

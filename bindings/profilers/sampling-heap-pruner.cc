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

#include "sampling-heap-pruner.hh"

#include <node_version.h>

#if !defined(_WIN32) && NODE_MAJOR_VERSION == 26

#include "defer.hh"

#include <atomic>
#include <cstring>
#include <map>
#include <unordered_map>
#include <vector>

namespace dd {
namespace {

using WeakCallback = v8::WeakCallbackInfo<void>::Callback;

constexpr v8::HeapProfiler::SamplingFlags kAllocationFlags =
    static_cast<v8::HeapProfiler::SamplingFlags>(
        v8::HeapProfiler::kSamplingIncludeObjectsCollectedByMajorGC |
        v8::HeapProfiler::kSamplingIncludeObjectsCollectedByMinorGC);

// In Node 26 / V8 14.6, sampling_heap_profiler_ is at slot 9. Scan 12 slots
// and require idx == kExpectedSlot before dereferencing.
constexpr int kScanSlots = 12;
constexpr int kExpectedSlot = 9;

// Read-only mirrors of V8's internal SamplingHeapProfiler &
// GlobalHandles::Node (Node 26 / V8 14.6). std::map<int, int> matches sizeof of
// any std::map<K, V>, and we never mutate V8 containers directly.
struct V8Node {
  std::map<int, int> allocations_, children_;
  void* parent_;
  int script_id_, script_position_;
  const char* name_;
  uint32_t id_;
  bool pinned_;
};

struct V8Sample {
  size_t size;
  V8Node* owner;
  v8::Global<v8::Value> global;
  void* profiler;
  uint64_t sample_id;
};

struct V8Observer {
  void* vtable_;
  intptr_t step_size_;
  void* profiler_;
  void* heap_;
  void* random_;
  uint64_t rate_;
};

struct V8Profiler {
  void* isolate_;
  void* heap_;
  uint64_t last_sample_id_;
  uint32_t last_node_id_;
  V8Observer observer_;
  void* names_;
  V8Node root_;
  std::unordered_map<void*, void*> samples_;
  int stack_depth_;
  uint64_t interval_;
  v8::HeapProfiler::SamplingFlags flags_;
};

struct V8GlobalNode {
  uintptr_t object_;
  uint16_t class_id_;
  uint8_t index_, flags_;
  void* parameter_;
  WeakCallback weak_callback_;
};

static_assert(sizeof(v8::Global<v8::Value>) == sizeof(void*),
              "Expected v8::Global to be pointer-sized");

V8Profiler* CurrentProfiler(const void* slot,
                            void* expected,
                            uint64_t interval,
                            int stack_depth) {
  if (!slot || !expected) return nullptr;
  uintptr_t cur = 0;
  std::memcpy(&cur, slot, sizeof(cur));
  if (cur != reinterpret_cast<uintptr_t>(expected)) return nullptr;
  auto* p = static_cast<V8Profiler*>(expected);
  if (p->interval_ != interval || p->stack_depth_ != stack_depth ||
      p->flags_ != kAllocationFlags) {
    return nullptr;
  }
  return p;
}

const V8GlobalNode* AsGlobalNode(const v8::Global<v8::Value>& h) {
  uintptr_t raw = 0;
  std::memcpy(&raw, reinterpret_cast<const unsigned char*>(&h), sizeof(raw));
  return reinterpret_cast<const V8GlobalNode*>(raw);
}

}  // namespace

void SamplingHeapPruner::Start(v8::Isolate* isolate,
                               uint64_t sample_interval,
                               int stack_depth) {
  if (IsActive()) return;
  Reset();
  if (sample_interval == 0) return;
  auto* hp = isolate->GetHeapProfiler();
  const auto* hp_bytes = reinterpret_cast<const unsigned char*>(hp);

  uintptr_t before[kScanSlots], after[kScanSlots];
  std::memcpy(before, hp_bytes, sizeof(before));
  if (!hp->StartSamplingHeapProfiler(
          sample_interval, stack_depth, kAllocationFlags)) {
    // V8 sampling was already active (e.g. external sampler); do not stop it
    // and fall back to live-only accounting.
    return;
  }
  interval_ = sample_interval;
  stack_depth_ = stack_depth;
  std::memcpy(after, hp_bytes, sizeof(after));

  int idx = -1;
  int changed = 0;
  for (int i = 0; i < kScanSlots; ++i) {
    if (before[i] == 0 && after[i] != 0 && (after[i] % sizeof(void*)) == 0) {
      idx = i;
      ++changed;
    }
  }
  if (changed == 1 && idx == kExpectedSlot) {
    auto* p = reinterpret_cast<V8Profiler*>(after[idx]);
    // Validate fields in strictly ascending offset order before dereferencing
    // root_.name_ so a smaller libc++/libstdc++ layout fails early in-bounds.
    const bool ok =
        p->isolate_ == isolate && p->last_sample_id_ == 0 &&
        p->last_node_id_ == 1 && p->observer_.profiler_ == p &&
        p->observer_.rate_ == sample_interval && p->root_.parent_ == nullptr &&
        p->root_.name_ != nullptr && p->root_.id_ == 1 && !p->root_.pinned_ &&
        p->samples_.empty() && p->stack_depth_ == stack_depth &&
        p->interval_ == sample_interval && p->flags_ == kAllocationFlags;
    if (ok && std::strcmp(p->root_.name_, "(root)") == 0) {
      slot_ = reinterpret_cast<const uintptr_t*>(hp) + idx;
      profiler_ = p;
      return;
    }
  }

  // Layout mismatch on the sampler we just started (changed != 1, unexpected
  // slot, or field check failed): downgrade V8 immediately to live-only mode
  // so GC'd samples are not retained without a pruner.
  DowngradeToLive(isolate);
}

AllocationProfileNodeStatsMap SamplingHeapPruner::BuildStats(
    const std::vector<v8::AllocationProfile::Sample>& samples) {
  pending_downgrade_ = false;
  last_dead_count_ = 0;
  uint64_t* watermark = nullptr;
  if (IsActive()) {
    // Verify session continuity and container layout before reusing watermark_.
    auto* p = CurrentProfiler(slot_, profiler_, interval_, stack_depth_);
    if (!p || p->last_sample_id_ < watermark_) {
      slot_ = nullptr;
      profiler_ = nullptr;
      watermark_ = 0;
      pending_downgrade_ = true;
    } else if (p->samples_.size() != samples.size()) {
      // Session is still ours, so keep watermark_ for this final build even
      // though we detach and downgrade on container layout mismatch.
      slot_ = nullptr;
      profiler_ = nullptr;
      pending_downgrade_ = true;
      watermark = &watermark_;
    } else {
      watermark = &watermark_;
    }
  }
  return BuildAllocationStatsByNodeId(
      samples, watermark, IsActive() ? &last_dead_count_ : nullptr);
}

AllocationProfileNodeStatsMap SamplingHeapPruner::BuildStatsReadOnly(
    const std::vector<v8::AllocationProfile::Sample>& samples) const {
  uint64_t watermark = watermark_;
  uint64_t* watermark_ptr = nullptr;
  if (IsActive()) {
    auto* p = CurrentProfiler(slot_, profiler_, interval_, stack_depth_);
    if (p && p->last_sample_id_ >= watermark_) {
      watermark_ptr = &watermark;
    }
  }
  return BuildAllocationStatsByNodeId(samples, watermark_ptr);
}

// Reclaims V8's sampler into live-only mode (kSamplingNoFlags) after a runtime
// mismatch (including mid-session replacement by an external tool).
void SamplingHeapPruner::DowngradeToLive(v8::Isolate* isolate) {
  const uint64_t interval = interval_;
  const int depth = stack_depth_;
  Reset();
  if (interval == 0) return;
  auto* hp = isolate->GetHeapProfiler();
  hp->StopSamplingHeapProfiler();
  hp->StartSamplingHeapProfiler(
      interval, depth, v8::HeapProfiler::kSamplingNoFlags);
}

void SamplingHeapPruner::Prune(v8::Isolate* isolate) {
  if (pending_downgrade_) {
    DowngradeToLive(isolate);
    return;
  }
  auto* p = CurrentProfiler(slot_, profiler_, interval_, stack_depth_);
  if (!p) {
    if (interval_ != 0) {
      DowngradeToLive(isolate);
    }
    return;
  }

  static std::atomic<WeakCallback> cached_cb{nullptr};
  WeakCallback on_weak_callback = cached_cb.load(std::memory_order_relaxed);
  if (p->samples_.empty() || (last_dead_count_ == 0 && on_weak_callback)) {
    return;
  }

  const uint64_t last_sample_id = p->last_sample_id_;
  const uint64_t watermark = watermark_;
  std::vector<void*> dead;
  dead.reserve(last_dead_count_);
  for (const auto& entry : p->samples_) {
    if (entry.first != entry.second || !entry.second) {
      DowngradeToLive(isolate);
      return;
    }
    const auto* s = static_cast<const V8Sample*>(entry.second);
    if (s->profiler != p || s->sample_id == 0 ||
        s->sample_id > last_sample_id) {
      DowngradeToLive(isolate);
      return;
    }
    if (s->global.IsEmpty()) {
      if (s->sample_id <= watermark) {
        dead.push_back(entry.second);
      }
    } else if (!on_weak_callback) {
      const auto* n = AsGlobalNode(s->global);
      if (!n || n->parameter_ != s || !n->weak_callback_) {
        DowngradeToLive(isolate);
        return;
      }
      on_weak_callback = n->weak_callback_;
      cached_cb.store(on_weak_callback, std::memory_order_relaxed);
    }
  }

  if (dead.empty()) return;
  if (!on_weak_callback) {
    // No live sample is available yet to resolve OnWeakCallback; restart once
    // to flush these dead samples (0 live bytes lost) and re-attach.
    const uint64_t interval = interval_;
    const int depth = stack_depth_;
    Reset();
    if (interval != 0) {
      isolate->GetHeapProfiler()->StopSamplingHeapProfiler();
      Start(isolate, interval, depth);
    }
    return;
  }

  // Temporarily clear GC-retention flags and let V8's OnWeakCallback free them.
  const auto saved_flags = p->flags_;
  p->flags_ = v8::HeapProfiler::kSamplingNoFlags;
  defer {
    p->flags_ = saved_flags;
  };
  void* embedder_fields[v8::kEmbedderFieldsInWeakCallback] = {};
  WeakCallback second_pass = nullptr;
  for (void* sample : dead) {
    v8::WeakCallbackInfo<void> info(
        isolate, sample, embedder_fields, &second_pass);
    on_weak_callback(info);
  }
}

}  // namespace dd

#else

namespace dd {

void SamplingHeapPruner::Start(v8::Isolate* isolate,
                               uint64_t sample_interval,
                               int stack_depth) {
  if (IsActive()) return;
  Reset();
  if (sample_interval == 0) return;
  // Unsupported platform/Node version: start V8 directly in live-only mode so
  // we never leak dead samples or lose live memory via periodic restarts.
  isolate->GetHeapProfiler()->StartSamplingHeapProfiler(
      sample_interval, stack_depth, v8::HeapProfiler::kSamplingNoFlags);
}

AllocationProfileNodeStatsMap SamplingHeapPruner::BuildStats(
    const std::vector<v8::AllocationProfile::Sample>& samples) {
  return BuildAllocationStatsByNodeId(samples);
}

AllocationProfileNodeStatsMap SamplingHeapPruner::BuildStatsReadOnly(
    const std::vector<v8::AllocationProfile::Sample>& samples) const {
  return BuildAllocationStatsByNodeId(samples);
}

void SamplingHeapPruner::Prune(v8::Isolate*) {}

}  // namespace dd

#endif

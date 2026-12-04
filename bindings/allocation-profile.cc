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

#include "allocation-profile.hh"

#include <algorithm>
#include <optional>

#include <node_version.h>

using namespace v8;

namespace dd {
namespace {
Local<Object> CreateAllocationObject(Local<Context> context,
                                     Isolate* isolate,
                                     const AllocationStatKeys& keys,
                                     const AllocationProfileNodeStats& stats) {
  Local<Object> alloc_obj = Object::New(isolate);
  (void)alloc_obj->CreateDataProperty(
      context,
      keys.inuse_objects,
      Number::New(isolate, static_cast<double>(stats.inuse_objects)));
  (void)alloc_obj->CreateDataProperty(
      context,
      keys.inuse_space_bytes,
      Number::New(isolate, static_cast<double>(stats.inuse_space_bytes)));
  (void)alloc_obj->CreateDataProperty(
      context,
      keys.alloc_objects,
      Number::New(isolate, static_cast<double>(stats.alloc_objects)));
  (void)alloc_obj->CreateDataProperty(
      context,
      keys.alloc_space_bytes,
      Number::New(isolate, static_cast<double>(stats.alloc_space_bytes)));
  return alloc_obj;
}
}  // namespace

AllocationProfileNodeStatsMap BuildAllocationStatsByNodeId(
    const std::vector<AllocationProfile::Sample>& samples) {
  AllocationProfileNodeStatsMap stats_by_node_id;
  for (const auto& sample : samples) {
#if NODE_MAJOR_VERSION >= 26
    const bool live = sample.is_live;
#else
    constexpr bool live = true;
#endif
    auto& stats = stats_by_node_id[sample.node_id][sample.size];
    const uint64_t count = sample.count;
    const uint64_t bytes = count * static_cast<uint64_t>(sample.size);
    stats.alloc_objects += count;
    stats.alloc_space_bytes += bytes;
    stats.inuse_objects += live ? count : 0;
    stats.inuse_space_bytes += live ? bytes : 0;
  }

  return stats_by_node_id;
}

Local<Array> TranslateAllocationStats(
    Isolate* isolate,
    const AllocationProfileSizeStatsMap* allocation_stats,
    const AllocationStatKeys* keys) {
  if (!allocation_stats || allocation_stats->empty()) {
    return Array::New(isolate, 0);
  }

  auto context = isolate->GetCurrentContext();
  std::optional<AllocationStatKeys> local_keys;
  if (!keys) {
    local_keys.emplace(isolate);
    keys = &*local_keys;
  }

  if (allocation_stats->size() == 1) {
    Local<Array> arr = Array::New(isolate, 1);
    HandleScope inner_scope(isolate);
    (void)arr->CreateDataProperty(
        context,
        0,
        CreateAllocationObject(
            context, isolate, *keys, allocation_stats->begin()->second));
    return arr;
  }

  struct SizeEntry {
    size_t size;
    const AllocationProfileNodeStats* stats;
  };
  std::vector<SizeEntry> entries;
  entries.reserve(allocation_stats->size());
  for (const auto& allocation : *allocation_stats) {
    entries.push_back({allocation.first, &allocation.second});
  }
  std::sort(
      entries.begin(),
      entries.end(),
      [](const SizeEntry& a, const SizeEntry& b) { return a.size < b.size; });

  Local<Array> arr = Array::New(isolate, entries.size());
  for (size_t i = 0; i < entries.size(); i++) {
    HandleScope inner_scope(isolate);
    if (arr->CreateDataProperty(context,
                                static_cast<uint32_t>(i),
                                CreateAllocationObject(
                                    context, isolate, *keys, *entries[i].stats))
            .IsNothing()) {
      return arr;
    }
  }

  return arr;
}

}  // namespace dd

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
#include <string_view>

#include <node_version.h>

#include "per-isolate-data.hh"

#ifndef DD_V8_HAS_DICTIONARY_TEMPLATE
#error                                                                         \
    "DD_V8_HAS_DICTIONARY_TEMPLATE undefined; per-isolate-data.hh not included"
#endif

using namespace v8;

namespace dd {
#if DD_V8_HAS_DICTIONARY_TEMPLATE
namespace {
static constexpr std::string_view kAllocationStatFieldNames[] = {
    "inuseObjects",
    "inuseSpaceBytes",
    "allocObjects",
    "allocSpaceBytes",
};

Local<Object> CreateAllocationObject(Local<Context> context,
                                     Isolate* isolate,
                                     Local<DictionaryTemplate> tmpl,
                                     const AllocationProfileNodeStats& stats) {
  MaybeLocal<Value> values[] = {
      Number::New(isolate, static_cast<double>(stats.inuse_objects)),
      Number::New(isolate, static_cast<double>(stats.inuse_space_bytes)),
      Number::New(isolate, static_cast<double>(stats.alloc_objects)),
      Number::New(isolate, static_cast<double>(stats.alloc_space_bytes)),
  };
  return tmpl->NewInstance(context, values);
}
}  // namespace
#endif

Local<Object> CreateAllocationObject(Local<Context> context,
                                     Isolate* isolate,
                                     const AllocationStatKeys& keys,
                                     const AllocationProfileNodeStats& stats) {
#if DD_V8_HAS_DICTIONARY_TEMPLATE
  (void)keys;
  auto tmpl = PerIsolateData::For(isolate)->GetDictionaryTemplate(
      isolate,
      DictionaryTemplateId::kHeapAllocationStats,
      kAllocationStatFieldNames);
  return CreateAllocationObject(context, isolate, tmpl, stats);
#else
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
#endif
}

AllocationProfileNodeStatsMap BuildAllocationStatsByNodeId(
    const std::vector<AllocationProfile::Sample>& samples,
    uint64_t* sample_id_watermark,
    size_t* dead_count,
    bool live_only) {
  AllocationProfileNodeStatsMap stats_by_node_id;
  const uint64_t watermark = sample_id_watermark ? *sample_id_watermark : 0;
  uint64_t max_sample_id = watermark;
  size_t dead = 0;

  for (const auto& sample : samples) {
    if (sample.sample_id > max_sample_id) {
      max_sample_id = sample.sample_id;
    }

#if NODE_MAJOR_VERSION >= 26
    const bool live = sample.is_live;
#else
    constexpr bool live = true;
#endif
    dead += !live;
    if (live_only && !live) {
      continue;
    }
    const bool is_new_alloc =
        !sample_id_watermark || (sample.sample_id > watermark);

    if (!live && !is_new_alloc) {
      continue;
    }

    auto& stats = stats_by_node_id[sample.node_id][sample.size];
    const uint64_t count = sample.count;
    const uint64_t bytes = count * static_cast<uint64_t>(sample.size);
    stats.alloc_objects += is_new_alloc ? count : 0;
    stats.alloc_space_bytes += is_new_alloc ? bytes : 0;
    stats.inuse_objects += live ? count : 0;
    stats.inuse_space_bytes += live ? bytes : 0;
  }

  if (sample_id_watermark) {
    *sample_id_watermark = max_sample_id;
  }
  if (dead_count) {
    *dead_count = dead;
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
#if DD_V8_HAS_DICTIONARY_TEMPLATE
  (void)keys;
  auto tmpl = PerIsolateData::For(isolate)->GetDictionaryTemplate(
      isolate,
      DictionaryTemplateId::kHeapAllocationStats,
      kAllocationStatFieldNames);
  auto make_obj = [&](const AllocationProfileNodeStats& stats) {
    return CreateAllocationObject(context, isolate, tmpl, stats);
  };
#else
  std::optional<AllocationStatKeys> local_keys;
  if (!keys) {
    local_keys.emplace(isolate);
    keys = &*local_keys;
  }
  auto make_obj = [&](const AllocationProfileNodeStats& stats) {
    return CreateAllocationObject(context, isolate, *keys, stats);
  };
#endif

  if (allocation_stats->size() == 1) {
    Local<Array> arr = Array::New(isolate, 1);
    HandleScope inner_scope(isolate);
    (void)arr->CreateDataProperty(
        context, 0, make_obj(allocation_stats->begin()->second));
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
    if (arr->CreateDataProperty(
               context, static_cast<uint32_t>(i), make_obj(*entries[i].stats))
            .IsNothing()) {
      return arr;
    }
  }

  return arr;
}

}  // namespace dd

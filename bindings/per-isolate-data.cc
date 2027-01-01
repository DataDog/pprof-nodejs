/*
 * Copyright 2023 Datadog, Inc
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

#include <cassert>
#include <mutex>
#include <unordered_map>
#include <utility>

#include "per-isolate-data.hh"
#include "v8-compat.hh"

namespace dd {

static std::unordered_map<v8::Isolate*, PerIsolateData> per_isolate_data_;
static std::mutex mutex;

PerIsolateData* PerIsolateData::For(v8::Isolate* isolate) {
  const std::lock_guard<std::mutex> lock(mutex);
  auto maybe = per_isolate_data_.find(isolate);
  if (maybe != per_isolate_data_.end()) {
    return &maybe->second;
  }

  per_isolate_data_.emplace(isolate, PerIsolateData());

  auto pair = per_isolate_data_.find(isolate);
  auto perIsolateData = &pair->second;

  node::AddEnvironmentCleanupHook(
      isolate,
      [](void* data) {
        // Extract under the lock and destroy outside so ~HeapProfilerState()
        // (and V8's StopSamplingHeapProfiler()) never block other isolates.
        std::unordered_map<v8::Isolate*, PerIsolateData>::node_type doomed;
        {
          const std::lock_guard<std::mutex> lock(mutex);
          doomed = per_isolate_data_.extract(static_cast<v8::Isolate*>(data));
        }
      },
      isolate);

  return perIsolateData;
}

v8::Global<v8::Function>& PerIsolateData::WallProfilerConstructor() {
  return wall_profiler_constructor;
}

std::shared_ptr<HeapProfilerState>& PerIsolateData::GetHeapProfilerState() {
  return heap_profiler_state;
}

#if DD_V8_HAS_DICTIONARY_TEMPLATE
v8::Local<v8::DictionaryTemplate> PerIsolateData::GetDictionaryTemplate(
    v8::Isolate* isolate,
    DictionaryTemplateId id,
    v8::MemorySpan<const std::string_view> names) {
  const size_t index = static_cast<size_t>(id);
  auto& tmpl = dictionary_templates[index];
  auto& arity = dictionary_template_arities[index];
  if (tmpl.IsEmpty()) {
    arity = names.size();
    tmpl.Reset(isolate, v8::DictionaryTemplate::New(isolate, names));
  } else {
    assert(arity == names.size());
  }
  return tmpl.Get(isolate);
}
#endif

}  // namespace dd

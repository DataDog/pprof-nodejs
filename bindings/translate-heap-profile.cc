/*
 * Copyright 2024 Datadog, Inc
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

#include "translate-heap-profile.hh"

#include <algorithm>
#include <limits>
#include <string_view>
#include <utility>

#include <nan.h>
#include "per-isolate-data.hh"
#include "profile-translator.hh"

#ifndef DD_V8_HAS_DICTIONARY_TEMPLATE
#error                                                                         \
    "DD_V8_HAS_DICTIONARY_TEMPLATE undefined; per-isolate-data.hh not included"
#endif

namespace dd {

namespace {
class HeapProfileTranslator : ProfileTranslator {
#define NODE_FIELDS                                                            \
  X(name)                                                                      \
  X(scriptName)                                                                \
  X(scriptId)                                                                  \
  X(lineNumber)                                                                \
  X(columnNumber)                                                              \
  X(children)                                                                  \
  X(allocations)

#define ALLOCATION_FIELDS                                                      \
  X(sizeBytes)                                                                 \
  X(count)

#if DD_V8_HAS_DICTIONARY_TEMPLATE
#define X(name) #name,
  static constexpr std::string_view kNodeFieldNames[] = {NODE_FIELDS};
  static constexpr std::string_view kAllocationFieldNames[] = {
      ALLOCATION_FIELDS};
#undef X
  v8::Local<v8::DictionaryTemplate> nodeTemplate =
      PerIsolateData::For(isolate)->GetDictionaryTemplate(
          isolate, DictionaryTemplateId::kHeapProfileNode, kNodeFieldNames);
  v8::Local<v8::DictionaryTemplate> allocationTemplate =
      PerIsolateData::For(isolate)->GetDictionaryTemplate(
          isolate,
          DictionaryTemplateId::kHeapAllocation,
          kAllocationFieldNames);
#else
#define X(name) v8::Local<v8::String> str_##name = NewInternalizedString(#name);
  NODE_FIELDS
  ALLOCATION_FIELDS
#undef X
#endif
  v8::Local<v8::Integer> zero = NewInteger(0);

 public:
  v8::Local<v8::Value> TranslateAllocationProfile(
      v8::AllocationProfile::Node* node) {
    v8::EscapableHandleScope scope(isolate);
    v8::Local<v8::Array> children = NewArray(node->children.size());
    for (size_t i = 0; i < node->children.size(); i++) {
      Set(children, i, TranslateAllocationProfile(node->children[i]));
    }

    v8::Local<v8::Array> allocations = NewArray(node->allocations.size());
    for (size_t i = 0; i < node->allocations.size(); i++) {
      auto alloc = node->allocations[i];
      Set(allocations,
          i,
          CreateAllocation(NewNumber(alloc.count), NewNumber(alloc.size)));
    }

    return scope.Escape(CreateNode(
        node->name,
        node->script_name,
        NewInteger(node->script_id),
        NewInteger(node->line_number),
        node->column_number == 0 ? zero : NewInteger(node->column_number),
        children,
        allocations));
  }

  v8::Local<v8::Value> TranslateAllocationProfile(
      v8::AllocationProfile::Node* node,
      const AllocationProfileNodeStatsMap* allocation_stats) {
    if (!allocation_stats) {
      return TranslateAllocationProfile(node);
    }
    const AllocationStatKeys keys(isolate);
    return TranslateAllocationNode(node, *allocation_stats, keys);
  }

  v8::Local<v8::Value> TranslateAllocationProfile(Node* node) {
    if (node->has_allocation_stats) {
      const AllocationStatKeys keys(isolate);
      return TranslateCppNode(node, isolate->GetCurrentContext(), &keys);
    }
    return TranslateCppNode(node, v8::Local<v8::Context>(), nullptr);
  }

 private:
  v8::Local<v8::Value> TranslateAllocationNode(
      v8::AllocationProfile::Node* node,
      const AllocationProfileNodeStatsMap& allocation_stats,
      const AllocationStatKeys& keys) {
    v8::EscapableHandleScope scope(isolate);
    v8::Local<v8::Array> children = NewArray(node->children.size());
    for (size_t i = 0; i < node->children.size(); i++) {
      Set(children,
          i,
          TranslateAllocationNode(node->children[i], allocation_stats, keys));
    }

    auto node_stats = allocation_stats.find(node->node_id);
    v8::Local<v8::Array> allocations =
        (node_stats == allocation_stats.end() || node_stats->second.empty())
            ? NewArray(0)
            : TranslateAllocationStats(isolate, &node_stats->second, &keys);

    return scope.Escape(CreateNode(
        node->name,
        node->script_name,
        NewInteger(node->script_id),
        NewInteger(node->line_number),
        node->column_number == 0 ? zero : NewInteger(node->column_number),
        children,
        allocations));
  }

  v8::Local<v8::Value> TranslateCppNode(Node* node,
                                        v8::Local<v8::Context> ctx,
                                        const AllocationStatKeys* keys) {
    v8::EscapableHandleScope scope(isolate);
    v8::Local<v8::Array> children = NewArray(node->children.size());
    for (size_t i = 0; i < node->children.size(); i++) {
      Set(children, i, TranslateCppNode(node->children[i].get(), ctx, keys));
    }

    v8::Local<v8::Array> allocations = NewArray(node->allocations.size());
    for (size_t i = 0; i < node->allocations.size(); i++) {
      const auto& alloc = node->allocations[i];
      Set(allocations,
          i,
          keys ? CreateAllocationObject(ctx, isolate, *keys, alloc.stats)
               : CreateAllocation(NewNumber(alloc.count),
                                  NewNumber(alloc.size)));
    }

    return scope.Escape(CreateNode(
        NewString(node->name.c_str()),
        NewString(node->script_name.c_str()),
        NewInteger(node->script_id),
        NewInteger(node->line_number),
        node->column_number == 0 ? zero : NewInteger(node->column_number),
        children,
        allocations));
  }

  v8::Local<v8::Object> CreateNode(v8::Local<v8::String> name,
                                   v8::Local<v8::String> scriptName,
                                   v8::Local<v8::Integer> scriptId,
                                   v8::Local<v8::Integer> lineNumber,
                                   v8::Local<v8::Integer> columnNumber,
                                   v8::Local<v8::Array> children,
                                   v8::Local<v8::Array> allocations) {
#if DD_V8_HAS_DICTIONARY_TEMPLATE
#define X(name) name,
    v8::MaybeLocal<v8::Value> values[] = {NODE_FIELDS};
#undef X
    return nodeTemplate->NewInstance(context, values);
#else
    v8::Local<v8::Object> js_node = NewObject();
#define X(name) Set(js_node, str_##name, name);
    NODE_FIELDS
#undef X
    return js_node;
#endif
#undef NODE_FIELDS
  }

  v8::Local<v8::Object> CreateAllocation(v8::Local<v8::Number> count,
                                         v8::Local<v8::Number> sizeBytes) {
#if DD_V8_HAS_DICTIONARY_TEMPLATE
#define X(name) name,
    v8::MaybeLocal<v8::Value> values[] = {ALLOCATION_FIELDS};
#undef X
    return allocationTemplate->NewInstance(context, values);
#else
    v8::Local<v8::Object> js_alloc = NewObject();
#define X(name) Set(js_alloc, str_##name, name);
    ALLOCATION_FIELDS
#undef X
    return js_alloc;
#endif
#undef ALLOCATION_FIELDS
  }

 public:
  HeapProfileTranslator() = default;
};

std::shared_ptr<Node> TranslateAllocationProfileToCppImpl(
    v8::AllocationProfile::Node* node,
    const AllocationProfileNodeStatsMap* stats,
    bool with_allocation_stats,
    bool is_root) {
  std::vector<std::shared_ptr<Node>> children;
  children.reserve(node->children.size());
  for (auto& child : node->children) {
    auto translated = TranslateAllocationProfileToCppImpl(
        child, stats, with_allocation_stats, false);
    if (translated) {
      children.push_back(std::move(translated));
    }
  }

  std::vector<Node::Allocation> allocations;
  if (stats) {
    auto it = stats->find(node->node_id);
    if (it != stats->end()) {
      allocations.reserve(it->second.size());
      for (const auto& entry : it->second) {
        const auto& entry_stats = entry.second;
        const bool keep = with_allocation_stats
                              ? (entry_stats.inuse_objects > 0 ||
                                 entry_stats.alloc_objects > 0)
                              : (entry_stats.inuse_objects > 0);
        if (keep) {
          const uint64_t capped =
              std::min<uint64_t>(entry_stats.inuse_objects,
                                 std::numeric_limits<unsigned int>::max());
          allocations.push_back(
              {entry.first, static_cast<unsigned int>(capped), entry_stats});
        }
      }
      if (allocations.size() > 1) {
        std::sort(allocations.begin(),
                  allocations.end(),
                  [](const Node::Allocation& a, const Node::Allocation& b) {
                    return a.size < b.size;
                  });
      }
    }
    if (!is_root && allocations.empty() && children.empty()) {
      return nullptr;
    }
  } else {
    allocations.reserve(node->allocations.size());
    for (const auto& allocation : node->allocations) {
      allocations.push_back({allocation.size, allocation.count, {}});
    }
  }

  auto new_node = std::make_shared<Node>();
  new_node->line_number = node->line_number;
  new_node->column_number = node->column_number;
  new_node->script_id = node->script_id;
  Nan::Utf8String name(node->name);
  new_node->name.assign(*name, name.length());
  Nan::Utf8String script_name(node->script_name);
  new_node->script_name.assign(*script_name, script_name.length());
  new_node->children = std::move(children);
  new_node->allocations = std::move(allocations);
  new_node->has_allocation_stats = with_allocation_stats;
  return new_node;
}
}  // namespace

std::shared_ptr<Node> TranslateAllocationProfileToCpp(
    v8::AllocationProfile::Node* node,
    const AllocationProfileNodeStatsMap* stats,
    bool with_allocation_stats) {
  return TranslateAllocationProfileToCppImpl(
      node, stats, with_allocation_stats, true);
}

v8::Local<v8::Value> TranslateAllocationProfile(
    v8::AllocationProfile::Node* node,
    const AllocationProfileNodeStatsMap* allocation_stats) {
  return HeapProfileTranslator().TranslateAllocationProfile(node,
                                                            allocation_stats);
}

v8::Local<v8::Value> TranslateAllocationProfile(Node* node) {
  return HeapProfileTranslator().TranslateAllocationProfile(node);
}

}  // namespace dd

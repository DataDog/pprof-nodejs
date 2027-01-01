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

#include <node_version.h>
#include <v8-version.h>

// Centralized V8 / Node.js / platform capability macros.
// Call sites test these named features (0 or 1), never raw version numbers, so
// dropping a Node.js major version is a single-file update here.

#ifndef _WIN32
#define DD_WALL_USE_SIGPROF 1
#else
#define DD_WALL_USE_SIGPROF 0
#endif

// V8 11.6..12.6 (Node.js 21–22): non-recursive code-event-dispatcher lock can
// deadlock with GC code-space compaction while starting CpuProfiler
// (https://issues.chromium.org/issues/41497149). Fixed in V8 12.7.
#if (V8_MAJOR_VERSION == 11 && V8_MINOR_VERSION >= 6) ||                       \
    (V8_MAJOR_VERSION == 12 && V8_MINOR_VERSION < 7)
#define DD_V8_HAS_CODE_SPACE_COMPACTION_DEADLOCK 1
#else
#define DD_V8_HAS_CODE_SPACE_COMPACTION_DEADLOCK 0
#endif

// V8 12.3+ (Node.js 22+): v8::DictionaryTemplate.
#if V8_MAJOR_VERSION > 12 || (V8_MAJOR_VERSION == 12 && V8_MINOR_VERSION >= 3)
#define DD_V8_HAS_DICTIONARY_TEMPLATE 1
#else
#define DD_V8_HAS_DICTIONARY_TEMPLATE 0
#endif

// Node.js 22+: Isolate::GetContinuationPreservedEmbedderData() and V8 internal
// CPED / embedder-slot offsets (used by AsyncContextFrame from Node.js 22.7+).
#if NODE_MAJOR_VERSION >= 22
#define DD_V8_HAS_CPED 1
#else
#define DD_V8_HAS_CPED 0
#endif

#if DD_WALL_USE_SIGPROF && DD_V8_HAS_CPED
#define DD_WALL_USE_CPED 1
#else
#define DD_WALL_USE_CPED 0
#endif

// Node.js 23+ (V8 12.9+): API objects with embedder slots use
// kJSAPIObjectWithEmbedderSlotsHeaderSize instead of kJSObjectHeaderSize.
#if NODE_MAJOR_VERSION >= 23
#define DD_V8_HAS_API_OBJECT_EMBEDDER_SLOTS_HEADER 1
#else
#define DD_V8_HAS_API_OBJECT_EMBEDDER_SLOTS_HEADER 0
#endif

// Node.js 24+ (V8 13.6+): String::Utf8LengthV2 and String::WriteUtf8V2.
#if NODE_MAJOR_VERSION >= 24
#define DD_V8_HAS_WRITE_UTF8_V2 1
#else
#define DD_V8_HAS_WRITE_UTF8_V2 0
#endif

// Node.js 24+: signal-safe async ID lookup reads the entered context via a
// pre-checked HandleScope slot rather than
// AsyncHooksGetExecutionAsyncId(isolate).
#if DD_WALL_USE_SIGPROF && NODE_MAJOR_VERSION >= 24
#define DD_WALL_ASYNC_ID_USES_CONTEXT 1
#else
#define DD_WALL_ASYNC_ID_USES_CONTEXT 0
#endif

// Node.js 25+ (V8 14+): v8::internal::HandleScopeData is declared in
// v8-internal.h.
#if NODE_MAJOR_VERSION >= 25
#define DD_V8_DECLARES_HANDLE_SCOPE_DATA 1
#else
#define DD_V8_DECLARES_HANDLE_SCOPE_DATA 0
#endif

// V8 14+ (Node.js 25+): CpuProfileNode::LineTick::column field.
#if V8_MAJOR_VERSION >= 14
#define DD_V8_HAS_LINE_TICK_COLUMN 1
#else
#define DD_V8_HAS_LINE_TICK_COLUMN 0
#endif

// Node.js 26+ (V8 14.6+): Object::{Get,Set}AlignedPointerFromInternalField
// require an explicit v8::EmbedderDataTypeTag.
#if NODE_MAJOR_VERSION >= 26
#define DD_V8_HAS_EMBEDDER_DATA_TYPE_TAG 1
#else
#define DD_V8_HAS_EMBEDDER_DATA_TYPE_TAG 0
#endif

// Node.js 26+ (V8 14.6+): AllocationProfile::Sample::is_live and GC-collected
// allocation sampling flags.
#if NODE_MAJOR_VERSION >= 26
#define DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS 1
#else
#define DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS 0
#endif

// POSIX + Node.js 26: verified HeapProfiler internal layout for in-place
// pruning of GC-collected allocation samples.
#if !defined(_WIN32) && NODE_MAJOR_VERSION == 26
#define DD_USE_SAMPLING_HEAP_PRUNER 1
#else
#define DD_USE_SAMPLING_HEAP_PRUNER 0
#endif

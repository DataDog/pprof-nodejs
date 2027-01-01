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

#include <node.h>
#include <v8.h>

#include "v8-compat.hh"

namespace dd {

// Read and write the embedder pointer stored in an object's internal field.
// Node 26 requires an EmbedderDataTypeTag on both ends.

inline void* GetAlignedPointerFromInternalField(v8::Object* object, int index) {
#if DD_V8_HAS_EMBEDDER_DATA_TYPE_TAG
  return object->GetAlignedPointerFromInternalField(
      index, v8::kEmbedderDataTypeTagDefault);
#else
  return object->GetAlignedPointerFromInternalField(index);
#endif
}

inline void SetAlignedPointerInInternalField(v8::Local<v8::Object> object,
                                             int index,
                                             void* value) {
#if DD_V8_HAS_EMBEDDER_DATA_TYPE_TAG
  object->SetAlignedPointerInInternalField(
      index, value, v8::kEmbedderDataTypeTagDefault);
#else
  object->SetAlignedPointerInInternalField(index, value);
#endif
}

}  // namespace dd

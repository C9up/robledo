#include "robledo_jsi.h"

#include <jni.h>

#include <optional>
#include <string>
#include <vector>

#include "robledo_client.h"

namespace robledo {

using namespace facebook;

namespace {

std::string take(RobledoBuf buf) {
  std::string s(reinterpret_cast<const char*>(buf.ptr), buf.len);
  robledo_buf_free(buf);
  return s;
}

/** A Uint8Array (any typed-array view) or an ArrayBuffer, as bytes. */
struct Bytes {
  std::optional<jsi::ArrayBuffer> buffer;
  size_t offset = 0;
  size_t length = 0;
};

Bytes bytesOf(jsi::Runtime& rt, jsi::Object object) {
  Bytes out;
  if (object.isArrayBuffer(rt)) {
    out.buffer.emplace(object.getArrayBuffer(rt));
    out.length = out.buffer->size(rt);
    return out;
  }
  jsi::Value inner = object.getProperty(rt, "buffer");
  jsi::Value byteOffset = object.getProperty(rt, "byteOffset");
  jsi::Value byteLength = object.getProperty(rt, "byteLength");
  if (!inner.isObject() || !byteOffset.isNumber() || !byteLength.isNumber() ||
      !inner.getObject(rt).isArrayBuffer(rt)) {
    throw jsi::JSError(rt, "[robledo] receive expects an ArrayBuffer or a Uint8Array");
  }
  out.buffer.emplace(inner.getObject(rt).getArrayBuffer(rt));
  out.offset = static_cast<size_t>(byteOffset.getNumber());
  out.length = static_cast<size_t>(byteLength.getNumber());
  if (out.offset > out.buffer->size(rt) || out.length > out.buffer->size(rt) - out.offset) {
    throw jsi::JSError(rt, "[robledo] a view runs past its buffer");
  }
  return out;
}

/// Argument `i` as a string, or a refusal that names it.
std::string text(jsi::Runtime& rt, const jsi::Value* args, size_t count, size_t i, const char* what) {
  if (i >= count || !args[i].isString()) {
    throw jsi::JSError(rt, std::string("[robledo] ") + what + " must be a string");
  }
  return args[i].getString(rt).utf8(rt);
}

/// The text of a call into the Rust client, or its refusal as a JS error.
std::string orThrow(jsi::Runtime& rt, int32_t code, RobledoBuf out, const char* prefix) {
  std::string text = take(out);
  if (code != 0) {
    throw jsi::JSError(rt, prefix + text);
  }
  return text;
}

void define(jsi::Runtime& rt, jsi::Object& target, const char* name, unsigned arity, jsi::HostFunctionType body) {
  target.setProperty(
      rt, name, jsi::Function::createFromHostFunction(rt, jsi::PropNameID::forAscii(rt, name), arity, std::move(body)));
}

#define ROBLEDO_ARGS jsi::Runtime &rt, const jsi::Value &, const jsi::Value *args, size_t count

} // namespace

void install(jsi::Runtime& rt) {
  jsi::Object robledo(rt);
  define(rt, robledo, "status", 0, [](ROBLEDO_ARGS) -> jsi::Value {
    RobledoBuf out{};
    int32_t code = robledo_status(&out);
    return jsi::String::createFromUtf8(rt, orThrow(rt, code, out, "[robledo] "));
  });
  define(rt, robledo, "verify", 2, [](ROBLEDO_ARGS) -> jsi::Value {
    auto manifest = text(rt, args, count, 0, "manifest");
    auto signature = text(rt, args, count, 1, "signature");
    RobledoBuf out{};
    int32_t code = robledo_verify(
        reinterpret_cast<const uint8_t*>(manifest.data()),
        manifest.size(),
        reinterpret_cast<const uint8_t*>(signature.data()),
        signature.size(),
        &out);
    return jsi::String::createFromUtf8(rt, orThrow(rt, code, out, ""));
  });
  // The bytes are read in place, straight from the JS buffer: no copy is kept.
  define(rt, robledo, "receive", 2, [](ROBLEDO_ARGS) -> jsi::Value {
    auto path = text(rt, args, count, 0, "path");
    if (count < 2 || !args[1].isObject()) {
      throw jsi::JSError(rt, "[robledo] receive expects an ArrayBuffer or a Uint8Array");
    }
    Bytes bytes = bytesOf(rt, args[1].getObject(rt));
    RobledoBuf out{};
    int32_t code = robledo_receive(
        reinterpret_cast<const uint8_t*>(path.data()),
        path.size(),
        bytes.buffer->data(rt) + bytes.offset,
        bytes.length,
        &out);
    orThrow(rt, code, out, "");
    return jsi::Value::undefined();
  });
  define(rt, robledo, "finish", 0, [](ROBLEDO_ARGS) -> jsi::Value {
    RobledoBuf out{};
    int32_t code = robledo_finish(&out);
    return jsi::String::createFromUtf8(rt, orThrow(rt, code, out, ""));
  });
  define(rt, robledo, "ready", 0, [](ROBLEDO_ARGS) -> jsi::Value {
    RobledoBuf out{};
    int32_t code = robledo_ready(&out);
    orThrow(rt, code, out, "[robledo] ");
    return jsi::Value::undefined();
  });
  rt.global().setProperty(rt, "__robledo", robledo);
}

} // namespace robledo

// The app's start (com.c9up.robledo.Robledo.bundleFile): open the store with
// the config the build wrote; the bundle to launch, or null for the app's own.
extern "C" JNIEXPORT jstring JNICALL Java_com_c9up_robledo_Robledo_nativeOpen(
    JNIEnv* env, jclass, jstring dir, jbyteArray config) {
  const char* dirChars = env->GetStringUTFChars(dir, nullptr);
  std::string dirString(dirChars);
  env->ReleaseStringUTFChars(dir, dirChars);
  jsize configLen = env->GetArrayLength(config);
  std::vector<uint8_t> configBytes(static_cast<size_t>(configLen));
  if (configLen > 0) {
    env->GetByteArrayRegion(config, 0, configLen, reinterpret_cast<jbyte*>(configBytes.data()));
  }
  RobledoBuf out{};
  int32_t code = robledo_open(
      reinterpret_cast<const uint8_t*>(dirString.data()),
      dirString.size(),
      configBytes.data(),
      configBytes.size(),
      &out);
  std::string text(reinterpret_cast<const char*>(out.ptr), out.len);
  robledo_buf_free(out);
  if (code != 0) {
    jclass error = env->FindClass("java/lang/IllegalStateException");
    env->ThrowNew(error, ("[robledo] " + text).c_str());
    return nullptr;
  }
  return text.empty() ? nullptr : env->NewStringUTF(text.c_str());
}

#include "runtime.hpp"
#include "graphics.hpp"
#include <format>
#include <iostream>

namespace apk {
    Addr Host::object(string type) {
        auto handle = alloc(8);
        objects.emplace(handle, std::move(type));
        return handle;
    }
    Addr Host::clazz(const string& name) {
        auto& id = classes[name];
        if (!id) id = object("java/lang/Class");
        return id;
    }
    Addr Host::makeString(const string& value) {
        auto ref = object("java/lang/String");
        strings.emplace(ref, value);
        return ref;
    }
    Addr Host::table(const string& prefix, int count) {
        auto ptr = alloc(count * 8);
        for (int i = 0; i < count; i++) put(ptr + i * 8, trap(prefix + std::to_string(i)));
        auto ref = alloc(8);
        put(ref, ptr);
        return ref;
    }
    Addr Host::argument(Addr va) {
        int off = get<int>(va + 24);
        return get<Addr>(off < 0 ? get<Addr>(va + 8) + off : get<Addr>(va));
    }

    std::vector<Addr> Host::methodArgs(int rawSlot, Addr argPtr, size_t count) {
        int    style    = 1; // 0 = Direct, 1 = VaList, 2 = JValueArray
        size_t firstReg = 3;
        if (rawSlot >= 28 && rawSlot <= 30) {
            style = rawSlot - 28;
        } else if (rawSlot >= 34 && rawSlot <= 63) {
            style = (rawSlot - 34) % 3;
        } else if (rawSlot >= 64 && rawSlot <= 93) {
            style    = (rawSlot - 64) % 3;
            firstReg = 4;
        } else if (rawSlot >= 114 && rawSlot <= 143) {
            style = (rawSlot - 114) % 3;
        }
        if (style == 1) return arguments(argPtr, count);
        std::vector<Addr> out;
        out.reserve(count);
        if (style == 2) {
            for (size_t i = 0; i < count; ++i) out.push_back(argPtr ? get<Addr>(argPtr + i * 8) : 0);
            return out;
        }
        const auto& x  = state().x;
        const Addr  sp = state().sp;
        for (size_t i = 0; i < count; ++i) {
            const size_t reg = firstReg + i;
            out.push_back(reg < 8 ? x[reg] : get<Addr>(sp + (reg - 8) * 8));
        }
        return out;
    }

    Addr Host::methodArg(int rawSlot, Addr argPtr) {
        return methodArgs(rawSlot, argPtr, 1).front();
    }

    Addr Host::newPrimArray(size_t count, uint32_t elemBytes) {
        if (count > (32ull << 20) / std::max<uint32_t>(1, elemBytes))
            throw std::runtime_error("primitive array limit");
        Addr id            = object("[B");
        arrayElemSizes[id] = elemBytes;
        arrays[id].resize(count * elemBytes, 0);
        return id;
    }

    Addr Host::java(const string& name) {
        auto& x = state().x;
        Addr  a = x[0], b = x[1], c = x[2], d = x[3];
        if (a == vm) {
            if (name == "vm:4" || name == "vm:6" || name == "vm:7") {
                put(b, env);
                return 0;
            }
            if (name == "vm:5") return 0;
        }
        if (a != env || !name.starts_with("jni:")) throw std::runtime_error("invalid JNIEnv");
        auto className = [&]() -> string {
            for (auto& [label, id] : classes)
                if (id == b) return label;
            throw std::runtime_error("unknown jclass");
        };
        auto slot = std::stoi(name.substr(4));
        if (slot == 4) return 0x10006;
        if (slot == 24) return b == c;

        auto defaultStaticField = [&](const string& owner, const Method& f) -> uint64_t {
            if (auto sit = staticFields.find({owner, f.name}); sit != staticFields.end()) return sit->second;
            if (f.signature == "Ljava/lang/String;") {
                string val;
                if (f.name == "MODEL" || f.name == "DEVICE" || f.name == "PRODUCT") val = "NetherLink Win64";
                else if (f.name == "MANUFACTURER" || f.name == "BRAND") val = "Android";
                else if (f.name == "HARDWARE" || f.name == "BOARD") val = "netherlink";
                else if (f.name == "RELEASE") val = "15";
                else if (f.name == "FINGERPRINT") val = "Android/netherlink/netherlink:15/AP3A/1:user/release-keys";
                else if (f.name == "AUDIO_SERVICE") val = "audio";
                else if (f.name == "PROPERTY_OUTPUT_SAMPLE_RATE") val = "android.media.property.OUTPUT_SAMPLE_RATE";
                else if (f.name == "PROPERTY_OUTPUT_FRAMES_PER_BUFFER")
                    val = "android.media.property.OUTPUT_FRAMES_PER_BUFFER";
                const Addr sref               = makeString(val);
                staticFields[{owner, f.name}] = sref;
                return sref;
            }
            if (f.name == "SDK_INT") return 35;
            if (f.name == "DEFAULT") return 0;
            if (owner == "android/media/AudioFormat") {
                if (f.name == "CHANNEL_OUT_DEFAULT" || f.name == "CHANNEL_IN_DEFAULT" || f.name == "ENCODING_DEFAULT")
                    return 1;
                if (f.name == "CHANNEL_OUT_MONO" || f.name == "CHANNEL_OUT_FRONT_LEFT") return 4;
                if (f.name == "CHANNEL_OUT_FRONT_RIGHT") return 8;
                if (f.name == "CHANNEL_OUT_STEREO" || f.name == "CHANNEL_IN_STEREO") return 12;
                if (f.name == "CHANNEL_IN_MONO" || f.name == "CHANNEL_OUT_FRONT_CENTER") return 16;
                if (f.name == "CHANNEL_OUT_QUAD") return 204;
                if (f.name == "CHANNEL_OUT_5POINT1") return 252;
                if (f.name == "CHANNEL_OUT_7POINT1") return 1020;
                if (f.name == "CHANNEL_OUT_SURROUND") return 1052;
                if (f.name == "CHANNEL_OUT_7POINT1_SURROUND") return 6396;
                if (f.name == "ENCODING_PCM_16BIT") return 2;
                if (f.name == "ENCODING_PCM_8BIT") return 3;
                if (f.name == "ENCODING_PCM_FLOAT") return 4;
            }
            if (owner == "android/media/AudioManager") {
                if (f.name == "STREAM_MUSIC") return 3;
                if (f.name == "STREAM_SYSTEM" || f.name == "GET_DEVICES_INPUTS" || f.name == "AUDIOFOCUS_GAIN"
                    || f.name == "AUDIOFOCUS_REQUEST_GRANTED")
                    return 1;
                if (f.name == "STREAM_RING" || f.name == "GET_DEVICES_OUTPUTS") return 2;
                if (f.name == "GET_DEVICES_ALL") return 3;
                if (f.name == "STREAM_ALARM") return 4;
                if (f.name == "STREAM_NOTIFICATION") return 5;
            }
            if (owner == "android/media/AudioTrack") {
                if (f.name == "MODE_STREAM" || f.name == "STATE_INITIALIZED" || f.name == "PLAYSTATE_STOPPED"
                    || f.name == "WRITE_NON_BLOCKING")
                    return 1;
                if (f.name == "STATE_NO_STATIC_DATA" || f.name == "PLAYSTATE_PAUSED") return 2;
                if (f.name == "PLAYSTATE_PLAYING") return 3;
                if (f.name == "ERROR") return uint64_t(int64_t(-1));
                if (f.name == "ERROR_BAD_VALUE") return uint64_t(int64_t(-2));
                if (f.name == "ERROR_INVALID_OPERATION") return uint64_t(int64_t(-3));
            }
            return 0;
        };

        switch (slot) {
        case 6:
            return clazz(text(b));
        case 10: {
            const string cn = className();
            return cn == "java/lang/Object" ? 0 : clazz("java/lang/Object");
        }
        case 11:
            return 1;
        case 20:
        case 21:
        case 25:
        case 226:
            return b;
        case 13:
        case 14:
        case 15:
        case 16:
        case 17:
        case 19:
        case 22:
        case 23:
        case 26:
        case 216:
        case 227:
        case 228:
            return 0;
        case 232:
            return b ? 2 : 0;
        case 27:
            return object(className());
        case 31:
            return objects.contains(b) ? clazz(objects.at(b)) : clazz("java/lang/Object");
        case 32:
            return b == 0 || (objects.contains(b) && (c == 0 || clazz(objects.at(b)) == c));
        case 33:
        case 113:
        case 94:
        case 144: {
            Addr id = alloc(8);
            ids.emplace(id, Method{className(), text(c), text(d)});
            return id;
        }
        case 34:
        case 35:
        case 36: {
            const auto& method = ids.at(c);
            if (method.type == "java/lang/Class" && method.name == "getClassLoader"
                && method.signature == "()Ljava/lang/ClassLoader;")
                return classLoader;
            if (method.type == "java/lang/ClassLoader"
                && (method.name == "findClass" || method.name == "loadClass")
                && method.signature == "(Ljava/lang/String;)Ljava/lang/Class;") {
                auto type = strings.at(methodArg(slot, d));
                std::replace(type.begin(), type.end(), '.', '/');
                return clazz(type);
            }
            return invoke(slot, b, method, d);
        }
        case 37: case 38: case 39:
        case 40: case 41: case 42:
        case 43: case 44: case 45:
        case 46: case 47: case 48:
        case 49: case 50: case 51:
        case 52: case 53: case 54:
        case 55: case 56: case 57:
        case 58: case 59: case 60:
        case 61: case 62: case 63:
        case 114: case 115: case 116:
        case 117: case 118: case 119:
        case 120: case 121: case 122:
        case 123: case 124: case 125:
        case 126: case 127: case 128:
        case 129: case 130: case 131:
        case 132: case 133: case 134:
        case 135: case 136: case 137:
        case 138: case 139: case 140:
        case 141: case 142: case 143:
            return invoke(slot, b, ids.at(c), d);
        case 64: case 65: case 66: case 67: case 68: case 69:
        case 70: case 71: case 72: case 73: case 74: case 75:
        case 76: case 77: case 78: case 79: case 80: case 81:
        case 82: case 83: case 84: case 85: case 86: case 87:
        case 88: case 89: case 90: case 91: case 92: case 93:
            return invoke(slot, b, ids.at(d), x[4]);
        case 28:
        case 29:
        case 30: {
            auto& method = ids.at(c);
            if (method.name == "<init>" && method.type == "java/security/spec/X509EncodedKeySpec"
                && method.signature == "([B)V") {
                Addr ref  = object(method.type);
                keys[ref] = arrays.at(methodArg(slot, d));
                return ref;
            }
            if (method.name == "<init>" && method.type == "android/media/AudioTrack") {
                Addr ref       = object(method.type);
                int  sr        = 48000;
                int  ch        = 2;
                if (method.signature.starts_with("(IIIIII")) {
                    const auto args = methodArgs(slot, d, 6);
                    if (args[1] >= 8000 && args[1] <= 192000) sr = int(args[1]);
                    ch = (args[2] == 4 || args[2] == 16) ? 1 : 2;
                }
                instanceFields[{ref, "sampleRate"}] = uint64_t(sr);
                instanceFields[{ref, "channels"}]   = uint64_t(ch);
                if (audio) (void)audio->openPcmTrack(ref, ch, sr);
                return ref;
            }
            if (method.name == "<init>") return object(method.type);
            break;
        }
        case 95: case 96: case 97: case 98: case 99: case 100: case 101: case 102: case 103: {
            const auto& f = ids.at(c);
            if (b == config) {
                if (slot == 100 && f.signature == "I") {
                    if (f.name == "densityDpi") return 160;
                    if (f.name == "screenWidthDp") return graphics ? graphics->layout.width : 1280;
                    if (f.name == "screenHeightDp") return graphics ? graphics->layout.height : 720;
                    if (f.name == "orientation") return 2;
                }
                if (slot == 102 && f.name == "fontScale") {
                    state().v[0][0] = 0x3f800000;
                    return 0;
                }
            }
            const auto fit = instanceFields.find({b, f.name});
            const uint64_t raw = (fit != instanceFields.end()) ? fit->second : 0ULL;
            if (slot == 102) {
                state().v[0][0] = uint32_t(raw);
                return 0;
            }
            if (slot == 103) {
                state().v[0][0] = raw;
                return 0;
            }
            return raw;
        }
        case 104: case 105: case 106: case 107: case 108: case 109: case 110: case 111: case 112: {
            const auto& f = ids.at(c);
            uint64_t    val = d;
            if (slot == 111) val = uint32_t(state().v[0][0]);
            else if (slot == 112) val = state().v[0][0];
            instanceFields[{b, f.name}] = val;
            return 0;
        }
        case 145: case 146: case 147: case 148: case 149: case 150: case 151: case 152: case 153: {
            const auto&    f   = ids.at(c);
            const uint64_t raw = defaultStaticField(className(), f);
            if (slot == 152) {
                state().v[0][0] = uint32_t(raw);
                return 0;
            }
            if (slot == 153) {
                state().v[0][0] = raw;
                return 0;
            }
            return raw;
        }
        case 154: case 155: case 156: case 157: case 158: case 159: case 160: case 161: case 162: {
            const auto& f = ids.at(c);
            uint64_t    val = d;
            if (slot == 161) val = uint32_t(state().v[0][0]);
            else if (slot == 162) val = state().v[0][0];
            staticFields[{className(), f.name}] = val;
            return 0;
        }
        case 171: {
            if (objectArrays.contains(b)) return objectArrays.at(b).size();
            const uint32_t es = arrayElemSizes.contains(b) ? arrayElemSizes.at(b) : 1U;
            return arrays.at(b).size() / std::max<uint32_t>(1U, es);
        }
        case 172: {
            if (b > (1u << 20)) throw std::runtime_error("object array limit");
            Addr id = object("[Ljava/lang/Object;");
            objectArrays[id].assign(size_t(b), d);
            return id;
        }
        case 173: {
            const auto& arr = objectArrays.at(b);
            return c < arr.size() ? arr[size_t(c)] : 0;
        }
        case 174: {
            auto& arr = objectArrays.at(b);
            if (c < arr.size()) arr[size_t(c)] = d;
            return 0;
        }
        case 175: case 176: case 177: case 178:
        case 179: case 180: case 181: case 182: {
            static constexpr uint32_t kElemBytes[8] = {1, 1, 2, 2, 4, 8, 4, 8};
            return newPrimArray(b, kElemBytes[slot - 175]);
        }
        case 183: case 184: case 185: case 186:
        case 187: case 188: case 189: case 190:
        case 222: {
            auto& bytes = arrays.at(b);
            if (c) put<uint8_t>(c, 1);
            Addr ref               = allocate(std::max<size_t>(1, bytes.size()));
            pinnedArrayOwners[ref] = b;
            if (!bytes.empty()) write(ref, bytes.data(), bytes.size());
            return ref;
        }
        case 191: case 192: case 193: case 194:
        case 195: case 196: case 197: case 198:
        case 223: {
            auto& bytes = arrays.at(b);
            if (d <= 1 && !bytes.empty()) read(c, bytes.data(), bytes.size());
            if (d != 1) {
                if (auto pit = pinnedArrayOwners.find(c); pit != pinnedArrayOwners.end() && pit->second == b) {
                    pinnedArrayOwners.erase(pit);
                    release(c);
                }
            }
            return 0;
        }
        case 199: case 200: case 201: case 202:
        case 203: case 204: case 205: case 206:
        case 207: case 208: case 209: case 210:
        case 211: case 212: case 213: case 214: {
            auto&          bytes = arrays.at(b);
            const uint32_t es    = arrayElemSizes.contains(b) ? arrayElemSizes.at(b) : 1U;
            const size_t   total = bytes.size() / std::max<uint32_t>(1U, es);
            if (c > total || d > total - c) throw std::runtime_error("array range");
            if (d) {
                const size_t byteOff = c * es;
                const size_t byteLen = d * es;
                if (slot <= 206) write(x[4], bytes.data() + byteOff, byteLen);
                else read(x[4], bytes.data() + byteOff, byteLen);
            }
            return 0;
        }
        case 163: {
            if (c > 1u << 20) throw std::runtime_error("oversized UTF-16 string");
            std::wstring value(size_t(c), L'\0');
            if (c) read(b, value.data(), c * 2);
            return makeString(utf8(value));
        }
        case 164:
        case 165: {
            auto wide = utf16(strings.at(b));
            if (slot == 164) return wide.size();
            if (c) put<uint8_t>(c, 1);
            auto ptr = alloc(2 * (wide.size() + 1));
            write(ptr, wide.c_str(), 2 * (wide.size() + 1));
            return ptr;
        }
        case 166:
            return 0;
        case 167:
            return b ? makeString(text(b)) : 0;
        case 168:
            return strings.at(b).size();
        case 169:
            if (c) put<uint8_t>(c, 1);
            return cstring(strings.at(b));
        case 170:
            return 0;
        case 215: {
            auto owner = className();
            if (d > 4096) throw std::runtime_error("invalid JNI native count");
            for (Addr i = 0; i < d; i++) {
                auto entry                                       = get<std::array<Addr, 3>>(c + 24 * i);
                natives[{owner, text(entry[0]), text(entry[1])}] = entry[2];
            }
            return 0;
        }
        case 219:
            put(b, vm);
            return 0;
        case 229: {
            Addr ref           = object("java/nio/DirectByteBuffer");
            directBuffers[ref] = {b, uint64_t(c)};
            return ref;
        }
        case 230:
            return directBuffers.contains(b) ? directBuffers.at(b).first : 0;
        case 231:
            return directBuffers.contains(b) ? directBuffers.at(b).second : 0;
        }
        throw std::runtime_error("unsupported JNI call: " + name);
    }

    void Host::engine(bool initActivity, Graphics* gl, unsigned target, string goal, bool nativeReaders) {
        graphics     = gl;
        probing      = gl != nullptr;
        auto exports = load("libminecraftpe.so", nativeReaders);
        if (probing && !silentAudio && fmodJniOnLoad) {
            auto fmodVer = call(fmodJniOnLoad, {vm, 0});
            if (fmodVer < 0x10001 || fmodVer > 0x10008) throw std::runtime_error("FMOD JNI_OnLoad rejected");
        }
        auto version = call(exports.at("JNI_OnLoad"), {vm, 0});
        if (version != 0x10004 && version != 0x10006) throw std::runtime_error("JNI_OnLoad rejected");
        std::cout << std::format(
            "libraries={} relocations={} constructors={} JNI_OnLoad={:#x}\n",
            libraryCount,
            relocations,
            constructors,
            version
        );
        for (string method : {"nativeGetEngineVersion", "nativeGetGameSemVerString"}) {
            auto fn     = exports.at("Java_com_mojang_minecraftpe_MainActivity_" + method);
            auto result = call(fn, {env, activity});
            if (method == "nativeGetEngineVersion") engineVersion = strings.at(result);
            else gameSemVer = strings.at(result);
            std::cout << method << "=" << strings.at(result) << std::endl;
        }
        if (probing) {
            if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeSetTextboxText");
                it != exports.end())
                textChanged = it->second;
            if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeReturnKeyPressed");
                it != exports.end())
                returnPressed = it->second;
            if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeBackSpacePressed");
                it != exports.end())
                backspacePressed = it->second;
            if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeIsInGame");
                it != exports.end())
                nativeIsInGameEntry = it->second;
            if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeResize");
                it != exports.end())
                nativeResizeEntry = it->second;
        }
        if (initActivity || probing) {
            auto fn     = exports.at("Java_com_google_androidgamesdk_GameActivity_initializeNativeCode");
            Addr handle = call(
                fn,
                {env,
                 activity,
                 makeString("/data/files"),
                 makeString("/sdcard/files"),
                 makeString("/sdcard/obb"),
                 assets,
                 0,
                 config}
            );
            if (!handle || threads.size() < 2 || natives.empty())
                throw std::runtime_error("GameActivity handshake failed");
            std::cout << "GameActivity=" << handle << " registered=" << natives.size() << " threads=" << threads.size()
                      << std::endl;
            if (probing) {
                if (!goal.empty()) {
                    rpcEntry = exports.at("Java_com_mojang_minecraftpe_MainActivity_nativeJsCall");
                    stage    = Stage::probe;
                    if (goal == "hud") graphics->finishSwap = UINT32_MAX;
                }
                lifecycle(exports, handle);
                auto reached = [&]() {
                    if (goal.empty()) return ticks >= target;
                    if (goal == "rpc") return stage == Stage::startWorld;
                    if (goal == "world") return stage == Stage::hide;
                    return stage == Stage::done;
                };
                auto advance = [&] {
                    processInput(handle);
                    auto last   = gameTime.realtime() ? 0 : gameTime.read();
                    auto frames = graphics->swaps;
                    resume();
                    if (!gameTime.realtime() && graphics->swaps > frames) gameTime.advanceTo(last + 16666666);
                };
                for (unsigned i = 0; i < target + 128 && ticks < target && !reached(); ++i) advance();
                if (!reached()) throw std::runtime_error("tick budget: " + report());
                if (goal == "live") {
                    std::cout << "HUD ready. Close the window to exit." << std::endl;
                    for (;;) advance();
                }
                if (!goal.empty()) std::cout << report() << std::endl;
                std::cout << "ticks=" << ticks << " assets=" << assetCount << " valid_signatures=" << verified
                          << " swaps=" << graphics->swaps << " draws=" << graphics->draws << std::endl;
            }
        }
    }

    void Host::serve(Graphics& gl, const std::function<bool(Host&)>& step, bool nativeReaders) {
        graphics     = &gl;
        probing      = true;
        auto exports = load("libminecraftpe.so", nativeReaders);
        if (!silentAudio && fmodJniOnLoad) {
            auto fmodVer = call(fmodJniOnLoad, {vm, 0});
            if (fmodVer < 0x10001 || fmodVer > 0x10008) throw std::runtime_error("FMOD JNI_OnLoad rejected");
        }
        auto version = call(exports.at("JNI_OnLoad"), {vm, 0});
        if (version != 0x10004 && version != 0x10006) throw std::runtime_error("JNI_OnLoad rejected");
        for (string method : {"nativeGetEngineVersion", "nativeGetGameSemVerString"}) {
            auto fn     = exports.at("Java_com_mojang_minecraftpe_MainActivity_" + method);
            auto result = call(fn, {env, activity});
            if (method == "nativeGetEngineVersion") engineVersion = strings.at(result);
            else gameSemVer = strings.at(result);
        }
        if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeSetTextboxText");
            it != exports.end())
            textChanged = it->second;
        if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeReturnKeyPressed");
            it != exports.end())
            returnPressed = it->second;
        if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeBackSpacePressed");
            it != exports.end())
            backspacePressed = it->second;
        if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeIsInGame");
            it != exports.end())
            nativeIsInGameEntry = it->second;
        if (auto it = exports.find("Java_com_mojang_minecraftpe_MainActivity_nativeResize");
            it != exports.end())
            nativeResizeEntry = it->second;
        rpcEntry    = exports.at("Java_com_mojang_minecraftpe_MainActivity_nativeJsCall");
        auto fn     = exports.at("Java_com_google_androidgamesdk_GameActivity_initializeNativeCode");
        Addr handle = call(
            fn,
            {env,
             activity,
             makeString("/data/files"),
             makeString("/sdcard/files"),
             makeString("/sdcard/obb"),
             assets,
             0,
             config}
        );
        if (!handle || threads.size() < 2 || natives.empty())
            throw std::runtime_error("GameActivity handshake failed");
        lifecycle(exports, handle);
        stage = Stage::frame;
        while (step(*this)) {
            processInput(handle);
            auto last   = gameTime.realtime() ? 0 : gameTime.read();
            auto frames = graphics->swaps;
            resume();
            if (!gameTime.realtime() && graphics->swaps > frames) gameTime.advanceTo(last + 16666666);
        }
        if (audio) audio->stopAll();
    }

    void Host::render() {
        auto                 exports   = load("libsmoke.so");
        Addr                 callbacks = alloc(128), ref = alloc(80);
        std::array<Addr, 10> fields{
            callbacks,
            vm,
            env,
            activity,
            cstring("/data/files"),
            cstring("/sdcard/files"),
            35,
            0,
            assets,
            cstring("/sdcard/obb")
        };
        write(ref, fields.data(), sizeof fields);
        call(exports.at("ANativeActivity_onCreate"), {ref, 0, 0});
        for (auto slot : {0, 1, 7, 10, 3, 4, 5}) {
            auto fn = get<Addr>(callbacks + slot * 8);
            if (fn) call(fn, {ref, slot == 7 || slot == 10 ? window : 0});
        }
        if (frame.empty()) throw std::runtime_error("no guest frame posted");
    }
} // namespace apk

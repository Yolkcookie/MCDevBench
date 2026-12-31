#include "runtime.hpp"
#include "graphics.hpp"
#include "window.hpp"
#include <windows.h>
#include <wincrypt.h>
#include <bcrypt.h>
#include <format>

namespace apk {
    namespace {
        // Read Android v1 signer metadata (not verification of the entire APK).
        uint32_t packageHash(Source& apk) {
            uint32_t result = 0;
            bool     any    = false;
            for (auto& name : apk.list("META-INF/")) {
                if (!name.ends_with(".RSA") && !name.ends_with(".DSA") && !name.ends_with(".EC")) continue;
                auto            data = apk.read("META-INF/" + name, 1 << 20);
                CRYPT_DATA_BLOB blob{DWORD(data.size()), data.data()};
                struct Query {
                    HCERTSTORE store{};
                    HCRYPTMSG  message{};
                    ~Query() {
                        if (message) CryptMsgClose(message);
                        if (store) CertCloseStore(store, 0);
                    }
                } q;
                if (!CryptQueryObject(
                        CERT_QUERY_OBJECT_BLOB,
                        &blob,
                        CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED,
                        CERT_QUERY_FORMAT_FLAG_BINARY,
                        0,
                        nullptr,
                        nullptr,
                        nullptr,
                        &q.store,
                        &q.message,
                        nullptr
                    ))
                    throw std::runtime_error("invalid APK signer metadata");
                DWORD count = 0, size = sizeof count;
                if (!CryptMsgGetParam(q.message, CMSG_SIGNER_COUNT_PARAM, 0, &count, &size) || !count)
                    throw std::runtime_error("no APK signer");
                for (DWORD i = 0; i < count; i++) {
                    size = 0;
                    if (!CryptMsgGetParam(q.message, CMSG_SIGNER_CERT_INFO_PARAM, i, nullptr, &size))
                        throw std::runtime_error("bad signer reference");
                    Bytes info(size);
                    if (!CryptMsgGetParam(q.message, CMSG_SIGNER_CERT_INFO_PARAM, i, info.data(), &size))
                        throw std::runtime_error("bad signer certificate");
                    auto cert = CertFindCertificateInStore(
                        q.store,
                        X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
                        0,
                        CERT_FIND_SUBJECT_CERT,
                        info.data(),
                        nullptr
                    );
                    if (!cert) throw std::runtime_error("missing signer certificate");
                    uint32_t hash = 1;
                    for (DWORD j = 0; j < cert->cbCertEncoded; j++) hash = 31 * hash + int8_t(cert->pbCertEncoded[j]);
                    CertFreeCertificateContext(cert);
                    result ^= hash;
                    any     = true;
                }
            }
            if (!any) throw std::runtime_error("missing APK v1 signature block");
            return result;
        }

        bool verify(Bytes& der, Bytes& data, Bytes& signature) {
            CERT_PUBLIC_KEY_INFO* info = nullptr;
            DWORD                 size = 0;
            if (!CryptDecodeObjectEx(
                    X509_ASN_ENCODING,
                    X509_PUBLIC_KEY_INFO,
                    der.data(),
                    DWORD(der.size()),
                    CRYPT_DECODE_ALLOC_FLAG,
                    nullptr,
                    &info,
                    &size
                ))
                throw std::runtime_error("bad public key");
            BCRYPT_KEY_HANDLE key{};
            auto              ok = info->Algorithm.pszObjId && !std::strcmp(info->Algorithm.pszObjId, szOID_RSA_RSA)
                                && CryptImportPublicKeyInfoEx2(X509_ASN_ENCODING, info, 0, nullptr, &key);
            LocalFree(info);
            if (!ok) throw std::runtime_error("cannot import RSA public key");
            BCRYPT_PKCS1_PADDING_INFO alg{BCRYPT_SHA256_ALGORITHM};
            BYTE                      digest[32];
            bool                      valid =
                BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, data.data(), ULONG(data.size()), digest, sizeof digest)
                    >= 0
                && BCryptVerifySignature(
                       key,
                       &alg,
                       digest,
                       sizeof digest,
                       signature.data(),
                       ULONG(signature.size()),
                       BCRYPT_PAD_PKCS1
                   ) >= 0;
            BCryptDestroyKey(key);
            return valid;
        }
        string identifier(bool uuid) {
            uint8_t data[16];
            if (BCryptGenRandom(nullptr, data, sizeof data, BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
                throw std::runtime_error("entropy unavailable");
            data[6] = 0x40 | (data[6] & 15);
            data[8] = 0x80 | (data[8] & 63);
            string result;
            for (int i = 0; i < (uuid ? 16 : 8); ++i) {
                if (i == 4 || i == 6 || i == 8 || i == 10)
                    if (uuid) result += '-';
                result += std::format("{:02x}", data[i]);
            }
            return result;
        }
    } // namespace
    Addr Host::singleton(const string& type) {
        auto& id = singletons[type];
        if (!id) id = object(type);
        return id;
    }
    Addr Host::invoke(int rawSlot, Addr receiver, const Method& m, Addr va) {
        auto normalizeJniSlot = [](int s) -> int {
            if (s >= 64 && s <= 93) s -= 30;
            if (s >= 34 && s <= 36) return 35;
            if (s >= 37 && s <= 39) return 38;
            if (s >= 40 && s <= 51) return 50;
            if (s >= 52 && s <= 54) return 53;
            if (s >= 55 && s <= 60) return 56;
            if (s >= 61 && s <= 63) return 62;
            if (s >= 114 && s <= 116) return 115;
            if (s >= 117 && s <= 119) return 118;
            if (s >= 120 && s <= 131) return 130;
            if (s >= 132 && s <= 134) return 133;
            if (s >= 135 && s <= 140) return 136;
            if (s >= 141 && s <= 143) return 142;
            return s;
        };
        const int slot        = normalizeJniSlot(rawSlot);
        auto      argAt0      = [&]() { return methodArg(rawSlot, va); };
        auto      argsN       = [&](size_t count) { return methodArgs(rawSlot, va, count); };
        auto& [owner, n, sig] = m;
        const bool isStatic   = slot == 115 || slot == 118 || slot == 130 || slot == 133 || slot == 136 || slot == 142;
        if (isStatic && receiver != clazz(owner)) throw std::runtime_error("wrong static receiver");

        if (n == "getAssets" && sig == "()Landroid/content/res/AssetManager;") return assets;
        if ((n == "getApplicationContext" || n == "getApplication") && sig.starts_with("()Landroid/"))
            return activity ? activity : receiver;
        if (n == "getResources" && sig == "()Landroid/content/res/Resources;")
            return singleton("android/content/res/Resources");
        if (n == "getConfiguration" && sig == "()Landroid/content/res/Configuration;") return config;
        if (n == "getDisplayMetrics" && sig == "()Landroid/util/DisplayMetrics;") {
            Addr dm    = singleton("android/util/DisplayMetrics");
            int  w     = graphics ? graphics->layout.width : 1280;
            int  h     = graphics ? graphics->layout.height : 720;
            instanceFields[{dm, "widthPixels"}]   = uint64_t(w);
            instanceFields[{dm, "heightPixels"}]  = uint64_t(h);
            instanceFields[{dm, "densityDpi"}]    = 160ULL;
            instanceFields[{dm, "density"}]       = 0x3f800000ULL;
            instanceFields[{dm, "scaledDensity"}] = 0x3f800000ULL;
            instanceFields[{dm, "xdpi"}]          = 0x43200000ULL;
            instanceFields[{dm, "ydpi"}]          = 0x43200000ULL;
            return dm;
        }
        if ((n == "getMetrics" || n == "getRealMetrics") && sig == "(Landroid/util/DisplayMetrics;)V") {
            const Addr dm = argAt0();
            if (dm) {
                int w = graphics ? graphics->layout.width : 1280;
                int h = graphics ? graphics->layout.height : 720;
                instanceFields[{dm, "widthPixels"}]   = uint64_t(w);
                instanceFields[{dm, "heightPixels"}]  = uint64_t(h);
                instanceFields[{dm, "densityDpi"}]    = 160ULL;
                instanceFields[{dm, "density"}]       = 0x3f800000ULL;
                instanceFields[{dm, "scaledDensity"}] = 0x3f800000ULL;
                instanceFields[{dm, "xdpi"}]          = 0x43200000ULL;
                instanceFields[{dm, "ydpi"}]          = 0x43200000ULL;
            }
            return 0;
        }
        if (n == "getWindowManager" && sig == "()Landroid/view/WindowManager;")
            return singleton("android/view/WindowManager");
        if (n == "getDefaultDisplay" && sig == "()Landroid/view/Display;")
            return singleton("android/view/Display");
        if (n == "getWindow" && sig == "()Landroid/view/Window;")
            return singleton("android/view/Window");
        if (n == "getDecorView" && sig == "()Landroid/view/View;")
            return singleton("android/view/View");
        if (n == "getRefreshRate" && sig == "()F") {
            float hz = 60.0f;
            DEVMODEW dm{};
            dm.dmSize = sizeof(dm);
            if (EnumDisplaySettingsW(nullptr, ENUM_CURRENT_SETTINGS, &dm) != FALSE && dm.dmDisplayFrequency > 1U) {
                hz = std::clamp(float(dm.dmDisplayFrequency), 30.0f, 360.0f);
            }
            uint32_t bits = 0;
            std::memcpy(&bits, &hz, sizeof(bits));
            state().v[0]    = {};
            state().v[0][0] = bits;
            return 0;
        }
        if (n == "getPresentationDeadlineNanos" && sig == "()J") {
            float hz = 60.0f;
            DEVMODEW dm{};
            dm.dmSize = sizeof(dm);
            if (EnumDisplaySettingsW(nullptr, ENUM_CURRENT_SETTINGS, &dm) != FALSE && dm.dmDisplayFrequency > 1U) {
                hz = std::clamp(float(dm.dmDisplayFrequency), 30.0f, 360.0f);
            }
            return uint64_t(1'000'000'000.0 / double(hz));
        }
        if (n == "getAppVsyncOffsetNanos" && sig == "()J") return 0;
        if (n == "getWidth" && sig == "()I") return graphics ? graphics->layout.width : 1280;
        if (n == "getHeight" && sig == "()I") return graphics ? graphics->layout.height : 720;
        if (owner.ends_with("WindowInsets$Type") && sig == "()I") {
            if (n == "statusBars") return 1;
            if (n == "navigationBars") return 2;
            if (n == "captionBar") return 4;
            if (n == "systemBars") return 7;
            if (n == "ime") return 8;
            if (n == "systemGestures") return 16;
            if (n == "mandatorySystemGestures") return 32;
            if (n == "tappableElement") return 64;
            if (n == "displayCutout") return 128;
        }
        if (n == "getSystemService" && sig == "(Ljava/lang/String;)Ljava/lang/Object;") {
            const Addr sref = argAt0();
            const auto svc  = strings.contains(sref) ? strings.at(sref) : string{};
            if (svc == "audio") return singleton("android/media/AudioManager");
            if (svc == "window") return singleton("android/view/WindowManager");
            return singleton("java/lang/Object");
        }
        {
            string dirTarget;
            if (n == "getCacheDir" || n == "getExternalCacheDir") dirTarget = "/data/cache";
            else if (n == "getFilesDir") dirTarget = "/data/files";
            else if (n == "getExternalFilesDir") dirTarget = "/sdcard/files";
            else if (n == "getObbDir") dirTarget = "/sdcard/obb";
            if (!dirTarget.empty() && sig.ends_with(")Ljava/io/File;")) {
                Addr fobj                        = object("java/io/File");
                instanceFields[{fobj, "__path"}] = makeString(dirTarget);
                return fobj;
            }
        }
        if ((n == "getPath" || n == "getAbsolutePath" || n == "getCanonicalPath")
            && sig == "()Ljava/lang/String;") {
            if (auto fit = instanceFields.find({receiver, "__path"}); fit != instanceFields.end() && fit->second)
                return Addr(fit->second);
            if (receiver == singleton("java/io/File")) return makeString("/data/cache");
        }

        if (owner == "org/fmod/FMOD") {
            if (n == "checkInit" || n == "supportsAAudio" || n == "supportsLowLatency" || n == "lowLatencyFlag")
                return 1;
            if (n == "proAudioFlag" || n == "isBluetoothOn" || n == "init" || n == "close") return 0;
            if (n == "getOutputSampleRate") return 48000;
            if (n == "getOutputBlockSize") return 480;
            if (n == "getDeviceType") return 2;
            if (n == "fileDescriptorFromUri") return Addr(-1);
            if (n == "getAssetManager") return assets;
            if (n == "getDeviceName") return makeString("Default Audio Output");
            if (n == "getDevices") {
                const auto flags = int32_t(argAt0());
                if ((flags & 2) != 0) {
                    Addr    arr   = newPrimArray(1, 4);
                    int32_t devId = 1;
                    std::memcpy(arrays[arr].data(), &devId, sizeof(devId));
                    return arr;
                }
                return newPrimArray(0, 4);
            }
        }
        if (owner == "org/fmod/AudioDevice") {
            if (n == "init" && sig == "(IIII)Z") {
                const auto    args       = argsN(4);
                const int32_t rawCh      = int32_t(args[0]);
                const int32_t channels   = (rawCh >= 1 && rawCh <= 8) ? rawCh : 2;
                const int32_t sampleRate = int32_t(args[1]);
                instanceFields[{receiver, "channels"}] = uint64_t(channels);
                return (audio && audio->openPcmTrack(receiver, channels, sampleRate)) ? 1 : 0;
            }
            if (n == "write" && sig == "([SI)V") {
                const auto args      = argsN(2);
                const Addr arrId     = args[0];
                const auto numShorts = int32_t(args[1]);
                if (audio && numShorts > 0 && arrays.contains(arrId)) {
                    const auto&    raw = arrays.at(arrId);
                    const auto     fit = instanceFields.find({receiver, "channels"});
                    const uint32_t ch  = (fit != instanceFields.end() && fit->second >= 1 && fit->second <= 8)
                                           ? uint32_t(fit->second)
                                           : 2U;
                    const size_t availShorts = std::min<size_t>(size_t(numShorts), raw.size() / sizeof(int16_t));
                    if (availShorts >= ch) {
                        audio->writePcmTrackI16(
                            *this, receiver, reinterpret_cast<const int16_t*>(raw.data()), uint32_t(availShorts / ch)
                        );
                    }
                }
                return 0;
            }
            if (n == "close") {
                if (audio) audio->closePcmTrack(receiver);
                return 0;
            }
        }
        if (owner == "android/media/AudioManager") {
            if (n == "getProperty" && sig == "(Ljava/lang/String;)Ljava/lang/String;") {
                const Addr sref = argAt0();
                const auto key  = strings.contains(sref) ? strings.at(sref) : string{};
                if (key == "android.media.property.OUTPUT_SAMPLE_RATE") return makeString("48000");
                if (key == "android.media.property.OUTPUT_FRAMES_PER_BUFFER") return makeString("480");
                return 0;
            }
            if (n == "getDevices") {
                Addr id = object("[Landroid/media/AudioDeviceInfo;");
                objectArrays[id].clear();
                return id;
            }
            if (n == "getStreamVolume" || n == "getStreamMaxVolume") return 15;
            if (n == "requestAudioFocus" || n == "abandonAudioFocus") return 1;
            return 0;
        }
        if (owner == "android/media/AudioTrack") {
            if (n == "getMinBufferSize") return 480 * 4 * 2;
            if (n == "getNativeOutputSampleRate" || n == "getSampleRate") return 48000;
            if (n == "getChannelCount") return 2;
            if (n == "getState") return 1;
            if (n == "getPlayState") return 3;
            if (n == "getPlaybackHeadPosition") return 0;
            if (n == "write" && sig.starts_with("([SII")) {
                const auto args   = argsN(3);
                const Addr arrId  = args[0];
                const auto offset = int32_t(args[1]);
                const auto count  = int32_t(args[2]);
                if (audio && count > 0 && offset >= 0 && arrays.contains(arrId)) {
                    const auto&    raw        = arrays.at(arrId);
                    const size_t   totalShort = raw.size() / sizeof(int16_t);
                    const auto     fit        = instanceFields.find({receiver, "channels"});
                    const uint32_t ch         = (fit != instanceFields.end() && fit->second >= 1 && fit->second <= 8)
                                                  ? uint32_t(fit->second)
                                                  : 2U;
                    if (size_t(offset) < totalShort) {
                        const size_t avail = std::min<size_t>(size_t(count), totalShort - size_t(offset));
                        if (avail >= ch) {
                            audio->writePcmTrackI16(
                                *this,
                                receiver,
                                reinterpret_cast<const int16_t*>(raw.data()) + offset,
                                uint32_t(avail / ch)
                            );
                        }
                    }
                }
                return count > 0 ? Addr(count) : 0;
            }
            if (n == "stop" || n == "release") {
                if (audio) audio->closePcmTrack(receiver);
                return 0;
            }
            return 0;
        }
        if (controls.active && (receiver == controls.keyObject || receiver == controls.motionObject))
            return inputMethod(receiver, m, va);
        if (owner == "com/facebook/react/bridge/Callback" && slot == 62) {
            reply(receiver, m, va);
            return 0;
        }
        if (owner == "com/xbox/httpclient/HttpClientRequest" && slot == 62) {
            if (n == "setHttpUrl" || n == "setHttpHeader" || n == "setHttpMethodAndBody") return 0;
            if (n == "doRequestAsync" && sig == "(J)V" && httpFailure) {
                auto& x    = state().x;
                x[1]       = receiver;
                x[2]       = argument(va);
                x[3]       = makeString("java.net.UnknownHostException");
                x[4]       = makeString("offline");
                x[5]       = makeString("");
                x[6]       = 1;
                state().pc = httpFailure;
                return env;
            }
        }
        if (owner == "java/util/Arrays" && slot == 115 && n == "copyOfRange" && sig == "([BII)[B") {
            auto   args = arguments(va, 3);
            auto&  src  = arrays.at(args[0]);
            size_t from = uint32_t(args[1]), to = uint32_t(args[2]);
            if (from > src.size() || from > to || to > 16 << 20) throw std::runtime_error("copyOfRange bound");
            auto  id  = object("[B");
            auto& dst = arrays[id];
            dst.resize(to - from);
            std::copy_n(src.begin() + from, std::min(to, src.size()) - from, dst.begin());
            return id;
        }
        if (owner == "android/util/Base64" && n == "decode" && sig == "(Ljava/lang/String;I)[B") {
            auto        args = arguments(va, 2);
            const auto& src  = strings.at(args[0]);
            DWORD       len  = DWORD(src.size());
            auto        id   = object("[B");
            auto&       out  = arrays[id];
            out.resize(len);
            if (uint32_t(args[1])
                || !CryptStringToBinaryA(src.c_str(), len, CRYPT_STRING_BASE64, out.data(), &len, nullptr, nullptr))
                throw std::runtime_error("base64 decode error");
            out.resize(len);
            return id;
        }
        if (owner == "java/security/Signature") {
            auto arg = argument(va);
            if (slot == 115 && n == "getInstance" && strings.at(arg) == "SHA256withRSA") return object(owner);
            if (slot == 62 && n == "initVerify") {
                verifierKeys[receiver] = arg;
                verifiers[receiver].clear();
                return 0;
            }
            if (slot == 62 && n == "update" && sig == "([B)V") {
                auto& data = verifiers.at(receiver);
                auto& add  = arrays.at(arg);
                if (data.size() + add.size() > 64 << 20) throw std::runtime_error("signature buffer limit");
                data.insert(data.end(), add.begin(), add.end());
                return 0;
            }
            if (slot == 38 && n == "verify" && sig == "([B)Z") {
                auto& data  = verifiers.at(receiver);
                bool  valid = verify(keys.at(verifierKeys.at(receiver)), data, arrays.at(arg));
                data.clear();
                verified += valid;
                return valid;
            }
        }
        if (owner == "java/security/KeyFactory") {
            if (slot == 115 && n == "getInstance" && strings.at(argument(va)) == "RSA") return object(owner);
            if (slot == 35 && n == "generatePublic") {
                auto ref  = object("java/security/PublicKey");
                keys[ref] = keys.at(argument(va));
                return ref;
            }
        }
        if (owner == "com/xbox/httpclient/NetworkObserver" && slot == 142 && n == "Initialize") return 0;
        if (slot == 115 && n == "getInstance" && owner.starts_with("com/mojang/minecraftpe/")
            && sig == "()L" + owner + ";")
            return singleton(owner);
        if (slot == 35 && n == "getCacheDir" && owner == "android/content/ContextWrapper")
            return singleton("java/io/File");
        if (slot == 35 && n == "getPath" && receiver == singleton("java/io/File")) return makeString("/data/cache");
        if (slot == 35 && n == "getPackageName" && owner == "android/content/Context")
            return makeString("com.netease.mctest");
        if (owner == "com/mojang/minecraftpe/HardwareInformation") {
            static const std::map<string, string> cpuStrings{
                {"getDeviceModelName", "NetherLink Win64"},
                {"getRawModelName", "NetherLink Win64"},
                {"getCPUType", "arm64-v8a"},
                {"getCPUName", "AArch64"},
                {"getCPUFeatures", "fp asimd"},
                {"getSerialNumber", "unknown"},
                {"getBoard", "netherlink"},
                {"getAndroidVersion", "15"},
                {"getInstallerPackageName", ""}
            };
            if (sig == "()Ljava/lang/String;" && cpuStrings.contains(n)) return makeString(cpuStrings.at(n));
            if (n == "getSecureId") {
                if (deviceId.empty()) deviceId = identifier(false);
                return makeString(deviceId);
            }
            if (n == "getIsRooted") return 0;
            if (n == "getSignaturesHashCode") {
                if (!signer) signer = packageHash(source);
                return *signer;
            }
            if (n == "getCPUBits") return 64;
            if (n == "getNumCores" || n == "getNumClusters" || n == "getPerformanceCoreCount") return 1;
        }
        if (owner == "com/mojang/minecraftpe/BatteryMonitor" && receiver == singleton(owner) && slot == 50
            && sig == "()I") {
            if (n == "getBatteryLevel" || n == "getBatteryScale") return 100;
            if (n == "getBatteryStatus") return 5;
            if (n == "getBatteryTemperature") return 250;
        }
        if (owner == "com/mojang/minecraftpe/ThermalMonitor" && receiver == singleton(owner) && slot == 38
            && n == "getLowPowerModeEnabled" && sig == "()Z")
            return 0;
        if (owner == activityClass && receiver == activity) {
            static const std::map<string, string> paths{
                {"getInternalStoragePath", "/data"},
                {"getFilesStoragePath", "/data/files"},
                {"getFileSharingStoragePath", "/sdcard/files"},
                {"getExternalStoragePath", "/sdcard/files"},
                {"getGalleryPath", "/sdcard/Pictures"},
                {"getDeviceModel", "NetherLink Win64"},
                {"getSysLanguage", "zh_CN"},
                {"getOSName", "android"},
                {"getOSVersion", "15"},
                {"getLegacyDeviceID", ""}
            };
            static const std::map<string, Addr> nums{
                {"getAndroidVersion", 35},
                {"getLogoStep", 3},
                {"getPlatformDpi", 160},
                {"getDensityDpi", 160},
                {"getOrientation", 0}
            };
            static const std::map<string, Addr> memory{
                {"getTotalMemory", 4096},
                {"getFreeMemory", 3072},
                {"getUsedMemory", 1024},
                {"getMemoryLimit", 3840},
                {"getLowMemoryThreshold", 256}
            };
            if (sig == "()Ljava/lang/String;" && paths.contains(n)) return makeString(paths.at(n));
            if (sig == "()I" && (n == "getDisplayWidth" || n == "getScreenWidth"))
                return graphics ? graphics->layout.width : 1280;
            if (sig == "()I" && (n == "getDisplayHeight" || n == "getScreenHeight"))
                return graphics ? graphics->layout.height : 720;
            if (slot == 62 && n == "setTextBoxBackend" && sig == "(Ljava/lang/String;)V") {
                auto value = argument(va);
                editor.set(value ? utf16(strings.at(value)) : std::wstring{});
                textMirror = 0;
                return 0;
            }
            if (slot == 35 && n == "getTextBoxBackend" && sig == "()Ljava/lang/String;") return mirroredText();
            if (slot == 62 && n == "setCaretPosition" && sig == "(I)V") {
                editor.setCaret(int32_t(argument(va)));
                return 0;
            }
            if (slot == 50 && n == "getCaretPosition" && sig == "()I") return editor.caret();
            if (slot == 62 && n == "setTextBoxSelection" && sig == "(II)V") {
                auto args = arguments(va, 2);
                editor.setSelection(int32_t(args[0]), int32_t(args[1]));
                return 0;
            }
            if (slot == 62 && n == "showKeyboard" && sig == "(Ljava/lang/String;IZZZI)V") {
                auto args = arguments(va, 6);
                editor.show(
                    args[0] ? utf16(strings.at(args[0])) : std::wstring{},
                    int32_t(args[1]),
                    uint8_t(args[2]) != 0,
                    uint8_t(args[3]) != 0,
                    uint8_t(args[4]) != 0
                );
                textMirror = 0;
                editing(true);
                return 0;
            }
            if (slot == 62 && n == "hideKeyboard" && sig == "()V") {
                editing(false);
                return 0;
            }
            if (slot == 50 && n == "getKeyFromKeyCode" && sig == "(III)I") {
                auto args = arguments(va, 2);
                return keyCharacter(int(args[0]), unsigned(args[1]));
            }
            // The game owns a private clipboard, not ambient access to Windows clipboard data.
            if (slot == 62 && n == "setClipboard" && sig == "(Ljava/lang/String;)V") {
                auto value = argument(va);
                clipboard  = value ? utf16(strings.at(value)) : std::wstring{};
                return 0;
            }
            if (slot == 62 && n == "copyToClipboard" && sig == "([B)V") {
                auto value = argument(va);
                clipboard.clear();
                if (value) {
                    const auto& bytes = arrays.at(value);
                    if (!bytes.empty()) clipboard = utf16({reinterpret_cast<const char*>(bytes.data()), bytes.size()});
                }
                return 0;
            }
            if (slot == 35 && n == "readFromClipboard" && sig == "()Ljava/lang/String;")
                return makeString(utf8(clipboard));
            // No Android vibrator or media player on the desktop. These are
            // optional notifications, not failures of the input operation.
            if (slot == 62 && n == "vibrate" && sig == "(I)V") return 0;
            if (slot == 62 && n == "startTextToSpeech" && sig == "(Ljava/lang/String;)V") return 0;
            if (slot == 38 && n == "isTextToSpeechInProgress" && sig == "()Z") return 0;
            if (slot == 38 && n == "isSharePlatformInstalled" && sig == "(Ljava/lang/String;)Z") return 0;
            if (slot == 62 && sig == "()V" && (n == "musicPause" || n == "musicResume")) return 0;
            if (slot == 38 && sig == "()Z" && n == "hasHardwareKeyboard") return graphics && graphics->nativeWindow();
            if (slot == 56 && sig == "()F" && n == "getKeyboardHeight") {
                state().v[0] = {};
                return 0;
            }
            if (slot == 62 && sig == "()V" && (n == "lockCursor" || n == "unlockCursor")) {
                if (n == "lockCursor") {
                    setGameplay(true);
                } else if (!graphics || !graphics->nativeWindow() || !graphics->nativeWindow()->isAltTouchMode()) {
                    // 用户已按 Alt 开启触控模式时，点击画面下发 SOURCE_TOUCHSCREEN 会触发引擎回调 unlockCursor()；
                    // 此时必须保持 HUD 游玩态 inGame 不被清为 false，防止触控模式状态丢失
                    setGameplay(false);
                }
                return 0;
            }
            if (sig == "()I" && nums.contains(n)) return nums.at(n);
            if (sig == "()J" && memory.contains(n)) return memory.at(n) << 20;
            if (n == "getTimeFromProcessStart") return (gameTime.read() - start) / 1000000;
            if (n == "getNtesAppInitStartTime") return (start + epoch) / 1000000;
            if (n == "getLegacyExternalStoragePath") return makeString("");
            if (n == "createUUID") return makeString(identifier(true));
            if (n == "getHardwareInfo") return singleton("com/mojang/minecraftpe/HardwareInformation");
            if (n == "getBatteryMonitor") return singleton("com/mojang/minecraftpe/BatteryMonitor");
            if (n == "getThermalMonitor") return singleton("com/mojang/minecraftpe/ThermalMonitor");
            if (n == "copyInnerAssetDir" || n == "copyInnerAssetFile") {
                auto args = arguments(va, 2);
                return storage->install(
                    "assets" + normalize(strings.at(args[0])),
                    normalize(strings.at(args[1])),
                    n == "copyInnerAssetDir"
                );
            }
            if (n == "calculateAvailableDiskFreeSpace" || n == "getUsableSpace")
                return storage->available(normalize(strings.at(argument(va))));
            if (n == "getImageData") {
                auto path = strings.at(argument(va));
                if (storage->find(normalize(path))
                    || (!path.starts_with('/') && source.contains("assets" + normalize(path))))
                    throw std::runtime_error("image decoder needed");
                return 0;
            }
            if (n == "getIPAddresses" || n == "getBroadcastAddresses") {
                auto ref    = object("[Ljava/lang/String;");
                arrays[ref] = {};
                return ref;
            }
            if (slot == 38
                && (n == "isTablet" || n == "isChromebook" || n == "checkKeepStartSize" || n == "hasNotchInScreen"
                    || n == "hasWriteExternalStoragePermission" || n == "hasAudioPermission" || n == "isTTSInstalled"
                    || n == "hasReadMediaImagesPermission" || n == "getIsRunningInBrowserStack" || n == "isTTSEnabled"
                    || n == "supportsTTSLanguage"))
                return 0;
            if (slot == 62
                && (n == "postPyErrorDump" || n == "setCachedDeviceId" || n == "initEnvSDK" || n == "setVolume"
                    || n == "setKeepScreenOnFlag"))
                return 0;
            if (slot == 62 && n == "tick" && sig == "()V") return tick();
            if (slot == 62 && n == "setRuntimeMsg") {
                auto id = argument(va);
                if (id) message(strings.at(id));
                return 0;
            }
            if (slot == 62
                && (n == "stopTextToSpeech" || n == "setTTSLanguage" || n == "updateLocalization" || n == "initCCVoice"
                    || n == "postAsync" || n == "hideLogo" || n == "deviceIdCorrelationStart" || n == "setDumpUserInfo"
                    || n == "launchGameCallback" || n == "releaseMulticast" || n == "checkFullScreen"))
                return 0;
            if (slot == 62 && n == "changeOrientation" && uint32_t(argument(va)) == 2) return 0;
            if (slot == 38 && n == "supportsSizeQuery")
                return storage->available(normalize(strings.at(argument(va)))) != 0;
            if (slot == 35
                && (n == "getAppChannel" || n == "getChannel" || n == "getMachineCode" || n == "getUnisdkVer"
                    || n == "getNetworkISP" || n == "getIMEI" || n == "getFirstDeviceId" || n == "getMacAddress"
                    || n == "getPropStr"))
                return makeString("");
            if (slot == 35 && n == "getRomSize") return makeString(std::to_string(512ull << 20));
            if (slot == 35 && n == "getCpuFreq") return makeString("0");
            if (slot == 35 && n == "getCpuName") return makeString("AArch64");
            if (slot == 35 && n == "getTimeZone") return makeString("UTC");
            if (slot == 38 && (n == "getIsRoot" || n == "isDeviceRooted")) return 0;
            if (slot == 38 && (n == "getIsEmulator" || n == "unisdkInit")) return 1;
            if (slot == 35 && (n == "reviewWords" || n == "reviewNickname"))
                return makeString(R"({"code":100,"message":"offline","regularId":"-1"})");
            if (slot == 62 && n == "extendFunc" && sig == "(Ljava/lang/String;)V")
                return 0;
            if (slot == 35 && n == "extendFunc" && sig == "(Ljava/lang/String;)Ljava/lang/String;")
                return makeString("");
            if (slot == 62 && sig == "()V"
                && (n == "ntLogin" || n == "unisdkLogin" || n == "ntLogout" || n == "ntOpenManager"
                    || n == "unisdkExit"))
                return 0;
            if (slot == 62 && sig == "()V" && (n == "quit" || n == "finish")) {
                // 守护会话模式或加载/重进离线存档期间忽略启动器因外网不可达触发的退出请求
                if (!ignoreActivityQuit_ && gameTime.realtime()) {
                    throw WindowClosed{};
                }
                return 0;
            }
            if (slot == 62 && n == "runNativeCallbackOnUiThread" && sig == "(J)V") {
                if (!current || pendingUi || uiCaller) throw std::runtime_error("nested UI call");
                pendingUi     = argument(va);
                uiCaller      = current;
                thread().wait = Thread::ui;
                return 0;
            }
        }
        if (slot == 35 || slot == 115) {
            const size_t rp = sig.find(')');
            if (rp != string::npos && rp + 1 < sig.size()) {
                if (sig[rp + 1] == '[') {
                    if (rp + 2 < sig.size() && sig[rp + 2] == 'B') return newPrimArray(0, 1);
                    Addr arr = object(sig.substr(rp + 1));
                    objectArrays[arr].clear();
                    return arr;
                }
                if (sig[rp + 1] == 'L') {
                    const size_t semi = sig.find(';', rp + 2);
                    const string retCls = (semi != string::npos) ? sig.substr(rp + 2, semi - (rp + 2)) : "java/lang/Object";
                    if (n == "getParent" && retCls == "java/lang/ThreadGroup") return 0;
                    if (retCls == "java/lang/String") return makeString("");
                    Addr obj = object(retCls);
                    if (retCls.ends_with("Insets")) {
                        instanceFields[{obj, "left"}]   = 0;
                        instanceFields[{obj, "top"}]    = 0;
                        instanceFields[{obj, "right"}]  = 0;
                        instanceFields[{obj, "bottom"}] = 0;
                    }
                    return obj;
                }
            }
            return 0;
        }
        state().v[0] = {};
        return 0;
    }

    void Host::lifecycle(const Symbols& exports, Addr handle) {
        uiEntry = exports.at("Java_com_mojang_minecraftpe_MainActivity_nativeRunNativeCallbackOnUiThread");
        for (string type : {"CocosUIKeyboard", "CocosUIMTextFont", "CocosWebView", "Photo", "CCLive"}) {
            auto fn = "Java_com_mojang_minecraftpe_" + type
                    + (type == "CocosUIMTextFont" ? "_nativeRegisterClass" : "_NativeRegisterClass");
            if (exports.contains(fn)) call(exports.at(fn), {env, clazz("com/mojang/minecraftpe/" + type)});
        }
        resume();
        call(exports.at("Java_com_mojang_minecraftpe_MainActivity_nativeCopyInnerAsset"), {env, activity});
        auto event = [&](const string& name, const string& sig) {
            return natives.at({"com/google/androidgamesdk/GameActivity", name, sig});
        };
        call(event("onStartNative", "(J)V"), {env, activity, handle});
        call(event("onResumeNative", "(J)V"), {env, activity, handle});
        call(event("onSurfaceCreatedNative", "(JLandroid/view/Surface;)V"), {env, activity, handle, window});
        call(
            event("onSurfaceChangedNative", "(JLandroid/view/Surface;III)V"),
            {env, activity, handle, window, 1, Addr(graphics->layout.width), Addr(graphics->layout.height)}
        );
        if (nativeResizeEntry) {
            call(
                nativeResizeEntry,
                {env, activity, Addr(graphics->layout.width), Addr(graphics->layout.height)}
            );
        }
        if (auto redrawIt = natives.find(
                {"com/google/androidgamesdk/GameActivity", "onSurfaceRedrawNeededNative", "(JLandroid/view/Surface;)V"}
            );
            redrawIt != natives.end()) {
            call(redrawIt->second, {env, activity, handle, window});
        }
        call(event("onWindowFocusChangedNative", "(JZ)V"), {env, activity, handle, 1});
    }
} // namespace apk

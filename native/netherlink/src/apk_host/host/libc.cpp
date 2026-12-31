#include "runtime.hpp"
#include <bit>
#include <cmath>
#include <ctime>
#include <cstdio>
#include <cstdlib>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

namespace apk {
    namespace {
        struct Va {
            Addr stack, gp, fp;
            int  grOffset, fpOffset;
        };
        static_assert(sizeof(Va) == 32);
        struct Tm {
            int  sec, min, hour, day, month, year, weekday, yearday, dst, padding;
            Addr offset, zone;
        };
        static_assert(sizeof(Tm) == 56);

        template <class T>
        string printValue(const string& format, T value) {
            char buffer[2048];
            auto length = std::snprintf(buffer, sizeof(buffer), format.c_str(), value);
            if (length < 0 || size_t(length) >= sizeof(buffer))
                throw std::runtime_error("formatted value exceeds limit");
            return string(buffer, length);
        }
        // Decode bionic LP64 arguments; never forward guest pointers or unchecked
        // format strings to the Windows CRT.
        string formatArgs(Host& h, const nldyn::State& s, Addr fmt, Addr list, size_t gp = 3) {
            auto   format = h.text(fmt, 65536);
            auto   va     = list ? h.get<Va>(list) : Va{s.sp, 0, 0, 0, 0};
            size_t fp     = 0;
            auto   next   = [&](bool real = false) {
                if (!list) {
                    if (real && fp < 8) return s.v[fp++][0];
                    if (!real && gp < 8) return s.x[gp++];
                }
                int& off = real ? va.fpOffset : va.grOffset;
                if (off < 0) {
                    auto ptr  = (real ? va.fp : va.gp) + off;
                    off      += real ? 16 : 8;
                    return h.get<Addr>(ptr);
                }
                va.stack += 8;
                return h.get<Addr>(va.stack - 8);
            };
            string result;
            for (size_t i = 0; i < format.size();) {
                if (format[i] != '%') {
                    result += format[i++];
                    continue;
                }
                ++i;
                if (i >= format.size()) {
                    result += '%';
                    break;
                }
                if (format[i] == '%') {
                    result += '%';
                    ++i;
                    continue;
                }
                string spec = "%";
                while (i < format.size() && string_view("-+#0 123456789.").find(format[i]) != string_view::npos) {
                    if (spec.size() > 10) throw std::runtime_error("invalid printf width");
                    spec += format[i++];
                }
                if (i < format.size() && format[i] == '*' && spec.back() == '.') {
                    auto precision = uint32_t(next());
                    if (precision > 999) throw std::runtime_error("printf precision");
                    spec += std::to_string(precision);
                    ++i;
                }
                bool wide = false;
                while (i < format.size() && (format[i] == 'l' || format[i] == 'z' || format[i] == 'h' || format[i] == 'j' || format[i] == 't')) {
                    if (format[i] != 'h') wide = true;
                    ++i;
                }
                if (i >= format.size()) {
                    result += spec;
                    break;
                }
                char kind = format[i++];
                if (kind == 's') {
                    auto p   = next();
                    auto str = p ? h.text(p) : "(null)";
                    if (spec == "%") result += str;
                    else result += printValue(spec + "s", str.c_str());
                } else if (kind == 'p') result += printValue("%#llx", next());
                else if (kind == 'c') result += char(next());
                else if (kind == 'd' || kind == 'i') {
                    auto value  = next();
                    result     += printValue(spec + "lld", wide ? int64_t(value) : int64_t(int32_t(value)));
                } else if (kind == 'u' || kind == 'x' || kind == 'X') {
                    auto value  = next();
                    result     += printValue(spec + "ll" + kind, wide ? value : Addr(uint32_t(value)));
                } else if (string_view("fegEG").find(kind) != string_view::npos)
                    result += printValue(spec + kind, std::bit_cast<double>(next(true)));
                else throw std::runtime_error("unsupported guest printf specifier");
                if (result.size() > 1 << 20) throw std::runtime_error("oversized guest printf result");
            }
            return result;
        }
    } // namespace

    string Host::formatGuestLog(Addr fmt, Addr list, size_t gp) {
        return formatArgs(*this, state(), fmt, list, gp);
    }

    std::vector<Addr> Host::arguments(Addr list, size_t count) {
        auto              va = get<Va>(list);
        std::vector<Addr> out;
        while (count--) {
            if (va.grOffset < 0) {
                out.push_back(get<Addr>(va.gp + va.grOffset));
                va.grOffset += 8;
            } else {
                out.push_back(get<Addr>(va.stack));
                va.stack += 8;
            }
        }
        return out;
    }
    Addr Host::libc(const string& n) {
        auto& x = state().x;
        Addr  a = x[0], b = x[1], c = x[2], d = x[3];
        if (n == "qsort" || n == "qsort_next") {
            auto& task = thread().sort;
            if (n == "qsort") {
                if (b <= 1) return 0;
                if (task || b > 4096 || !c || c > (128ull << 20) / b) throw std::runtime_error("bad qsort");
                task = Sort{a, b, c, d, x[30]};
            } else {
                if (!task) throw std::runtime_error("invalid qsort continuation");
                auto mid = (task->lo + task->hi) / 2;
                if (int32_t(a) < 0) task->hi = mid;
                else task->lo = mid + 1;
            }
            auto& t = *task;
            if (t.lo == t.hi) {
                if (t.lo < t.index) {
                    const size_t span = (t.index - t.lo + 1) * t.size;
                    const Addr   pos  = t.base + t.lo * t.size;
                    uint8_t      stackBuf[4096];
                    if (span <= sizeof(stackBuf)) {
                        read(pos, stackBuf, span);
                        std::rotate(stackBuf, stackBuf + span - t.size, stackBuf + span);
                        write(pos, stackBuf, span);
                    } else {
                        thread_local Bytes scratch;
                        if (scratch.size() < span) scratch.resize(span);
                        read(pos, scratch.data(), span);
                        std::rotate(scratch.begin(), scratch.begin() + ptrdiff_t(span - t.size), scratch.begin() + ptrdiff_t(span));
                        write(pos, scratch.data(), span);
                    }
                }
                if (++t.index == t.count) {
                    x[30] = t.lr;
                    task.reset();
                    return 0;
                }
                t.lo = 0;
                t.hi = t.index;
            }
            x[30]      = trap("qsort_next");
            state().pc = t.fn;
            x[1]       = t.base + (t.lo + t.hi) / 2 * t.size;
            return t.base + t.index * t.size;
        }
        if (n == "puts") {
            emitGuestOut(false, text(a) + "\n");
            return 1;
        }
        if (n == "printf") {
            auto line = formatArgs(*this, state(), a, 0, 1);
            emitGuestOut(false, line);
            return line.size();
        }
        if ((n == "vfprintf" || n == "fprintf")
            && (a == dataSymbols.at("__sF") + 152 || a == dataSymbols.at("__sF") + 304)) {
            auto line = formatArgs(*this, state(), b, n == "vfprintf" ? c : 0, 2);
            emitGuestOut(a == dataSymbols.at("__sF") + 304, line);
            if (line.starts_with("terminating due to uncaught exception"))
                throw std::runtime_error(line.substr(0, 160));
            return line.size();
        }
        if (n == "vsprintf") {
            auto str = formatArgs(*this, state(), b, c);
            if (!sizes.contains(a) || sizes.at(a) <= str.size()) throw std::runtime_error("vsprintf limit");
            write(a, str.c_str(), str.size() + 1);
            return str.size();
        }
        if (n == "snprintf" || n == "vsnprintf" || n == "__vsnprintf_chk" || n == "__vsprintf_chk") {
            Addr limit = b, fmt = c, args = n == "snprintf" ? 0 : d;
            if (n == "__vsnprintf_chk") {
                if (b > d) throw std::runtime_error("vsnprintf bound");
                fmt  = x[4];
                args = x[5];
            }
            if (n == "__vsprintf_chk") {
                limit = c;
                fmt   = d;
                args  = x[4];
            }
            auto out = formatArgs(*this, state(), fmt, args);
            if (limit) {
                size_t length = std::min(out.size(), limit - 1);
                write(a, out.data(), length);
                put<uint8_t>(a + length, 0);
            }
            return out.size();
        }
        // 通用安全 guest sscanf / vsscanf 解析器，支持整数、浮点、字符、字符串与字符扫描集
        if (n == "sscanf" || n == "vsscanf") {
            auto   input    = text(a);
            auto   fmt      = text(b);
            size_t argIndex = 0;
            Va     va       = n == "vsscanf" ? get<Va>(c) : Va{};
            auto   nextPtr  = [&]() -> Addr {
                if (n == "vsscanf") {
                    if (va.grOffset < 0) {
                        Addr ptr     = get<Addr>(va.gp + va.grOffset);
                        va.grOffset += 8;
                        return ptr;
                    }
                    Addr ptr  = get<Addr>(va.stack);
                    va.stack += 8;
                    return ptr;
                }
                size_t idx = argIndex++;
                return idx < 6 ? x[2 + idx] : get<Addr>(state().sp + 8 * (idx - 6));
            };
            auto isSpace = [](char ch) { return ch == ' ' || (ch >= '\t' && ch <= '\r'); };

            size_t ii         = 0;
            size_t fi         = 0;
            int    assigned   = 0;
            bool   anyAttempt = false;
            while (fi < fmt.size()) {
                if (isSpace(fmt[fi])) {
                    while (fi < fmt.size() && isSpace(fmt[fi])) ++fi;
                    while (ii < input.size() && isSpace(input[ii])) ++ii;
                    continue;
                }
                if (fmt[fi] != '%') {
                    if (ii >= input.size() || input[ii] != fmt[fi]) break;
                    ++ii;
                    ++fi;
                    continue;
                }
                ++fi;
                if (fi >= fmt.size()) break;
                if (fmt[fi] == '%') {
                    if (ii >= input.size() || input[ii] != '%') break;
                    ++ii;
                    ++fi;
                    continue;
                }
                bool suppress = false;
                if (fmt[fi] == '*') {
                    suppress = true;
                    ++fi;
                }
                size_t width = 0;
                while (fi < fmt.size() && fmt[fi] >= '0' && fmt[fi] <= '9') {
                    width = width * 10 + size_t(fmt[fi] - '0');
                    ++fi;
                }
                int lenMod = 4;
                if (fi < fmt.size() && fmt[fi] == 'h') {
                    ++fi;
                    if (fi < fmt.size() && fmt[fi] == 'h') {
                        ++fi;
                        lenMod = 1;
                    } else {
                        lenMod = 2;
                    }
                } else if (fi < fmt.size() && (fmt[fi] == 'l' || fmt[fi] == 'z' || fmt[fi] == 'j' || fmt[fi] == 't')) {
                    char m = fmt[fi++];
                    if (m == 'l' && fi < fmt.size() && fmt[fi] == 'l') ++fi;
                    lenMod = 8;
                }
                if (fi >= fmt.size()) break;
                char conv = fmt[fi++];
                if (conv == 'n') {
                    if (!suppress) {
                        uint64_t val = ii;
                        write(nextPtr(), &val, size_t(lenMod));
                    }
                    continue;
                }
                if (conv != 'c' && conv != '[') {
                    while (ii < input.size() && isSpace(input[ii])) ++ii;
                }
                if (ii >= input.size()) {
                    if (!anyAttempt && assigned == 0) return UINT64_MAX;
                    break;
                }
                anyAttempt   = true;
                size_t avail = input.size() - ii;
                size_t take  = width ? std::min(width, avail) : avail;

                if (conv == 'd' || conv == 'i' || conv == 'u' || conv == 'x' || conv == 'X' || conv == 'o') {
                    int      base = (conv == 'x' || conv == 'X') ? 16 : conv == 'o' ? 8 : conv == 'i' ? 0 : 10;
                    string   sub  = input.substr(ii, take);
                    char*    endp = nullptr;
                    uint64_t val  = (conv == 'd' || conv == 'i')
                                      ? uint64_t(std::strtoll(sub.c_str(), &endp, base))
                                      : uint64_t(std::strtoull(sub.c_str(), &endp, base));
                    if (endp == sub.c_str()) break;
                    ii += size_t(endp - sub.c_str());
                    if (!suppress) {
                        write(nextPtr(), &val, size_t(lenMod));
                        ++assigned;
                    }
                } else if (conv == 'f' || conv == 'e' || conv == 'E' || conv == 'g' || conv == 'G') {
                    string sub  = input.substr(ii, take);
                    char*  endp = nullptr;
                    double val  = std::strtod(sub.c_str(), &endp);
                    if (endp == sub.c_str()) break;
                    ii += size_t(endp - sub.c_str());
                    if (!suppress) {
                        Addr dst = nextPtr();
                        if (lenMod == 8) put(dst, val);
                        else put(dst, float(val));
                        ++assigned;
                    }
                } else if (conv == 's') {
                    size_t nch = 0;
                    while (nch < take && !isSpace(input[ii + nch])) ++nch;
                    if (!nch) break;
                    if (!suppress) {
                        Addr dst = nextPtr();
                        write(dst, input.data() + ii, nch);
                        put<uint8_t>(dst + nch, 0);
                        ++assigned;
                    }
                    ii += nch;
                } else if (conv == 'c') {
                    size_t need = width ? width : 1;
                    if (avail < need) break;
                    if (!suppress) {
                        write(nextPtr(), input.data() + ii, need);
                        ++assigned;
                    }
                    ii += need;
                } else if (conv == '[') {
                    bool invert = false;
                    if (fi < fmt.size() && fmt[fi] == '^') {
                        invert = true;
                        ++fi;
                    }
                    string setChars;
                    if (fi < fmt.size() && fmt[fi] == ']') setChars.push_back(fmt[fi++]);
                    while (fi < fmt.size() && fmt[fi] != ']') {
                        if (fi + 2 < fmt.size() && fmt[fi + 1] == '-' && fmt[fi + 2] != ']') {
                            for (unsigned char ch = uint8_t(fmt[fi]); ch <= uint8_t(fmt[fi + 2]); ++ch)
                                setChars.push_back(char(ch));
                            fi += 3;
                        } else {
                            setChars.push_back(fmt[fi++]);
                        }
                    }
                    if (fi < fmt.size() && fmt[fi] == ']') ++fi;
                    size_t nch = 0;
                    while (nch < take) {
                        bool inSet = setChars.find(input[ii + nch]) != string::npos;
                        if (invert ? inSet : !inSet) break;
                        ++nch;
                    }
                    if (!nch) break;
                    if (!suppress) {
                        Addr dst = nextPtr();
                        write(dst, input.data() + ii, nch);
                        put<uint8_t>(dst + nch, 0);
                        ++assigned;
                    }
                    ii += nch;
                } else {
                    throw std::runtime_error("unsupported sscanf: " + fmt.substr(0, 60));
                }
            }
            return Addr(int64_t(assigned));
        }
        if (n == "atoi" || n == "atol" || n == "atoll") return std::strtoll(text(a).c_str(), nullptr, 10);
        if (n == "strtoul" || n == "strtoull" || n == "strtol" || n == "strtoll") {
            if (c == 1 || c > 36) return error(22);
            auto  in = text(a);
            char* tail;
            Addr  result =
                n[4] == 'u' ? std::strtoull(in.c_str(), &tail, int(c)) : std::strtoll(in.c_str(), &tail, int(c));
            if (b) put(b, a + (tail - in.c_str()));
            return result;
        }
        if (n == "strtof" || n == "strtod" || n == "atof") {
            auto   in = text(a);
            char*  tail;
            double value    = std::strtod(in.c_str(), &tail);
            state().v[0][0] = n == "strtof" ? std::bit_cast<uint32_t>(float(value)) : std::bit_cast<Addr>(value);
            if (n != "atof" && b) put(b, a + (tail - in.c_str()));
            return 0;
        }
        // AAPCS64 keeps floating-point arguments in v0/v1 and any output pointer in x0.
        auto math = [&]<class Real>(string_view op) {
            using Bits = std::conditional_t<sizeof(Real) == 4, uint32_t, uint64_t>;
            Real p     = std::bit_cast<Real>(Bits(state().v[0][0]));
            Real q     = std::bit_cast<Real>(Bits(state().v[1][0]));
            Real y;
            if (op == "modf") {
                Real whole;
                y = std::modf(p, &whole);
                put(a, whole);
            } else if (op == "frexp") {
                int exp;
                y = std::frexp(p, &exp);
                put(a, exp);
            } else if (op == "ldexp") y = std::ldexp(p, int32_t(a));
            else if (op == "pow") y = std::pow(p, q);
            else if (op == "fmod") y = std::fmod(p, q);
            else if (op == "hypot") y = std::hypot(p, q);
            else if (op == "atan2") y = std::atan2(p, q);
            else if (op == "atan") y = std::atan(p);
            else if (op == "acos") y = std::acos(p);
            else if (op == "asin") y = std::asin(p);
            else if (op == "tan") y = std::tan(p);
            else if (op == "sin") y = std::sin(p);
            else if (op == "cos") y = std::cos(p);
            else if (op == "log") y = std::log(p);
            else if (op == "log10") y = std::log10(p);
            else if (op == "log2") y = std::log2(p);
            else if (op == "exp") y = std::exp(p);
            else if (op == "exp2") y = std::exp2(p);
            else if (op == "sqrt") y = std::sqrt(p);
            else if (op == "cbrt") y = std::cbrt(p);
            else if (op == "trunc") y = std::trunc(p);
            else if (op == "round") y = std::round(p);
            else if (op == "rint") y = std::rint(p);
            else if (op == "nearbyint") y = std::nearbyint(p);
            else if (op == "sinh") y = std::sinh(p);
            else if (op == "cosh") y = std::cosh(p);
            else if (op == "tanh") y = std::tanh(p);
            else if (op == "asinh") y = std::asinh(p);
            else if (op == "acosh") y = std::acosh(p);
            else if (op == "atanh") y = std::atanh(p);
            else if (op == "expm1") y = std::expm1(p);
            else if (op == "log1p") y = std::log1p(p);
            else if (op == "fabs") y = std::fabs(p);
            else if (op == "fmax") y = std::fmax(p, q);
            else if (op == "fmin") y = std::fmin(p, q);
            else if (op == "fdim") y = std::fdim(p, q);
            else if (op == "scalbn") y = std::scalbn(p, int32_t(a));
            else if (op == "fma") {
                Real r = std::bit_cast<Real>(Bits(state().v[2][0]));
                y      = std::fma(p, q, r);
            } else if (op == "copysign") y = std::copysign(p, q);
            else if (op == "remainder") y = std::remainder(p, q);
            else if (op == "floor") y = std::floor(p);
            else if (op == "ceil") y = std::ceil(p);
            else return false;
            state().v[0][0] = std::bit_cast<Bits>(y);
            return true;
        };
        if (n == "lrintf" || n == "llrintf")
            return Addr(std::llrint(std::bit_cast<float>(uint32_t(state().v[0][0]))));
        if (n == "lrint" || n == "llrint")
            return Addr(std::llrint(std::bit_cast<double>(state().v[0][0])));
        if (n == "lroundf" || n == "llroundf")
            return Addr(std::llround(std::bit_cast<float>(uint32_t(state().v[0][0]))));
        if (n == "lround" || n == "llround")
            return Addr(std::llround(std::bit_cast<double>(state().v[0][0])));
        if (n.ends_with('f') && n != "modf") {
            if (math.operator()<float>(string_view(n).substr(0, n.size() - 1))) return 0;
        } else if (math.operator()<double>(n)) return 0;
        if (n == "wmemcpy" || n == "wmemmove") {
            if (c > 1 << 24) throw std::runtime_error("wide copy limit");
            Bytes bytes(c * 4);
            read(b, bytes.data(), bytes.size());
            write(a, bytes.data(), bytes.size());
            return a;
        }
        if (n == "wcslen") {
            for (Addr i = 0; i < 1 << 18; i++)
                if (!get<uint32_t>(a + i * 4)) return i;
            throw std::runtime_error("wide string limit");
        }
        if (n == "towlower_l") return a >= 65 && a <= 90 ? a + 32 : a;
        if (n == "gethostbyname") return 0;
        if (n == "gai_strerror") return cstring("offline");
        if (n == "strcpy" || n == "__strcpy_chk" || n == "strcat" || n == "__strcat_chk") {
            auto s   = text(b);
            auto pos = n.find("cat") != string::npos ? text(a).size() : 0;
            if (n.starts_with("__") && pos + s.size() >= c) throw std::runtime_error("string bounds");
            write(a + pos, s.c_str(), s.size() + 1);
            return a;
        }
        if (n == "strdup" || n == "strndup") {
            auto s    = text(a, n == "strdup" ? 1 << 20 : b);
            auto dest = allocate(s.size() + 1);
            write(dest, s.c_str(), s.size() + 1);
            return dest;
        }
        if (n == "strnlen") return text(a, b).size();
        if (n == "__strchr_chk") {
            auto s = text(a, c);
            if (s.size() == c) throw std::runtime_error("strchr bound");
            s.push_back(0);
            auto pos = s.find(char(b));
            return pos == string::npos ? 0 : a + pos;
        }
        if (n == "strstr" || n == "strpbrk") {
            auto s = text(a), pattern = text(b);
            auto pos = n == "strstr" ? s.find(pattern) : s.find_first_of(pattern);
            return pos == string::npos ? 0 : a + pos;
        }
        if (n == "strcasecmp" || n == "strncasecmp") {
            auto count = n == "strcasecmp" ? 1 << 20 : c;
            return _stricmp(text(a, count).c_str(), text(b, count).c_str());
        }
        if (n == "wmemchr") {
            if (c > 1 << 24) throw std::runtime_error("wmemchr limit");
            for (Addr i = 0; i < c; i++)
                if (get<uint32_t>(a + 4 * i) == uint32_t(b)) return a + 4 * i;
            return 0;
        }
        if (n == "tolower") return (a >= 'A' && a <= 'Z') ? a + 32 : a;
        if (n == "toupper") return (a >= 'a' && a <= 'z') ? a - 32 : a;
        if (n == "getenv" || n == "putenv" || n == "unsetenv") {
            auto s   = text(a);
            auto eq  = s.find('=');
            auto key = s.substr(0, eq);
            if (n == "getenv") return environment.contains(key) ? environment.at(key) + key.size() + 1 : 0;
            if (key.empty() || (n == "unsetenv" && eq != string::npos)) return error(22);
            if (eq == string::npos) environment.erase(key);
            else environment[key] = a;
            auto list = alloc(8 * (1 + environment.size()));
            put(dataSymbols.at("environ"), list);
            for (auto& [k, v] : environment) {
                put(list, v);
                list += 8;
            }
            return 0;
        }
        if (n == "isatty") {
            error((a < 3 || entropy.contains(a) || streams.contains(a)) ? 25 : 9);
            return 0;
        }
        if (n == "getcwd") {
            if (b == 1 || (a && !b)) return error(b ? 34 : 22, 0);
            if (!a) a = allocate(b ? b : 2);
            write(a, "/", 2);
            return a;
        }
        if (n == "inet_ntop" && (a == 2 || a == 10)) {
            auto addr = get<std::array<uint8_t, 16>>(b);
            char buf[64];
            if (!InetNtopA(a == 2 ? AF_INET : AF_INET6, addr.data(), buf, sizeof buf)) return error(22, 0);
            size_t len = std::strlen(buf) + 1;
            if (d < len) return error(28, 0);
            write(c, buf, len);
            return c;
        }
        if (n == "iswspace_l" || n == "iswspace" || n == "isspace") return a == 32 || (9 <= a && a <= 13);
        if (n == "iswdigit_l" || n == "isdigit") return a >= 48 && a <= 57;
        if (n == "towupper_l") return a >= 97 && a <= 122 ? a - 32 : a;
        if (n == "wctob" || n == "btowc") return a < 128 ? a : UINT64_MAX;
        if (n == "mbsrtowcs") {
            Addr   p     = get<Addr>(b);
            auto   input = text(p);
            size_t i = 0, k = 0;
            while (i < input.size() && (!a || k < c)) {
                auto     ch  = uint8_t(input[i]);
                unsigned len = ch < 128 ? 1 : ch < 224 ? 2 : ch < 240 ? 3 : 4;
                if (len > input.size() - i) return error(84);
                wchar_t units[2];
                int     count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data() + i, len, units, 2);
                if (!count) return error(84);
                uint32_t cp = count == 1 ? units[0] : 0x10000 + ((units[0] - 0xd800) << 10) + (units[1] - 0xdc00);
                if (a) put(a + 4 * k, cp);
                ++k;
                i += len;
            }
            if (a) {
                if (k < c) put<uint32_t>(a + 4 * k, 0);
                put<Addr>(b, k < c ? 0 : p + i);
            }
            return k;
        }
        if (n == "strlcpy") {
            auto str = text(b);
            if (c) {
                auto amount = std::min(c - 1, str.size());
                write(a, str.data(), amount);
                put<uint8_t>(a + amount, 0);
            }
            return str.size();
        }
        if (n == "strerror" || n == "strerror_r") {
            string msg = "errno " + std::to_string(a);
            if (n == "strerror") return cstring(msg);
            if (c <= msg.size()) return 34;
            write(b, msg.c_str(), msg.size() + 1);
            return 0;
        }
        if (n == "localtime_r" || n == "gmtime_r" || n == "localtime" || n == "gmtime") {
            if (!n.ends_with("_r")) {
                if (!thread().tm) thread().tm = alloc(sizeof(Tm));
                b = thread().tm;
            }
            auto    seconds = get<time_t>(a);
            std::tm t{};
            if (gmtime_s(&t, &seconds)) return 0;
            put(b,
                Tm{t.tm_sec,
                   t.tm_min,
                   t.tm_hour,
                   t.tm_mday,
                   t.tm_mon,
                   t.tm_year,
                   t.tm_wday,
                   t.tm_yday,
                   0,
                   0,
                   0,
                   cstring("UTC")});
            return b;
        }
        if (n == "mktime" || n == "timegm") {
            auto    v = get<Tm>(a);
            std::tm tm{v.sec, v.min, v.hour, v.day, v.month, v.year, v.weekday, v.yearday, v.dst};
            auto    epochSeconds = _mkgmtime64(&tm);
            if (epochSeconds != -1)
                put(a,
                    Tm{tm.tm_sec,
                       tm.tm_min,
                       tm.tm_hour,
                       tm.tm_mday,
                       tm.tm_mon,
                       tm.tm_year,
                       tm.tm_wday,
                       tm.tm_yday,
                       0,
                       0,
                       0,
                       cstring("UTC")});
            return epochSeconds;
        }
        if (n == "strftime" || n == "strftime_l") {
            auto    v = get<Tm>(d);
            std::tm tm{
                std::clamp(v.sec, 0, 60),
                std::clamp(v.min, 0, 59),
                std::clamp(v.hour, 0, 23),
                std::clamp(v.day, 1, 31),
                std::clamp(v.month, 0, 11),
                std::clamp(v.year, -1899, 8099),
                std::clamp(v.weekday, 0, 6),
                std::clamp(v.yearday, 0, 365),
                v.dst,
            };
            auto fmt = text(c);
            // Reject unsupported conversions before the MSVC invalid-parameter handler.
            for (size_t i = 0; i < fmt.size(); ++i) {
                if (fmt[i] != '%') continue;
                ++i;
                if (i < fmt.size() && fmt[i] == '#') ++i;
                if (i >= fmt.size() || string_view("%aAbBcCdDeFgGhHIjmMnprRStTuUVwWxXyYZz").find(fmt[i]) == string_view::npos)
                    return 0;
            }
            if (!b || b > 65536) return 0;
            Bytes buf(b);
            auto  len = std::strftime(reinterpret_cast<char*>(buf.data()), b, fmt.c_str(), &tm);
            if (len) write(a, buf.data(), len + 1);
            return len;
        }
        if (n == "gettimeofday") {
            auto stamp = (gameTime.read() + epoch) / 1000;
            if (a) {
                put<Addr>(a, stamp / 1000000);
                put<Addr>(a + 8, stamp % 1000000);
            }
            if (b) put<Addr>(b, 0);
            return 0;
        }
        if (n == "prctl") {
            if (a == 15 && b) { // PR_SET_NAME
                tagGuestThreadName(current, text(b, 64));
            }
            return 0;
        }
        if (n == "usleep" || n == "nanosleep" || n == "clock_nanosleep") {
            Addr delay = 0;
            if (n == "usleep") delay = a * 1000;
            else if (n == "nanosleep") delay = get<Addr>(a) * 1000000000 + get<Addr>(a + 8);
            else {
                const Addr ts = c ? get<Addr>(c) * 1000000000 + get<Addr>(c + 8) : 0;
                if (b & 1) {
                    const Addr base = gameTime.read() + (a ? 0 : epoch);
                    delay           = ts > base ? (ts - base) : 0;
                } else {
                    delay = ts;
                }
            }
            thread().wait     = Thread::sleeping;
            thread().deadline = gameTime.read() + delay;
            return 0;
        }
        if (n == "sched_get_priority_max") return 99;
        if (n == "sched_get_priority_min") return 1;
        if (n == "sched_setscheduler" || n == "sched_getscheduler" || n == "sched_setparam" || n == "sched_getparam"
            || n == "sched_setaffinity" || n == "sched_getaffinity" || n == "setpriority" || n == "getpriority")
            return 0;
        if (n == "signal" || n == "setvbuf") return 0;
        if (n == "sched_yield") {
            yield = true;
            return 0;
        }
        if (n == "sysconf") return (a == 0x27 || a == 0x28) ? page : a == 0x60 || a == 0x61 ? 1 : UINT64_MAX;
        if (n == "socket") return error(100);
        if (n == "accept" || n == "bind" || n == "connect" || n == "listen" || n == "recv" || n == "send"
            || n == "getsockopt" || n == "setsockopt" || n == "shutdown")
            return error(9);
        if (n == "freeaddrinfo") return 0;
        if (n == "__FD_SET_chk") {
            if (b && a < 1024 && c >= (a / 8 + 1)) {
                const Addr byteAddr = b + (a / 64) * 8;
                put<Addr>(byteAddr, get<Addr>(byteAddr) | (1ULL << (a % 64)));
            }
            return 0;
        }
        if (n == "select") {
            const Addr tv = x[4];
            if (tv) {
                const int64_t sec  = get<int64_t>(tv);
                const int64_t usec = get<int64_t>(tv + 8);
                if (sec > 0 || usec > 0) {
                    const uint64_t delayNs =
                        uint64_t(std::max<int64_t>(0, sec)) * 1'000'000'000ULL
                        + uint64_t(std::max<int64_t>(0, usec)) * 1'000ULL;
                    sleepCurrentThread(delayNs);
                }
            }
            return 0;
        }
        if (n == "gethostname") {
            if (b < 10) return error(36);
            write(a, "localhost", 10);
            return 0;
        }
        if (n == "getaddrinfo") {
            put<Addr>(d, 0);
            return 2;
        }
        if (n == "setjmp" || n == "_setjmp") {
            if (jumps.size() >= 256 && jumps.find(a) == jumps.end()) {
                // 优先回收已弹出栈帧的历史 setjmp 记录（ARM64 栈向下增长，saved.sp < curSp 表示该栈帧早已返回）
                const Addr curSp = state().sp;
                for (auto it = jumps.begin(); it != jumps.end();) {
                    if (it->second.sp < curSp) {
                        it = jumps.erase(it);
                    } else {
                        ++it;
                    }
                }
                if (jumps.size() >= 256 && !jumps.empty()) {
                    auto victim = std::min_element(
                        jumps.begin(),
                        jumps.end(),
                        [](const auto& lhs, const auto& rhs) { return lhs.second.sp < rhs.second.sp; }
                    );
                    jumps.erase(victim);
                }
            }
            jumps[a] = state();
            return 0;
        }
        if (n == "longjmp" || n == "_longjmp") {
            state() = jumps.at(a);
            return b ? b : 1;
        }
        if (n == "mmap" || n == "munmap" || n == "mprotect" || n == "madvise") {
            if (!b || b > Mappings::high - Mappings::low) throw std::runtime_error("bad mapping size");
            auto size = (b + page - 1) & ~(page - 1);
            // Some loaded libraries reassert existing RW access on data pages.
            if (n == "mprotect" && c == 3 && a % page == 0 && a < Mappings::low) {
                std::vector<std::array<Addr, 3>> regions(nl_dyn_regions(cpu.get(), nullptr, 0));
                if (!regions.empty()) nl_dyn_regions(cpu.get(), regions.front().data(), regions.size());
                for (auto r : regions)
                    if (r[0] <= a && a + size <= r[1] + 1 && r[2] == c) return 0;
            }
            return mappings.apply(n, a, size, c, d, [&](Addr addr, Addr length, unsigned mode, int op) {
                check(nl_dyn_map(cpu.get(), addr, length, mode, op));
            });
        }
        return ioCall(n);
    }
} // namespace apk

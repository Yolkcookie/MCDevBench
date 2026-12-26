// SPDX-License-Identifier: Apache-2.0
#include "nemc/common/log.hpp"

#include <atomic>
#include <iostream>
#include <mutex>

namespace nemc::log {

namespace {
std::atomic<int> g_level{static_cast<int>(Level::Info)};
std::mutex g_log_mutex;
LogSinkFn g_log_sink;

constexpr const char* LevelName(Level level) noexcept {
    switch (level) {
        case Level::Debug: return "DEBUG";
        case Level::Info:  return "INFO ";
        case Level::Warn:  return "WARN ";
        case Level::Error: return "ERROR";
    }
    return "INFO ";
}
} // namespace

void SetLevel(Level level) noexcept {
    g_level.store(static_cast<int>(level), std::memory_order_relaxed);
}

Level GetLevel() noexcept {
    return static_cast<Level>(g_level.load(std::memory_order_relaxed));
}

void SetLogSink(LogSinkFn sink) {
    std::lock_guard<std::mutex> lock(g_log_mutex);
    g_log_sink = std::move(sink);
}

void Write(Level level, std::string_view tag, std::string_view message) {
    if (static_cast<int>(level) < g_level.load(std::memory_order_relaxed)) {
        return;
    }
    LogSinkFn sink_copy;
    {
        std::lock_guard<std::mutex> lock(g_log_mutex);
        std::ostream& out = (level >= Level::Warn) ? std::cerr : std::cout;
        out << '[' << LevelName(level) << "][" << tag << "] " << message << '\n';
        sink_copy = g_log_sink;
    }
    if (sink_copy) {
        sink_copy(level, tag, message);
    }
}

} // namespace nemc::log

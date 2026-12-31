#pragma once
#include <array>
#include <atomic>
#include <bit>
#include <cstdint>
#include <format>
#include <optional>
#include <stdexcept>
#include <unordered_map>

namespace apk {
    // 512 独立缓存行分槽自旋互斥锁：仅调度器在停机点修改溢出表与 128 位等待者位图，
    // 多路并行期间无争用路径只需锁定对应单个槽位，支持最多 128 条 Guest 线程等待不溢出。
    class GuestMutexes {
        struct Entry {
            uint64_t address{};
            unsigned owner{}, depth{};
            uint64_t waitersLo{}, waitersHi{};
            bool     hasWaiters() const noexcept { return (waitersLo | waitersHi) != 0; }
            bool     idle() const noexcept { return !depth && !hasWaiters(); }
            void     addWaiter(unsigned thread) noexcept {
                if (thread < 64u) waitersLo |= (uint64_t{1} << thread);
                else if (thread < 128u) waitersHi |= (uint64_t{1} << (thread - 64u));
            }
            std::optional<unsigned> popFirstWaiter() noexcept {
                if (waitersLo) {
                    const unsigned idx = static_cast<unsigned>(std::countr_zero(waitersLo));
                    waitersLo &= waitersLo - 1;
                    return idx;
                }
                if (waitersHi) {
                    const unsigned idx = static_cast<unsigned>(std::countr_zero(waitersHi));
                    waitersHi &= waitersHi - 1;
                    return idx + 64u;
                }
                return std::nullopt;
            }
        };
        struct alignas(64) Slot {
            std::atomic_flag guard{};
            Entry            entry{};
        };
        std::array<Slot, 512>               slots{};
        std::unordered_map<uint64_t, Entry> overflow;
        Slot& bucket(uint64_t addr) noexcept { return slots[((addr >> 3) ^ (addr >> 12)) % slots.size()]; }

        Entry& lookup(uint64_t addr) {
            auto& slot = bucket(addr).entry;
            if (slot.address == addr) return slot;
            if (!overflow.empty()) {
                auto it = overflow.find(addr);
                if (it != overflow.end()) return it->second;
            }
            if (slot.idle()) {
                slot.address = addr;
                return slot;
            }
            return overflow.try_emplace(addr, Entry{addr}).first->second;
        }

    public:
        enum class Result { success, busy, defer };

    private:
        // 槽位自旋锁仅保护元数据，绝不在 Guest 临界区持续持有；试探冲突交回调度汇合点重放
        template <class Action>
        Result probe(uint64_t addr, bool parallel, Action action) noexcept {
            auto& slot = bucket(addr);
            if (parallel && slot.guard.test_and_set(std::memory_order_acquire)) return Result::defer;
            auto result = action(slot.entry);
            if (parallel) slot.guard.clear(std::memory_order_release);
            return result;
        }
        bool canReuse(const Entry& e, uint64_t addr) const noexcept {
            return e.idle() && (overflow.empty() || !overflow.contains(addr));
        }

    public:
        template <class Action>
        bool whileIdle(uint64_t addr, bool parallel, Action action) noexcept {
            static_assert(noexcept(action()));
            const auto result = probe(addr, parallel, [&](Entry& e) noexcept {
                if (!e.idle() || (e.address != addr && !canReuse(e, addr))) return Result::defer;
                return action() ? Result::success : Result::defer;
            });
            return result == Result::success;
        }

        Result fast(uint64_t addr, unsigned thread, bool unlock, bool parallel) noexcept {
            return probe(addr, parallel, [&](Entry& e) noexcept {
                if (unlock) {
                    if (e.address != addr || !e.depth || e.owner != thread || (e.depth == 1 && e.hasWaiters()))
                        return Result::defer;
                    --e.depth;
                    return Result::success;
                }
                if (e.address != addr) {
                    if (!canReuse(e, addr)) return Result::defer;
                    e.address = addr;
                }
                if (e.depth && e.owner != thread) return Result::busy;
                e.owner = thread;
                ++e.depth;
                return Result::success;
            });
        }

        bool acquire(uint64_t addr, unsigned thread, bool queue = false) {
            auto& e = lookup(addr);
            if (e.depth && e.owner != thread) {
                if (queue) e.addWaiter(thread);
                return false;
            }
            e.owner = thread;
            ++e.depth;
            return true;
        }

        // 条件变量唤醒后仅使线程就绪，试探性配对失败时不得入队等待位图
        bool reacquire(uint64_t& pending, unsigned thread, bool queue) {
            if (!pending) return true;
            if (!acquire(pending, thread, queue)) return false;
            pending = 0;
            return true;
        }

        std::optional<unsigned> release(uint64_t addr, unsigned thread) {
            auto& e = lookup(addr);
            if (!e.depth || e.owner != thread)
                throw std::runtime_error(
                    std::format("guest mutex {:#x}: release by {}, owner {} depth {}", addr, thread, e.owner, e.depth)
                );
            if (--e.depth) return {};
            auto wake = e.popFirstWaiter();
            if (!overflow.empty() && e.idle()) overflow.erase(addr);
            return wake;
        }
    };
} // namespace apk

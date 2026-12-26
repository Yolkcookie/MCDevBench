// 使用工作区内置 zlib-1.3.1 在受界内存缓冲区内执行原始 deflate 解压与 CRC32 校验
#include <stdlib.h>
#include "zlib.h"

static voidpf allocate_mem(voidpf user, uInt count, uInt size) {
    (void)user;
    return calloc(count, size);
}

static void release_mem(voidpf user, voidpf p) {
    (void)user;
    free(p);
}

int nl_inflate(unsigned char* input, unsigned length, unsigned char* output, unsigned size) {
    z_stream      s = {0};
    unsigned char empty = 0;
    s.zalloc    = allocate_mem;
    s.zfree     = release_mem;
    s.next_in   = input;
    s.avail_in  = length;
    s.next_out  = size ? output : &empty;
    s.avail_out = size ? size : 1;
    if (inflateInit2(&s, -MAX_WBITS) != Z_OK) {
        return 0;
    }
    const int ok = inflate(&s, Z_FINISH) == Z_STREAM_END && s.total_in == length && s.total_out == size;
    inflateEnd(&s);
    return ok;
}

unsigned nl_crc(const unsigned char* p, unsigned size) {
    return (unsigned)crc32(0L, p, size);
}

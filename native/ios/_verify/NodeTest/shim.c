#include <stdint.h>
#include <stdatomic.h>
#include <unistd.h>

static atomic_int refreshHeld;
static atomic_int refreshCount;

void FaroTestHoldRefresh(int32_t held) { atomic_store(&refreshHeld, held); }
int32_t FaroTestRefreshCount(void) { return atomic_load(&refreshCount); }
int32_t FaroTsnetRefreshControl(int32_t handle) {
    atomic_fetch_add(&refreshCount, 1);
    while (atomic_load(&refreshHeld)) usleep(1000);
    return 0;
}

void FaroTsnetPrepareForClose(int32_t handle) { }
int32_t FaroTsnetWoke(int32_t handle, int32_t slept) { return 0; }
int32_t FaroTsnetPoll(int32_t handle) { return 0; }
int32_t FaroTsnetDialTimeout(int32_t handle, const char *network, const char *address,
                             int32_t timeout, int32_t *connection) { return -1; }

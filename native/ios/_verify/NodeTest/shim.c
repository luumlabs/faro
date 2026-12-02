#include <stdint.h>

int32_t FaroTsnetWoke(int32_t handle, int32_t slept) { return 0; }
int32_t FaroTsnetPoll(int32_t handle) { return 0; }
int32_t FaroTsnetDialTimeout(int32_t handle, const char *network, const char *address,
                             int32_t timeout, int32_t *connection) { return -1; }

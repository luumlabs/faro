#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include "_cgo_export.h"

JNIEXPORT jbyteArray JNICALL Java_com_faro_mobile_FaroTailscalePlugin_nativeRequest(
    JNIEnv *env, jclass type, jbyteArray input) {
    (void)type;
    if (!input) return NULL;
    jsize size = (*env)->GetArrayLength(env, input);
    if (size <= 0 || size > 8192) return NULL;
    char *data = malloc((size_t)size);
    if (!data) return NULL;
    (*env)->GetByteArrayRegion(env, input, 0, size, (jbyte *)data);
    if ((*env)->ExceptionCheck(env)) { free(data); return NULL; }
    char *reply = faroNodeRequest(data, size);
    free(data);
    if (!reply) return NULL;
    jsize length = (jsize)strlen(reply);
    jbyteArray bytes = (*env)->NewByteArray(env, length);
    if (bytes) (*env)->SetByteArrayRegion(env, bytes, 0, length, (jbyte *)reply);
    free(reply);
    return bytes;
}

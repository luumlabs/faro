// Read-only kernel peer verification for Faro's protected native channel.
// No permissions, credentials, system settings or GUI operations are changed.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <bsm/libbsm.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <node_api.h>

static NSDictionary *information(SecCodeRef code) {
    CFDictionaryRef raw = NULL;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &raw) != errSecSuccess) return nil;
    return CFBridgingRelease(raw);
}

static bool hardened(NSDictionary *info) {
    NSNumber *flags = info[(__bridge NSString *)kSecCodeInfoFlags];
    if ((flags.unsignedIntValue & 0x10000) == 0) return false;
    NSDictionary *entitlements = info[(__bridge NSString *)kSecCodeInfoEntitlementsDict];
    for (NSString *key in @[@"com.apple.security.get-task-allow", @"get-task-allow", @"com.apple.security.cs.disable-library-validation", @"com.apple.security.cs.allow-dyld-environment-variables", @"com.apple.security.cs.allow-unsigned-executable-memory"]) {
        if ([entitlements[key] boolValue]) return false;
    }
    return true;
}

static NSString *ownTeam(void) {
    SecCodeRef own = NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &own) != errSecSuccess) return nil;
    SecRequirementRef requirement = NULL;
    bool valid = SecRequirementCreateWithString(CFSTR("anchor apple generic and identifier \"com.faro.desktop\""), kSecCSDefaultFlags, &requirement) == errSecSuccess
        && SecCodeCheckValidity(own, kSecCSDefaultFlags, requirement) == errSecSuccess;
    if (requirement) CFRelease(requirement);
    NSDictionary *local = information(own); CFRelease(own);
    NSString *team = local[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
    if (!valid || !hardened(local) || ![local[(__bridge NSString *)kSecCodeInfoIdentifier] isEqual:@"com.faro.desktop"]
        || ![team isKindOfClass:NSString.class] || team.length != 10
        || [team rangeOfCharacterFromSet:[[NSCharacterSet characterSetWithCharactersInString:@"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"] invertedSet]].location != NSNotFound) return nil;
    return team;
}

static bool verified(int descriptor, pid_t expectedPID) {
    audit_token_t token = {};
    socklen_t length = sizeof(token);
    if (getsockopt(descriptor, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) != 0 || length != sizeof(token)
        || audit_token_to_pid(token) != expectedPID || audit_token_to_euid(token) != geteuid()) return false;
    NSString *team = ownTeam();
    if (!team) return false;
    SecCodeRef peer = NULL;
    NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributeAudit: [NSData dataWithBytes:&token length:sizeof(token)]};
    if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, kSecCSDefaultFlags, &peer) != errSecSuccess) return false;
    NSString *text = [NSString stringWithFormat:@"identifier \"com.faro.macctl\" and anchor apple generic and certificate leaf[subject.OU] = \"%@\"", team];
    SecRequirementRef requirement = NULL;
    bool valid = SecRequirementCreateWithString((__bridge CFStringRef)text, kSecCSDefaultFlags, &requirement) == errSecSuccess
        && SecCodeCheckValidity(peer, kSecCSDefaultFlags, requirement) == errSecSuccess && hardened(information(peer));
    if (requirement) CFRelease(requirement);
    CFRelease(peer);
    return valid;
}

static napi_value signingTeam(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        (void)info;
        NSString *team = ownTeam(); napi_value result;
        if (team) napi_create_string_utf8(env, team.UTF8String, NAPI_AUTO_LENGTH, &result);
        else napi_get_null(env, &result);
        return result;
    }
}

static napi_value verifyPeer(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 2; napi_value args[2]; int32_t descriptor = -1, pid = -1;
        bool valid = napi_get_cb_info(env, info, &count, args, NULL, NULL) == napi_ok && count == 2
            && napi_get_value_int32(env, args[0], &descriptor) == napi_ok && descriptor >= 0
            && napi_get_value_int32(env, args[1], &pid) == napi_ok && pid > 1 && verified(descriptor, pid);
        napi_value result; napi_get_boolean(env, valid, &result); return result;
    }
}

NAPI_MODULE_INIT() {
    napi_value function;
    napi_create_function(env, "verifyPeer", NAPI_AUTO_LENGTH, verifyPeer, NULL, &function);
    napi_set_named_property(env, exports, "verifyPeer", function);
    napi_create_function(env, "signingTeam", NAPI_AUTO_LENGTH, signingTeam, NULL, &function);
    napi_set_named_property(env, exports, "signingTeam", function);
    return exports;
}

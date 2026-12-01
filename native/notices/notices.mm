// faro_notices.node — whether macOS lets Faro notify, asked from inside Faro's own process.
//
// macOS keeps notification permission per app bundle (usernoted), and the only way to read it is
// UNUserNotificationCenter's getNotificationSettings, called by that app. Electron does not expose it, and a helper
// executable would be asked about itself (its own bundle id), not about Faro. So this is a tiny Node-API add-on that
// Faro's main process loads: the question is asked as com.faro.desktop.
//
//   require('faro_notices.node').settings() → Promise<{ status, alert, sound, badge, style, lockScreen, center,
//                                                       timeSensitive, bundleId }>
//   status: 'notDetermined' | 'denied' | 'authorized' | 'provisional' | 'ephemeral' | 'unknown' (+ reason)
//
// It never asks for permission (no requestAuthorization: no prompt, ever) and never posts anything. Outside an app
// bundle (plain `node`, the tests) UNUserNotificationCenter would throw: it answers { status: 'unknown',
// reason: 'no-bundle' } without touching it.
//
// Node-API only (ABI-stable): the same binary loads in Electron's main process and in Node.
// Built by build.sh; desktop/scripts/assemble-mac.sh copies it into the app and signs it with Faro's certificate.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#define NAPI_VERSION 8
#include <node_api.h>

namespace {

struct Answer {
  // -1: unknown (see reason)
  long status = -1;
  long alert = 0, sound = 0, badge = 0, style = 0, lockScreen = 0, center = 0, timeSensitive = 0;
  const char *reason = nullptr;
};

struct Pending {
  napi_deferred deferred = nullptr;
  napi_threadsafe_function tsfn = nullptr;
  bool done = false;
};

const char *statusName(long s) {
  switch (s) {
    case 0: return "notDetermined";
    case 1: return "denied";
    case 2: return "authorized";
    case 3: return "provisional";
    case 4: return "ephemeral";
    default: return "unknown";
  }
}

const char *settingName(long s) {
  switch (s) {
    case 1: return "disabled";
    case 2: return "enabled";
    default: return "notSupported";
  }
}

const char *styleName(long s) {
  switch (s) {
    case 1: return "banner";
    case 2: return "alert";
    default: return "none";
  }
}

void setString(napi_env env, napi_value obj, const char *key, const char *value) {
  napi_value v;
  if (napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &v) == napi_ok) napi_set_named_property(env, obj, key, v);
}

napi_value toObject(napi_env env, const Answer &a) {
  napi_value obj;
  napi_create_object(env, &obj);
  setString(env, obj, "status", statusName(a.status));
  if (a.status < 0) {
    setString(env, obj, "reason", a.reason ? a.reason : "unknown");
    return obj;
  }
  setString(env, obj, "alert", settingName(a.alert));
  setString(env, obj, "sound", settingName(a.sound));
  setString(env, obj, "badge", settingName(a.badge));
  setString(env, obj, "style", styleName(a.style));
  setString(env, obj, "lockScreen", settingName(a.lockScreen));
  setString(env, obj, "center", settingName(a.center));
  setString(env, obj, "timeSensitive", settingName(a.timeSensitive));
  NSString *bid = [[NSBundle mainBundle] bundleIdentifier];
  if (bid) setString(env, obj, "bundleId", bid.UTF8String);
  return obj;
}

// On the JS thread: resolve the promise with the answer, once.
void deliver(napi_env env, napi_value, void *context, void *data) {
  Pending *p = static_cast<Pending *>(context);
  Answer *a = static_cast<Answer *>(data);
  if (env && !p->done) {
    p->done = true;
    napi_resolve_deferred(env, p->deferred, toObject(env, *a));
    napi_release_threadsafe_function(p->tsfn, napi_tsfn_release);
  }
  delete a;
}

void finalizePending(napi_env, void *data, void *) {
  delete static_cast<Pending *>(data);
}

napi_value Settings(napi_env env, napi_callback_info) {
  napi_value promise;
  Pending *p = new Pending();
  napi_create_promise(env, &p->deferred, &promise);

  NSBundle *bundle = [NSBundle mainBundle];
  if (!bundle.bundleIdentifier || ![bundle.bundlePath hasSuffix:@".app"]) {
    Answer a;
    a.reason = "no-bundle";
    napi_resolve_deferred(env, p->deferred, toObject(env, a));
    delete p;
    return promise;
  }

  napi_value name;
  napi_create_string_utf8(env, "faro_notices", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, nullptr, nullptr, name, 0, 1, p, finalizePending, p, deliver, &p->tsfn) != napi_ok) {
    Answer a;
    a.reason = "tsfn";
    napi_resolve_deferred(env, p->deferred, toObject(env, a));
    delete p;
    return promise;
  }
  napi_threadsafe_function tsfn = p->tsfn;
  // A question usernoted never answers must not keep Faro's main process from quitting.
  napi_unref_threadsafe_function(env, tsfn);

  @try {
    [[UNUserNotificationCenter currentNotificationCenter] getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *s) {
      Answer *a = new Answer();
      a->status = (long)s.authorizationStatus;
      a->alert = (long)s.alertSetting;
      a->sound = (long)s.soundSetting;
      a->badge = (long)s.badgeSetting;
      a->style = (long)s.alertStyle;
      a->lockScreen = (long)s.lockScreenSetting;
      a->center = (long)s.notificationCenterSetting;
      if (@available(macOS 12.0, *)) a->timeSensitive = (long)s.timeSensitiveSetting;
      if (napi_call_threadsafe_function(tsfn, a, napi_tsfn_nonblocking) != napi_ok) delete a;
    }];
  } @catch (NSException *e) {
    Answer *a = new Answer();
    a->reason = "exception";
    if (napi_call_threadsafe_function(tsfn, a, napi_tsfn_nonblocking) != napi_ok) delete a;
  }
  return promise;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "settings", NAPI_AUTO_LENGTH, Settings, nullptr, &fn);
  napi_set_named_property(env, exports, "settings", fn);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)

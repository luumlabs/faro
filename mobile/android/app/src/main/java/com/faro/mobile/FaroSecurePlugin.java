package com.faro.mobile;

import android.os.Build;
import android.util.Base64;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.nio.charset.StandardCharsets;
import java.security.Signature;
import java.util.Locale;
import org.json.JSONObject;

@CapacitorPlugin(name = "FaroSecure")
public final class FaroSecurePlugin extends Plugin {
    private SecureItems items;
    private ApprovalKeys keys;
    private BiometricPrompt prompt;

    @Override public void load() {
        items = new SecureItems(getContext());
        keys = new ApprovalKeys(getContext());
    }

    private static JSObject response(String key, Object value) {
        JSObject obj = new JSObject();
        obj.put(key, value == null ? JSONObject.NULL : value);
        return obj;
    }

    private static JSObject publicResult(ApprovalKeys.Public key) {
        JSObject result = response("publicKey", key.value());
        result.put("secureEnclave", key.hardware());
        return result;
    }

    @PluginMethod public void createKey(PluginCall call) {
        try { call.resolve(publicResult(keys.create(call.getBoolean("pending", false)))); }
        catch (Exception e) { call.reject("A device lock or enrolled biometric is required.", "BIOMETRY_UNAVAILABLE"); }
    }

    @PluginMethod public void publicKey(PluginCall call) {
        try { call.resolve(publicResult(keys.current())); }
        catch (Exception e) { call.reject("Cannot read the approval key.", "KEYCHAIN_ERROR"); }
    }

    @PluginMethod public void commitKey(PluginCall call) {
        String value = call.getString("publicKey");
        if (value == null || value.isEmpty()) { call.reject("Missing public key.", "INVALID_ARGUMENT"); return; }
        try { call.resolve(response("committed", keys.promote(value))); }
        catch (Exception e) { call.reject("Could not commit the approval key.", "KEYCHAIN_ERROR"); }
    }

    @PluginMethod public void discardKey(PluginCall call) {
        try { keys.discard(); call.resolve(); }
        catch (Exception e) { call.reject("Could not discard the pending key.", "KEYCHAIN_ERROR"); }
    }

    @PluginMethod public void deviceName(PluginCall call) {
        boolean emulator = Build.FINGERPRINT.startsWith("generic") || Build.HARDWARE.equals("goldfish") || Build.HARDWARE.equals("ranchu");
        JSObject device = response("name", Build.MODEL);
        device.put("simulator", emulator);
        call.resolve(device);
    }

    private static String item(PluginCall call) {
        String name = call.getString("key");
        if (name == null || !name.matches("[a-zA-Z0-9._-]{1,128}")) { call.reject("Invalid item name.", "INVALID_ARGUMENT"); return null; }
        return name;
    }

    @PluginMethod public void getItem(PluginCall call) {
        String name = item(call);
        if (name == null) return;
        try { call.resolve(response("value", items.read(name))); }
        catch (Exception e) { call.reject("Could not read device storage.", "KEYCHAIN_ERROR"); }
    }

    @PluginMethod public void setItem(PluginCall call) {
        String name = item(call);
        if (name == null) return;
        String value = call.getString("value");
        if (value == null || value.length() > 65536) { call.reject("Invalid item value.", "INVALID_ARGUMENT"); return; }
        try { items.write(name, value); call.resolve(); }
        catch (Exception e) { call.reject("Could not write device storage.", "KEYCHAIN_ERROR"); }
    }

    @PluginMethod public void removeItem(PluginCall call) {
        String name = item(call);
        if (name == null) return;
        try { items.remove(name); call.resolve(); }
        catch (Exception e) { call.reject("Could not remove the device item.", "KEYCHAIN_ERROR"); }
    }

    @PluginMethod public void sign(PluginCall call) {
        String message = call.getString("message");
        boolean es = "es".equals(call.getString("lang", Locale.getDefault().getLanguage()));
        String title = message == null || message.length() > 16384 ? null : SigningReason.sentence(message, call.getString("reason"), es);
        if (title == null) { call.reject("Unrecognized signing request.", "INVALID_ARGUMENT"); return; }
        try {
            Signature signer = keys.signer();
            if (signer == null) { call.reject("No approval key.", "NO_KEY"); return; }
            confirm(call, title, signer, message);
        } catch (Exception e) { call.reject("The approval key is unavailable.", "SIGN_FAILED"); }
    }

    @PluginMethod public void authenticate(PluginCall call) {
        confirm(call, getContext().getString(R.string.faro_authenticate), null, null);
    }

    private void confirm(PluginCall call, String title, Signature signing, String message) {
        getActivity().runOnUiThread(() -> {
            if (prompt != null) { call.reject("Another confirmation is open.", "AUTH_FAILED"); return; }
            int authenticators = BiometricManager.Authenticators.BIOMETRIC_STRONG;
            if (Build.VERSION.SDK_INT >= 30) authenticators |= BiometricManager.Authenticators.DEVICE_CREDENTIAL;
            if (BiometricManager.from(getContext()).canAuthenticate(authenticators) != BiometricManager.BIOMETRIC_SUCCESS) {
                call.reject("Set up device authentication to continue.", "BIOMETRY_UNAVAILABLE"); return;
            }
            BiometricPrompt.PromptInfo.Builder builder = new BiometricPrompt.PromptInfo.Builder()
                .setTitle(getContext().getString(R.string.app_name)).setSubtitle(title).setAllowedAuthenticators(authenticators);
            if (Build.VERSION.SDK_INT < 30) builder.setNegativeButtonText(getContext().getString(android.R.string.cancel));
            try {
                prompt = new BiometricPrompt(getActivity(), ContextCompat.getMainExecutor(getContext()), new BiometricPrompt.AuthenticationCallback() {
                    @Override public void onAuthenticationError(int code, CharSequence detail) {
                        prompt = null;
                        if (signing == null) { call.resolve(response("ok", false)); return; }
                        boolean cancelled = code == BiometricPrompt.ERROR_USER_CANCELED || code == BiometricPrompt.ERROR_NEGATIVE_BUTTON || code == BiometricPrompt.ERROR_CANCELED;
                        call.reject("Confirmation did not finish.", cancelled ? "USER_CANCEL" : "AUTH_FAILED");
                    }
                    @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult auth) {
                        prompt = null;
                        if (signing == null) { call.resolve(response("ok", true)); return; }
                        try {
                            Signature confirmed = auth.getCryptoObject() == null ? null : auth.getCryptoObject().getSignature();
                            if (confirmed == null || confirmed != signing) throw new IllegalStateException();
                            confirmed.update(message.getBytes(StandardCharsets.UTF_8));
                            call.resolve(response("signature", Base64.encodeToString(confirmed.sign(), Base64.NO_WRAP)));
                        } catch (Exception e) { call.reject("Signature could not be completed.", "SIGN_FAILED"); }
                    }
                });
                if (signing == null) prompt.authenticate(builder.build());
                else prompt.authenticate(builder.build(), new BiometricPrompt.CryptoObject(signing));
            } catch (RuntimeException e) { prompt = null; call.reject("Device authentication unavailable.", "BIOMETRY_UNAVAILABLE"); }
        });
    }

    @Override protected void handleOnDestroy() {
        if (prompt != null) prompt.cancelAuthentication();
    }
}

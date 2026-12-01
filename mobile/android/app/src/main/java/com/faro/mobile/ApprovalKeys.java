package com.faro.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.UUID;

/** Promote a pending key by changing the durable alias only after the base accepts its public key. */
final class ApprovalKeys {
    private static final String PREFIX = "faro.mobile.approval.";
    private final SharedPreferences slots;

    ApprovalKeys(Context context) {
        slots = context.getSharedPreferences("faro.approval.slots", Context.MODE_PRIVATE);
    }

    record Public(String value, boolean hardware) {}

    private static Public inspect(KeyStore ks, String alias) throws Exception {
        if (alias == null) return new Public(null, false);
        Certificate certificate = ks.getCertificate(alias);
        if (certificate == null) return new Public(null, false);
        PrivateKey key = (PrivateKey) ks.getKey(alias, null);
        KeyInfo info = KeyFactory.getInstance("EC", "AndroidKeyStore").getKeySpec(key, KeyInfo.class);
        return new Public(Base64.encodeToString(certificate.getPublicKey().getEncoded(), Base64.NO_WRAP), info.isInsideSecureHardware());
    }

    synchronized Public current() throws Exception {
        return inspect(SecureItems.keyStore(), slots.getString("active", null));
    }

    synchronized Public create(boolean pending) throws Exception {
        KeyStore ks = SecureItems.keyStore();
        String slot = pending ? "pending" : "active";
        String previous = slots.getString(slot, null);
        String alias = PREFIX + UUID.randomUUID();
        KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true);
        if (Build.VERSION.SDK_INT >= 30) {
            spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG | KeyProperties.AUTH_DEVICE_CREDENTIAL);
        } else {
            spec.setUserAuthenticationValidityDurationSeconds(-1);
            spec.setInvalidatedByBiometricEnrollment(true);
        }
        KeyPairGenerator generate = KeyPairGenerator.getInstance("EC", "AndroidKeyStore");
        generate.initialize(spec.build());
        generate.generateKeyPair();
        Public key;
        try {
            key = inspect(ks, alias);
            SecureItems.commit(slots.edit().putString(slot, alias));
        } catch (Exception e) {
            ks.deleteEntry(alias);
            throw e;
        }
        if (previous != null) ks.deleteEntry(previous);
        return key;
    }

    synchronized boolean promote(String publicKey) throws Exception {
        KeyStore ks = SecureItems.keyStore();
        String current = slots.getString("active", null);
        if (publicKey.equals(inspect(ks, current).value())) return true;
        String pending = slots.getString("pending", null);
        if (!publicKey.equals(inspect(ks, pending).value())) return false;
        SecureItems.commit(slots.edit().putString("active", pending).remove("pending"));
        if (current != null) ks.deleteEntry(current);
        return true;
    }

    synchronized void discard() throws Exception {
        String pending = slots.getString("pending", null);
        if (pending == null) return;
        SecureItems.commit(slots.edit().remove("pending"));
        SecureItems.keyStore().deleteEntry(pending);
    }

    synchronized Signature signer() throws Exception {
        String alias = slots.getString("active", null);
        if (alias == null) return null;
        PrivateKey key = (PrivateKey) SecureItems.keyStore().getKey(alias, null);
        if (key == null) return null;
        Signature sig = Signature.getInstance("SHA256withECDSA");
        sig.initSign(key);
        return sig;
    }
}

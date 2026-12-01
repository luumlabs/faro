package com.faro.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Device-only encrypted pairing storage. A failed read must not erase an installation's session. */
final class SecureItems {
    private static final String ALIAS = "faro.mobile.items.v1";
    private static final String TRANSFORM = "AES/GCM/NoPadding";
    private final SharedPreferences store;

    SecureItems(Context context) {
        store = context.getSharedPreferences("faro.encrypted.items", Context.MODE_PRIVATE);
    }

    static KeyStore keyStore() throws Exception {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        return keys;
    }

    private SecretKey key(boolean create) throws Exception {
        SecretKey existing = (SecretKey) keyStore().getKey(ALIAS, null);
        if (existing != null) return existing;
        if (!create || !store.getAll().isEmpty()) throw new GeneralSecurityException("Pairing key unavailable");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    static void commit(SharedPreferences.Editor edit) throws GeneralSecurityException {
        if (!edit.commit()) throw new GeneralSecurityException("Could not commit device storage");
    }

    synchronized void write(String name, String value) throws Exception {
        Cipher cipher = Cipher.getInstance(TRANSFORM);
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
        String record = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "." +
            Base64.encodeToString(cipher.doFinal(value.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        commit(store.edit().putString(name, record));
    }

    synchronized String read(String name) throws Exception {
        String record = store.getString(name, null);
        if (record == null) return null;
        String[] values = record.split("\\.", -1);
        if (values.length != 2) throw new GeneralSecurityException("Invalid encrypted item");
        Cipher cipher = Cipher.getInstance(TRANSFORM);
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, Base64.decode(values[0], Base64.NO_WRAP)));
        cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
        return new String(cipher.doFinal(Base64.decode(values[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
    }

    synchronized void remove(String name) throws Exception {
        commit(store.edit().remove(name));
    }
}

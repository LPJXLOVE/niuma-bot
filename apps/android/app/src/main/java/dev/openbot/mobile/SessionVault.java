package dev.openbot.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class SessionVault {
    private static final String ALIAS = "openbot.mobile.session.v1";
    private final SharedPreferences prefs;

    SessionVault(Context context) {
        prefs = context.getSharedPreferences("openbot_sessions", Context.MODE_PRIVATE);
    }

    OpenBotApi.Cookies forOrigin(String origin) {
        return new OpenBotApi.Cookies() {
            @Override public String header() throws Exception {
                String app = read(origin + "\n" + OpenBotApi.SESSION_COOKIE);
                String access = read(origin + "\n" + OpenBotApi.ACCESS_COOKIE);
                String result = app == null ? "" : OpenBotApi.SESSION_COOKIE + "=" + app;
                if (access == null) return result;
                return (result.isEmpty() ? "" : result + "; ") + OpenBotApi.ACCESS_COOKIE + "=" + access;
            }

            @Override public void save(String name, String value) throws Exception {
                write(origin + "\n" + name, value);
            }
        };
    }

    private synchronized String read(String scope) throws Exception {
        String stored = prefs.getString(scope, null);
        if (stored == null) return null;
        try {
            byte[] data = Base64.decode(stored, Base64.NO_WRAP);
            if (data.length <= 12) throw new GeneralSecurityException("Invalid session");
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Arrays.copyOf(data, 12)));
            cipher.updateAAD(scope.getBytes(StandardCharsets.UTF_8));
            return new String(cipher.doFinal(data, 12, data.length - 12), StandardCharsets.UTF_8);
        } catch (GeneralSecurityException | IllegalArgumentException invalid) {
            prefs.edit().remove(scope).apply();
            return null;
        }
    }

    private synchronized void write(String scope, String value) throws Exception {
        if (value == null) {
            prefs.edit().remove(scope).apply();
            return;
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        cipher.updateAAD(scope.getBytes(StandardCharsets.UTF_8));
        byte[] nonce = cipher.getIV();
        if (nonce.length != 12) throw new GeneralSecurityException("Invalid session nonce");
        byte[] ciphertext = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        byte[] data = Arrays.copyOf(nonce, nonce.length + ciphertext.length);
        System.arraycopy(ciphertext, 0, data, nonce.length, ciphertext.length);
        prefs.edit().putString(scope, Base64.encodeToString(data, Base64.NO_WRAP)).apply();
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey existing = (SecretKey) store.getKey(ALIAS, null);
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }
}

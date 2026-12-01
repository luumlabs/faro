package com.faro.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.UUID;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class DeviceStorageTest {
    @Test public void encryptedValuesSurviveReopeningAndAreBoundToTheirItemName() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("com.faro.mobile.debug", context.getPackageName());
        SecureItems items = new SecureItems(context);
        String name = "qa." + UUID.randomUUID();
        String other = name + ".other";
        SharedPreferences disk = context.getSharedPreferences("faro.encrypted.items", Context.MODE_PRIVATE);
        try {
            items.write(name, "Faro · árbol");
            assertEquals("Faro · árbol", new SecureItems(context).read(name));
            String encrypted = disk.getString(name, null);
            assertNotNull(encrypted);
            assertFalse(encrypted.contains("Faro"));
            assertTrue(disk.edit().putString(other, encrypted).commit());
            assertThrows(java.security.GeneralSecurityException.class, () -> items.read(other));
            assertEquals("Faro · árbol", items.read(name));
        } finally {
            items.remove(name);
            items.remove(other);
        }
        assertNull(items.read(name));
    }
}

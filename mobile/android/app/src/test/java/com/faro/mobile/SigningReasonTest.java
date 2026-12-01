package com.faro.mobile;

import org.junit.Test;
import static org.junit.Assert.*;

public class SigningReasonTest {
    private static final String HASH = "a".repeat(64);

    @Test public void systemPromptDescribesTheSignedOperation() {
        String proof = "faro:GET /api/export:v1\nnonce\n" + HASH;
        assertEquals("Export all your Faro data", SigningReason.sentence(proof, "Read the time", false));
        assertEquals("Borrar los datos de Faro", SigningReason.sentence("faro-erase:v1:nonce", "Consultar el tiempo", true));
        assertEquals("Permitir siempre · Mercado central", SigningReason.sentence(
            "faro-approval:v2:apr_1:always:" + HASH + ":{}", "Mercado\n«central»", true));
    }

    @Test public void malformedRequestsNeverOpenThePrompt() {
        for (String message : new String[] {"hello", "faro:GET https://example.test/:v1\nn\n" + HASH,
                "faro:GET /api/export?x=1:v1\nn\n" + HASH, "faro:GET /api/export:v1\nn\nbad",
                "faro-approval:v2:apr_1:deny:" + HASH + ":-"}) {
            assertNull(SigningReason.sentence(message, "Approve", false));
        }
    }
}

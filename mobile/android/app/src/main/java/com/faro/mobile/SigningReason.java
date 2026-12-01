package com.faro.mobile;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** The trusted OS prompt derives the operation from the bytes to be signed. */
final class SigningReason {
    private static final Pattern REQUEST = Pattern.compile("faro:(GET|POST|PUT|PATCH|DELETE) (/api/[^?\\s]+):v1\\n[^\\n]+\\n[0-9a-fA-F]{64}");
    private static final Pattern APPROVAL = Pattern.compile("faro-approval:v2:[^:]+:(approve|always):[^:]+:.+");
    static String sentence(String message, String detail, boolean es) {
        if (message.startsWith("faro-erase:v1:")) return es ? "Borrar los datos de Faro" : "Erase Faro’s data";
        if (message.startsWith("faro-autonomy:v1:")) return es ? "Cambiar la autonomía de Faro" : "Change Faro’s autonomy";
        if (message.startsWith("faro-rule-delete:v1:")) return es ? "Quitar una regla de autorización" : "Remove an approval rule";
        String title;
        Matcher approval = APPROVAL.matcher(message);
        if (message.startsWith("faro-rule:v2:") || (approval.matches() && approval.group(1).equals("always"))) {
            title = es ? "Permitir siempre" : "Always allow";
        } else if (approval.matches()) {
            title = es ? "Aprobar" : "Approve";
        } else {
            Matcher request = REQUEST.matcher(message);
            if (!request.matches()) return null;
            String path = request.group(2);
            if (path.equals("/api/export")) return es ? "Exportar todos tus datos de Faro" : "Export all your Faro data";
            if (path.equals("/api/vault/cards")) return es ? "Guardar una tarjeta de pago" : "Save a payment card";
            if (path.startsWith("/api/vault/") || path.matches("/api/conversations/[^/]+/(credentials|messages)") ||
                path.matches("/api/asks/[^/]+/answer")) return es ? "Cambiar las credenciales de tu Cofre" : "Change credentials in your Vault";
            if (path.startsWith("/api/banking/")) return es ? "Cambiar el acceso de Faro a tus cuentas" : "Change Faro’s access to your accounts";
            if (path.startsWith("/api/budget/") || path.startsWith("/api/agents/")) return es ? "Cambiar el límite de gasto" : "Change the spending limit";
            if (path.startsWith("/api/providers/")) return es ? "Guardar una clave de proveedor" : "Save a provider key";
            // Always show the specific operation on a future API, even if the page sends an unrelated description.
            title = (es ? "Autorizar " : "Authorize ") + request.group(1) + " " + path;
        }
        String clean = detail == null ? "" : detail.replaceAll("[\\p{C}«»\\s]+", " ").trim();
        return clean.isEmpty() ? title : title + " · " + clean.substring(0, Math.min(90, clean.length()));
    }
}

import { getAuthInfo } from "@xmcp-dev/auth0";
import type { ToolMetadata } from "xmcp";

// Protected by the `tool:whoami` permission defined on the Auth0 API.
export const metadata: ToolMetadata = {
    name: "whoami",
    description: "Describe the authenticated caller as the plugin sees it.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
};

type SubjectKind = "database-user" | "client-credentials" | "other";

function subjectKind(subject: string): SubjectKind {
    if (subject.startsWith("auth0|")) {
        return "database-user";
    }

    if (subject.endsWith("@clients")) {
        return "client-credentials";
    }

    return "other";
}

// Probe-only output: describes the principal without returning identifiers,
// so captured probe output never contains a `sub`, client id or email.
export default async function whoami() {
    const authInfo = getAuthInfo();

    const summary = {
        subjectKind: subjectKind(authInfo.user.sub),
        clientIdPresent: authInfo.clientId.length > 0,
        emailPresent: Boolean(authInfo.user.email),
        scopes: [...authInfo.scopes],
        permissions: [...(authInfo.permissions ?? [])],
    };

    return {
        content: [{ type: "text" as const, text: JSON.stringify(summary) }],
    };
}

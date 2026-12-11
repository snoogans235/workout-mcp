import type { ToolMetadata } from "xmcp";

// Protected by the `tool:server_status` permission defined on the Auth0 API.
export const metadata: ToolMetadata = {
    name: "server_status",
    description: "Return the probe server's status.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
};

export default async function serverStatus() {
    return {
        content: [{ type: "text" as const, text: JSON.stringify({ status: "ok", service: "xmcp-auth0-probe" }) }],
    };
}

import type { ToolMetadata } from "xmcp";

// Probe-only tool. No `tool:ping` permission is defined in Auth0, so the
// plugin should treat it as open to any authenticated caller.
export const metadata: ToolMetadata = {
    name: "ping",
    description: "Probe-only liveness check with no Auth0 tool permission defined.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
};

export default async function ping() {
    return {
        content: [{ type: "text" as const, text: JSON.stringify({ pong: true }) }],
    };
}

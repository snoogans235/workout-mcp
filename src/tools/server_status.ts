import type { ToolMetadata } from "xmcp";
import { z } from "zod";

// The bundler inlines only the used `version` field at build time.
import packageMetadata from "../../package.json" with { type: "json" };

const service = "workout-mcp";

export const schema = z.object({}).strict();

export const outputSchema = z.object({
    status: z.literal("ok"),
    service: z.literal(service),
    version: z.string(),
}).strict();

export const metadata: ToolMetadata = {
    name: "server_status",
    description: "Return the local server's status, service name, and application version.",
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
};

type ServerStatus = z.infer<typeof outputSchema>;

export default function serverStatus() {
    const status: ServerStatus = {
        status: "ok",
        service,
        version: packageMetadata.version,
    };

    return {
        content: [{ type: "text" as const, text: JSON.stringify(status) }],
        structuredContent: status,
    };
}

import * as z from "zod/v4";
import { authenticatedRequest } from "../../../authentication/requests.js";
import type { LookupDisplayName } from "../../../identity/users.js";
import type { ToolRegistrar } from "../tool-registrar.js";

const outputSchema = z.object({
    principal: z.object({
        issuer: z.string().describe("Issuer of the verified access token."),
        subject: z.string().describe("Subject of the verified access token."),
    }).strict(),
    user: z.object({
        id: z.string().describe("Local application user id resolved from the principal."),
        displayName: z.string().describe("Display name stored on the local user record."),
    }).strict(),
    scopes: z.array(z.string()).describe("Scopes granted to the access token."),
}).strict();

type Whoami = z.infer<typeof outputSchema>;

export function registerWhoami(tools: ToolRegistrar, lookupDisplayName: LookupDisplayName): void {
    tools.registerTool("whoami", {
        requiredScope: "workout:read",
        description: "Requires workout:read. Return the verified caller's principal (issuer and subject), "
            + "resolved local user id and display name, and granted scopes. Takes no arguments; "
            + "identity comes only from the access token.",
        inputSchema: z.object({}).strict(),
        outputSchema,
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    }, async () => {
        const request = authenticatedRequest();

        const displayName = await lookupDisplayName(request.userId);

        const identity: Whoami = {
            principal: {
                issuer: request.principal.issuer,
                subject: request.principal.subject,
            },
            user: {
                id: request.userId,
                displayName,
            },
            scopes: [...request.scopes],
        };
        return {
            content: [{ type: "text", text: JSON.stringify(identity) }],
            structuredContent: identity,
        };
    });
}

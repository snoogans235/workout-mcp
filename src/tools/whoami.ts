import type { ToolExtraArguments, ToolMetadata } from "xmcp";
import { z } from "zod";

// Extensionless: xmcp's bundler does not resolve NodeNext `.js` specifiers.
import { authenticatedRequest, callerProfile, scopedTool } from "../authentication/context";

// No arguments: identity comes only from the verified access token, so a
// caller-supplied field (such as a user id) is rejected before the handler.
export const schema = z.object({}).strict();

export const outputSchema = z.object({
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

export const metadata: ToolMetadata = {
    name: "whoami",
    description: "Requires workout:read. Return the verified caller's principal (issuer and subject), "
        + "resolved local user id and display name, and granted scopes. Takes no arguments; "
        + "identity comes only from the access token.",
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
};

type Whoami = z.infer<typeof outputSchema>;

export default scopedTool("workout:read", async (_args: z.infer<typeof schema>, extra: ToolExtraArguments) => {
    const request = authenticatedRequest(extra.authInfo);

    const displayName = await callerProfile(extra.authInfo).displayName();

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
        content: [{ type: "text" as const, text: JSON.stringify(identity) }],
        structuredContent: identity,
    };
});

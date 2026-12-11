/** Raw MCP-over-HTTP calls, so HTTP status and headers stay observable. */

export interface HttpObservation {
    readonly status: number;
    readonly wwwAuthenticate: string | null;
    readonly body: unknown;
}

const PROTOCOL_VERSION = "2026-07-28";

let nextId = 1;

/** 2026-07-28 requests carry the per-request envelope in params._meta. */
function withEnvelope(message: Record<string, unknown>): Record<string, unknown> {
    const params = (message.params ?? {}) as Record<string, unknown>;

    return {
        ...message,
        params: {
            ...params,
            _meta: {
                "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "wor-29-probe", version: "0.0.0" },
            },
        },
    };
}

function parseBody(contentType: string, text: string): unknown {
    if (contentType.includes("text/event-stream")) {
        const data = text
            .split("\n")
            .filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trim())
            .filter(Boolean);

        return data.length === 1 ? JSON.parse(data[0] ?? "null") : data.map(entry => JSON.parse(entry));
    }

    if (text.length === 0) {
        return null;
    }

    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

export async function postMcp(
    url: URL,
    token: string | null,
    message: Record<string, unknown>,
): Promise<HttpObservation> {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
    };

    // 2026-07-28 requires the method (and, for tools/call, the tool name) in
    // headers that must agree with the body.
    if (typeof message.method === "string") {
        headers["mcp-method"] = message.method;
    }

    const params = message.params as { name?: unknown } | undefined;

    if (message.method === "tools/call" && typeof params?.name === "string") {
        headers["mcp-name"] = params.name;
    }

    if (token !== null) {
        headers.authorization = `Bearer ${token}`;
    }

    const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, ...withEnvelope(message) }),
        signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();

    return {
        status: response.status,
        wwwAuthenticate: response.headers.get("www-authenticate"),
        body: parseBody(response.headers.get("content-type") ?? "", text),
    };
}

export function callTool(url: URL, token: string | null, name: string): Promise<HttpObservation> {
    return postMcp(url, token, { method: "tools/call", params: { name, arguments: {} } });
}

export type ToolOutcome = "allowed" | "denied" | "error";

/** Classify a tools/call observation without exposing its full text. */
export function toolOutcome(observation: HttpObservation): { outcome: ToolOutcome; text: string } {
    const body = observation.body as { result?: { content?: { text?: string }[]; isError?: boolean }; error?: unknown } | null;
    const text = body?.result?.content?.[0]?.text ?? JSON.stringify(body?.error ?? body);

    if (observation.status !== 200 || body?.error || body?.result?.isError) {
        return { outcome: "error", text };
    }

    if (/don't have permission to use/.test(text)) {
        return { outcome: "denied", text };
    }

    return { outcome: "allowed", text };
}

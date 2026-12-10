import { request } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Target } from "./target.js";

export const PROTOCOL_VERSION = "2026-07-28";

export interface RawResponse {
    readonly status: number;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly text: string;
    /** Parsed JSON body, or undefined when the body is not JSON. */
    readonly json: unknown;
}

export interface RawRequest {
    method?: string;
    path?: string;
    /** Request body; objects are JSON-encoded. */
    body?: string | object;
    /** Bearer token; sent as `Authorization: Bearer <token>`. */
    token?: string;
    /** Extra or overriding headers, including Host and Authorization. */
    headers?: Record<string, string>;
    /** Connect to this address instead of 127.0.0.1. */
    hostAddress?: string;
}

/**
 * Send one HTTP request with node:http so tests control every header
 * (fetch forbids Host). Returns the response as-is, including failures.
 */
export function callRaw(target: Target, options: RawRequest = {}): Promise<RawResponse> {
    const body = options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    const headers: Record<string, string> = {
        accept: "application/json, text/event-stream",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
    };
    return new Promise((resolve, reject) => {
        const call = request({
            host: options.hostAddress ?? "127.0.0.1",
            port: target.port,
            path: options.path ?? "/mcp",
            method: options.method ?? (body === undefined ? "GET" : "POST"),
            headers,
            timeout: 10_000,
        }, response => {
            let text = "";
            response.setEncoding("utf8").on("data", chunk => { text += chunk; });
            response.on("end", () => {
                let json: unknown;
                try { json = JSON.parse(text); } catch { json = undefined; }
                const flat: Record<string, string | undefined> = {};
                for (const [name, value] of Object.entries(response.headers)) {
                    flat[name] = Array.isArray(value) ? value.join(", ") : value;
                }
                resolve({ status: response.statusCode ?? 0, headers: flat, text, json });
            });
        });
        call.on("timeout", () => call.destroy(new Error("Raw request timed out.")));
        call.on("error", reject);
        call.end(body);
    });
}

/** A JSON-RPC 2.0 request body. */
export function stubJsonRpcRequest(method: string, params?: object, id: number | string = 1) {
    return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
}

export interface ObservedResponse {
    readonly status: number;
    readonly headers: Headers;
}

export interface ParityClient {
    readonly client: Client;
    /** Every HTTP response the official client received, in order. */
    readonly responses: ObservedResponse[];
    close(): Promise<void>;
}

/**
 * Connect the official v2 client, pinned to the modern protocol, with a bearer
 * token. Responses are recorded so tests can assert HTTP status and headers.
 */
export async function connectClient(target: Target, token: string): Promise<ParityClient> {
    const responses: ObservedResponse[] = [];
    const client = new Client({ name: "workout-mcp-parity", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } });
    const transport = new StreamableHTTPClientTransport(target.url, {
        fetch: async (input, init) => {
            const headers = new Headers(init?.headers);
            headers.set("authorization", `Bearer ${token}`);
            const response = await fetch(input, { ...init, headers });
            responses.push({ status: response.status, headers: response.headers });
            return response;
        },
    });
    await client.connect(transport);
    return { client, responses, close: () => client.close() };
}

/** Parse a `WWW-Authenticate: Bearer k="v", ...` challenge, independent of parameter order or spacing. */
export function parseBearerChallenge(header: string | null | undefined): { scheme: string; params: Record<string, string> } | undefined {
    if (!header) return undefined;
    const match = header.match(/^\s*([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*)\s*(.*)$/s);
    if (!match) return undefined;
    const params: Record<string, string> = {};
    for (const parameter of match[2].matchAll(/([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))\s*(?:,|$)/g)) {
        params[parameter[1].toLowerCase()] = parameter[2] !== undefined ? parameter[2].replace(/\\(.)/g, "$1") : parameter[3];
    }
    return { scheme: match[1], params };
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

import { subscribe } from "node:diagnostics_channel";

/**
 * Probe-only outbound request instrumentation for WOR-29.
 *
 * Records one category per outbound HTTP request made by this process, using
 * Node's diagnostics channels (built-in fetch/undici and node:http), so the
 * count does not depend on how the plugin's SDKs issue requests. Categories
 * carry no host names, user ids, audiences, headers or bodies.
 *
 * PROBE_OUTAGE simulates a provider outage without touching the tenant by
 * redirecting selected Auth0 requests to an unreachable loopback port:
 * - "management": Management API calls and its client-credentials token request;
 * - "auth0": every request to the Auth0 domain (discovery and JWKS included).
 */

export type OutageMode = "none" | "management" | "auth0";

const UNREACHABLE_ORIGIN = "http://127.0.0.1:39299";

const events: string[] = [];

export function outboundEvents(): readonly string[] {
    return [...events];
}

function auth0Host(): string {
    const domain = process.env.XMCP_AUTH0_DOMAIN ?? "";

    return domain
        .replace(/^https?:\/\//, "")
        .replace(/\/+$/, "")
        .toLowerCase();
}

function outageMode(): OutageMode {
    const value = process.env.PROBE_OUTAGE;

    if (value === "management" || value === "auth0") {
        return value;
    }

    return "none";
}

function pathCategory(path: string): string {
    const raw = path.split("?")[0] ?? "";
    // A domain configured with a trailing slash yields "//..." request paths;
    // categorize the collapsed path and flag the doubled slash.
    const pathname = raw.replace(/\/{2,}/g, "/");
    const category = baseCategory(pathname);

    return raw === pathname ? category : `${category}(double-slash)`;
}

function baseCategory(pathname: string): string {
    if (pathname.startsWith("/api/v2/resource-servers/")) {
        return "management:resource_servers.get";
    }

    if (/^\/api\/v2\/users\/[^/]+\/permissions$/.test(pathname)) {
        return "management:users.permissions.list";
    }

    if (pathname.startsWith("/api/v2/")) {
        return "management:other";
    }

    if (pathname === "/oauth/token") {
        return "oauth:token";
    }

    if (pathname === "/.well-known/openid-configuration") {
        return "discovery";
    }

    if (pathname === "/.well-known/jwks.json") {
        return "jwks";
    }

    return "other";
}

function hostKind(host: string): string {
    const normalized = host.toLowerCase().replace(/:443$/, "");

    if (normalized === auth0Host()) {
        return "auth0";
    }

    if (`http://${normalized}` === UNREACHABLE_ORIGIN) {
        return "unreachable";
    }

    return "other";
}

// Index of each in-flight request's event, so its response status (or
// failure) can be appended once known: "auth0:jwks -> 200".
const pending = new WeakMap<object, number>();

function record(request: object, host: string, path: string): void {
    pending.set(request, events.push(`${hostKind(host)}:${pathCategory(path)}`) - 1);
}

function complete(request: object, outcome: string): void {
    const index = pending.get(request);

    if (index === undefined) {
        return;
    }

    pending.delete(request);
    events[index] = `${events[index]} -> ${outcome}`;
}

interface UndiciRequestMessage {
    request: { origin: string; path: string };
}

interface UndiciHeadersMessage {
    request: object;
    response: { statusCode: number };
}

interface UndiciErrorMessage {
    request: object;
}

interface HttpClientRequestMessage {
    request: { host: string; path: string };
}

subscribe("undici:request:create", message => {
    const { request } = message as UndiciRequestMessage;

    record(request, new URL(request.origin).host, request.path);
});

subscribe("undici:request:headers", message => {
    const { request, response } = message as UndiciHeadersMessage;

    complete(request, String(response.statusCode));
});

subscribe("undici:request:error", message => {
    const { request } = message as UndiciErrorMessage;

    complete(request, "network-error");
});

subscribe("http.client.request.start", message => {
    const { request } = message as HttpClientRequestMessage;

    record(request, request.host, request.path);
});

subscribe("http.client.response.finish", message => {
    const { request, response } = message as { request: object; response: { statusCode?: number } };

    complete(request, String(response.statusCode ?? "unknown"));
});

function shouldRedirect(url: URL, mode: OutageMode): boolean {
    if (mode === "none" || url.host.toLowerCase() !== auth0Host()) {
        return false;
    }

    if (mode === "auth0") {
        return true;
    }

    return url.pathname.startsWith("/api/v2/") || url.pathname === "/oauth/token";
}

const originalFetch = globalThis.fetch;

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const mode = outageMode();

    if (!shouldRedirect(url, mode)) {
        return originalFetch(input, init);
    }

    const redirected = new URL(`${url.pathname}${url.search}`, UNREACHABLE_ORIGIN);

    if (input instanceof Request) {
        return originalFetch(new Request(redirected, input), init);
    }

    return originalFetch(redirected, init);
};

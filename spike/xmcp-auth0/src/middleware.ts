// The instrumentation must load before the provider creates its SDK clients.
import { outboundEvents } from "./instrumentation";

import { auth0Provider } from "@xmcp-dev/auth0";
import { Router } from "express";
import type { Middleware } from "xmcp";

function required(name: string): string {
    const value = process.env[name];

    if (!value) {
        throw new Error(`Missing required probe configuration: ${name}`);
    }

    return value;
}

// Exactly the turnkey configuration the plugin documents. Values are read at
// server start from the environment the probe runner passes in.
const provider = auth0Provider({
    domain: required("XMCP_AUTH0_DOMAIN"),
    audience: required("XMCP_AUTH0_AUDIENCE"),
    baseURL: required("XMCP_AUTH0_BASE_URL"),
    clientId: required("XMCP_AUTH0_CLIENT_ID"),
    clientSecret: required("XMCP_AUTH0_CLIENT_SECRET"),
});

if (typeof provider === "function") {
    throw new Error("auth0Provider unexpectedly returned a bare request handler.");
}

// Probe-only route outside /mcp (the plugin ignores it), exposing outbound
// request categories so the runner can count Management API calls per request.
const router = Router();

router.use(provider.router);

router.get("/__probe/outbound", (_request, response) => {
    response.json({ events: outboundEvents() });
});

const middleware: Middleware = {
    middleware: provider.middleware,
    router,
};

export default middleware;

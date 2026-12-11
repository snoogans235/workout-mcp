import type { XmcpConfig } from "xmcp";

// xmcp compiles file tools into an Express adapter (.xmcp/adapter) that the
// application-owned listener in src/host mounts. xmcp's own HTTP server is not
// used: it does not drain requests on shutdown, lacks Host/Origin protection,
// sends CORS "*", and silently falls back to another port (WOR-23).
const config: XmcpConfig = {
    experimental: {
        adapter: "express",
    },
    // Required for xmcp to emit the adapter bundle. The host owns the actual
    // binding (MCP_HOST/MCP_PORT) and mounts the handler at this endpoint.
    http: {
        host: "127.0.0.1",
        endpoint: "/mcp",
    },
    // `npm run typecheck` checks tool sources with tsconfig.tools.json. xmcp's
    // own checker reads tsconfig.json, which excludes src/tools by design.
    typescript: {
        skipTypeCheck: true,
    },
    template: {
        name: "workout-mcp",
        description: "A conversation-driven workout planner and journal.",
    },
    paths: {
        tools: "./src/tools",
        prompts: false,
        resources: false,
        skills: false,
        events: false,
    },
};

export default config;

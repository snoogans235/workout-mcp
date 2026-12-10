import { type XmcpConfig } from "xmcp";

// Loopback only. The port must be set here: xmcp's config schema defaults it
// to 3001 at build time, so the PORT environment variable is never consulted.
const config: XmcpConfig = {
  http: {
    host: "127.0.0.1",
    port: 39110,
    endpoint: "/mcp",
  },
  paths: {
    tools: "./src/tools",
    prompts: false,
    resources: false,
  },
};

export default config;

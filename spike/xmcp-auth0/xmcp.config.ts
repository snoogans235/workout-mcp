import { type XmcpConfig } from "xmcp";

// Loopback only, inside the WOR-29 port range (39200-39299). xmcp's config
// schema defaults the port to 3001 at build time, so PORT is never consulted.
const config: XmcpConfig = {
  http: {
    host: "127.0.0.1",
    port: 39210,
    endpoint: "/mcp",
  },
  paths: {
    tools: "./src/tools",
    prompts: false,
    resources: false,
  },
};

export default config;

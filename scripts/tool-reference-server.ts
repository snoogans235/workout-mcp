import { serverConfiguration } from "../src/host/config.js";
import { startServer } from "../src/host/listener.js";

// A tooling entry point, never selected by production startup. It serves the
// built xmcp adapter to inspect static tool metadata and needs no user,
// provider, database, or credentials. Authentication is not mounted on the
// xmcp spike yet (WOR-25); the runner's fixture bearer header is ignored.
const server = await startServer(serverConfiguration(process.env));

const stop = () => {
    void server.close().catch(() => {
        process.exitCode = 1;
    });
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

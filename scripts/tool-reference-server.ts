import { mountAuthentication } from "../src/authentication/requests.js";
import { InvalidAccessToken } from "../src/authentication/tokens.js";
import { serverConfiguration } from "../src/host/config.js";
import { startServer } from "../src/host/listener.js";

// A tooling entry point, never selected by production startup. It serves the
// built xmcp adapter to inspect static tool metadata and needs no real user,
// provider, database, or credentials: only the runner's fixture bearer value
// is accepted, and it resolves to a fixed metadata user with no scopes.
const fixtureIssuer = "https://reference.invalid/";

const server = await startServer(serverConfiguration(process.env), {
    mountAuthentication: mountAuthentication({
        configuration: { issuer: fixtureIssuer, resource: "https://reference.invalid" },
        async verify(token) {
            if (token !== "tool-reference-fixture") {
                throw new InvalidAccessToken();
            }

            return { issuer: fixtureIssuer, subject: "metadata-fixture", scopes: [] };
        },
        resolveUser: async () => ({ id: "metadata-fixture" }),
        // Unreachable: the fixture caller has no scopes, so every tool call is refused.
        lookupDisplayName: async () => "metadata-fixture",
    }),
});

const stop = () => {
    void server.close().catch(() => {
        process.exitCode = 1;
    });
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

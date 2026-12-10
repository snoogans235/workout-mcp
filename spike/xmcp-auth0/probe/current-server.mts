/**
 * The current Workout server (root src/) composed in-process with its real
 * discovered Auth0 verifier and scope enforcement. PostgreSQL is not running,
 * so user resolution and display-name lookup are stubbed; everything before
 * the tool handler (token verification, per-tool scope checks) is real.
 */
import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PORT = 39220;

interface VerifiedAccessToken {
    readonly issuer: string;
    readonly subject: string;
    readonly scopes: readonly string[];
}

interface OAuthConfiguration {
    readonly issuer: string;
    readonly resource: string;
}

interface TokensModule {
    oauthConfiguration(env: NodeJS.ProcessEnv): OAuthConfiguration;
    discoverAccessTokenVerifier(configuration: OAuthConfiguration): Promise<(token: string) => Promise<VerifiedAccessToken>>;
}

interface ApplicationModule {
    createApplication(options: { logger?: unknown; authentication?: unknown }): {
        app: Parameters<typeof createServer>[1];
        close(): Promise<void>;
    };
}

interface LoggerModule {
    createLogger(level: string): unknown;
}

export interface CurrentServer {
    readonly url: URL;
    readonly metadataUrl: URL;
    close(): Promise<void>;
}

export function currentServerAvailable(): boolean {
    return existsSync(join(ROOT, "node_modules", "@modelcontextprotocol", "server"));
}

async function load<T>(relative: string): Promise<T> {
    return (await import(pathToFileURL(join(ROOT, relative)).href)) as T;
}

export async function startCurrentServer(issuer: string, audience: string): Promise<CurrentServer> {
    const tokens = await load<TokensModule>("src/authentication/tokens.ts");
    const application = await load<ApplicationModule>("src/server/application.ts");
    const logger = await load<LoggerModule>("src/diagnostics/logger.ts");

    const configuration = tokens.oauthConfiguration({ OAUTH_ISSUER: issuer, OAUTH_AUDIENCE: audience });
    const verify = await tokens.discoverAccessTokenVerifier(configuration);

    const authentication = {
        configuration,
        verify,
        resolveUser: async () => ({ id: "00000000-0000-4000-8000-0000000000aa" }),
        lookupDisplayName: async () => "Probe stub user",
        close: async () => {},
    };

    const composed = application.createApplication({
        logger: logger.createLogger("silent"),
        authentication,
    });
    const listener: Server = createServer(composed.app);

    await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(PORT, "127.0.0.1", () => {
            resolve();
        });
    });

    return {
        url: new URL(`http://127.0.0.1:${PORT}/mcp`),
        metadataUrl: new URL(`http://127.0.0.1:${PORT}/.well-known/oauth-protected-resource`),
        async close() {
            await composed.close();
            listener.closeAllConnections();
            await new Promise<void>(resolve => {
                listener.close(() => {
                    resolve();
                });
            });
        },
    };
}

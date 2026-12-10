import { mountAuthentication } from "./authentication/requests.js";
import { createAuthentication } from "./authentication/runtime.js";
import { createLogger, loggingLevel } from "./diagnostics/logger.js";
import { loadProjectEnv } from "./environment.js";
import { serverConfiguration } from "./host/config.js";
import { startServer } from "./host/listener.js";

try {
    loadProjectEnv();

    const logger = createLogger(loggingLevel(process.env.LOG_LEVEL));
    const configuration = serverConfiguration(process.env);

    // Invalid OAuth or database configuration fails startup before binding.
    const authentication = createAuthentication(process.env);
    const starting = startServer(configuration, {
        logger,
        mountAuthentication: mountAuthentication(authentication),
    });
    let stopping: Promise<void> | undefined;

    const stop = () => {
        stopping ??= starting
            .then(server => server.close())
            .catch(async () => {
                logger.failure({
                    event: "application_failed",
                    component: "server",
                    errorCode: "INTERNAL_ERROR",
                    cause: "unexpected_exception",
                });
                await logger.flush();
                process.exitCode = 1;
            })
            .finally(() => {
                process.off("SIGINT", stop);
                process.off("SIGTERM", stop);
            });
    };

    // startServer announces readiness before its promise resumes here. Install
    // handlers while startup is pending and keep them through graceful shutdown.
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);

    try {
        await starting;
    } catch (error) {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);

        throw error;
    }
} catch {
    const logger = createLogger("info", process.stderr);

    logger.failure({
        event: "startup_failed",
        component: "configuration",
        errorCode: "CONFIGURATION_INVALID",
        cause: "invalid_configuration",
    });
    await logger.flush();
    process.exitCode = 1;
}

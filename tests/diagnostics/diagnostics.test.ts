import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { test } from "node:test";
import { ProtocolError } from "@modelcontextprotocol/server";
import { ErrorDefinitions } from "../../src/diagnostics/error-definitions.js";
import { ApplicationError, requestContext, toolBoundary } from "../../src/diagnostics/errors.js";
import { createLogger, loggingLevel } from "../../src/diagnostics/logger.js";

// Adapted from the removed tests/server/diagnostics.test.ts and
// tests/server/tool-registrar.test.ts: the cases that need no hand-built server.

const secret = "private-workout-password-sentinel";

function capture() {
    let text = "";
    const stream = new Writable({
        write(chunk, _encoding, callback) {
            text += chunk.toString();
            callback();
        },
    });

    return { logger: createLogger("info", stream), text: () => text };
}

test("logger drops arbitrary and nested secrets and rejects invalid configuration", async () => {
    const output = capture();

    output.logger.failure({
        event: "application_failed",
        component: secret,
        password: secret,
        errorCode: "INTERNAL_ERROR",
        cause: secret,
        nested: { authorization: secret },
        error: new Error(secret),
    });
    await output.logger.flush();

    assert.doesNotMatch(output.text(), new RegExp(secret));
    assert.deepEqual(JSON.parse(output.text()), { level: 50, event: "application_failed", errorCode: "INTERNAL_ERROR" });
    assert.throws(() => loggingLevel(secret), /Invalid logging configuration/);
    assert.equal(loggingLevel(undefined), "info");
});

for (const [level, expectedLevels] of [[undefined, [30, 50]], ["error", [50]], ["silent", []]] as const) {
    test(`logging threshold ${level ?? "default"} emits only the configured severities and flushes`, async () => {
        let text = "";
        const destination = new Writable({
            write(chunk, _encoding, callback) {
                text += chunk.toString();
                callback();
            },
        });
        const logger = createLogger(level, destination);

        logger.event({ event: "startup", component: "server", port: 3000 });
        logger.failure({
            event: "startup_failed",
            component: "configuration",
            errorCode: "CONFIGURATION_INVALID",
            cause: "invalid_configuration",
        });
        await logger.flush();

        const entries = text.trim() ? text.trim().split("\n").map(line => JSON.parse(line)) : [];

        assert.deepEqual(entries.map(entry => entry.level), expectedLevels);

        if (level !== "silent") {
            assert.deepEqual(entries.at(-1), {
                level: 50,
                event: "startup_failed",
                component: "configuration",
                errorCode: "CONFIGURATION_INVALID",
                cause: "invalid_configuration",
            });
        }

        assert.equal(destination.writableLength, 0);
    });
}

for (const dependency of [false, true]) {
    test(`tool boundary returns a safe correlated error for ${dependency ? "dependency unavailability" : "an unexpected exception"}`, async () => {
        const output = capture();
        const requestId = randomUUID();

        const result = await requestContext.run(
            { requestId, logger: output.logger.request(requestId) },
            () => toolBoundary(async () => {
                if (dependency) {
                    throw new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database", {
                        cause: new Error(`postgresql://${secret}@localhost/private`),
                    });
                }

                throw new Error(secret);
            }),
        );
        await output.logger.flush();

        assert.ok(result && typeof result === "object" && "isError" in result);
        assert.equal(result.isError, true);

        const content = result.content as Array<{ type: string; text: string }>;

        assert.deepEqual(JSON.parse(content[0].text), {
            code: dependency ? "DEPENDENCY_UNAVAILABLE" : "INTERNAL_ERROR",
            message: dependency ? "A required dependency is unavailable. Retry later." : "An internal error occurred.",
            retryable: dependency,
            requestId,
        });
        assert.deepEqual(JSON.parse(output.text()), {
            level: 50,
            requestId,
            event: "application_failed",
            component: dependency ? "database" : "application",
            errorCode: dependency ? "DEPENDENCY_UNAVAILABLE" : "INTERNAL_ERROR",
            retryable: dependency,
            cause: dependency ? "dependency_unavailable" : "unexpected_exception",
        });
        assert.doesNotMatch(JSON.stringify(result) + output.text(), new RegExp(`${secret}|postgresql:|stack`));
    });
}

test("SDK protocol errors pass through the application boundary unchanged", async () => {
    const error = new ProtocolError(-32601, "Method not found");

    await assert.rejects(
        () => toolBoundary(async () => {
            throw error;
        }),
        candidate => candidate === error,
    );
});

test("public error definitions expose the approved immutable codes and retry policy", () => {
    assert.deepEqual(ErrorDefinitions, {
        CONFIGURATION_INVALID: { code: "CONFIGURATION_INVALID", message: "Application configuration is invalid.", retryable: false, cause: "invalid_configuration" },
        DEPENDENCY_UNAVAILABLE: { code: "DEPENDENCY_UNAVAILABLE", message: "A required dependency is unavailable. Retry later.", retryable: true, cause: "dependency_unavailable" },
        INTERNAL_ERROR: { code: "INTERNAL_ERROR", message: "An internal error occurred.", retryable: false, cause: "unexpected_exception" },
    });
    assert.equal(Object.isFrozen(ErrorDefinitions), true);

    for (const definition of Object.values(ErrorDefinitions)) {
        assert.equal(Object.isFrozen(definition), true);

        const error = new ApplicationError(definition, "application");

        assert.equal(error.definition, definition);
    }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { test } from "node:test";
import { ProtocolError } from "@modelcontextprotocol/server";
import { ErrorDefinitions } from "../../src/diagnostics/error-definitions.js";
import { authInfoFor, installToolFailureMapper, scopedTool } from "../../src/authentication/context.js";
import { ApplicationError, requestContext, toolFailure } from "../../src/diagnostics/errors.js";
import { createLogger, loggingLevel, type DiagnosticLogger } from "../../src/diagnostics/logger.js";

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

/** A frozen, authenticated tool context like the one the host gate attaches. */
function readerAuthInfo() {
    return authInfoFor(
        { principal: { issuer: "https://issuer.example/", subject: secret }, userId: randomUUID(), scopes: ["workout:read"] },
        "https://api.example/.well-known/oauth-protected-resource",
        { displayName: async () => secret },
    );
}

/** Run a scopedTool handler inside a bound request, as the host does for /mcp. */
async function failingToolCall(failure: unknown, requestId: string, logger: DiagnosticLogger): Promise<unknown> {
    installToolFailureMapper(toolFailure);

    const tool = scopedTool("workout:read", async () => {
        throw failure;
    });

    return requestContext.run({ requestId, logger: logger.request(requestId) }, async () => {
        try {
            await tool({ value: secret }, { authInfo: readerAuthInfo() });
        } catch (error) {
            return error;
        }

        assert.fail("the tool call should fail");
    });
}

for (const dependency of [false, true]) {
    test(`a tool failure becomes a safe correlated error for ${dependency ? "dependency unavailability" : "an unexpected exception"}`, async () => {
        const output = capture();
        const requestId = randomUUID();
        const failure = dependency
            ? new ApplicationError(ErrorDefinitions.DEPENDENCY_UNAVAILABLE, "database", {
                cause: new Error(`postgresql://${secret}@localhost/private`),
            })
            : new Error(secret);

        const thrown = await failingToolCall(failure, requestId, output.logger);

        await output.logger.flush();

        // xmcp returns the thrown message as the isError text.
        assert.ok(thrown instanceof Error);
        assert.deepEqual(JSON.parse(thrown.message), {
            code: dependency ? "DEPENDENCY_UNAVAILABLE" : "INTERNAL_ERROR",
            message: dependency ? "A required dependency is unavailable. Retry later." : "An internal error occurred.",
            retryable: dependency,
            requestId,
        });
        // The original error stays server-side only, as the cause.
        assert.equal(thrown.cause, failure);
        assert.deepEqual(JSON.parse(output.text()), {
            level: 50,
            requestId,
            event: "application_failed",
            component: dependency ? "database" : "application",
            errorCode: dependency ? "DEPENDENCY_UNAVAILABLE" : "INTERNAL_ERROR",
            retryable: dependency,
            cause: dependency ? "dependency_unavailable" : "unexpected_exception",
        });
        assert.doesNotMatch(thrown.message + output.text(), new RegExp(`${secret}|postgresql:|stack`));
    });
}

test("SDK protocol errors pass through the tool boundary unchanged and are not logged", async () => {
    const output = capture();
    const error = new ProtocolError(-32601, "Method not found");

    const thrown = await failingToolCall(error, randomUUID(), output.logger);

    await output.logger.flush();

    assert.equal(thrown, error);
    assert.equal(output.text(), "");
});

test("without the host's mapping, a tool failure is still the generic INTERNAL_ERROR with a reference", async () => {
    const key = Symbol.for("workout-mcp.toolFailure");
    const shared = globalThis as Record<symbol, unknown>;
    const installed = shared[key];

    delete shared[key];

    try {
        const tool = scopedTool("workout:read", async () => {
            throw new Error(secret);
        });

        const thrown = await tool({}, { authInfo: readerAuthInfo() }).then(() => undefined, (error: unknown) => error);

        assert.ok(thrown instanceof Error);

        const { requestId, ...definition } = JSON.parse(thrown.message);
        const { cause: _cause, ...expected } = ErrorDefinitions.INTERNAL_ERROR;

        assert.deepEqual(definition, expected);
        assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.doesNotMatch(thrown.message, new RegExp(secret));
    } finally {
        shared[key] = installed;
    }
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

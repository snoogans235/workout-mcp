import type { Request } from "express";
import type { McpHandler } from "../host/xmcp-adapter.js";
import { authenticatedRequest, declaredToolScope } from "./context.js";
import { isWorkoutScope, type WorkoutScope } from "./scopes.js";

/**
 * One xmcp tool file's declared scope. The build writes these to
 * `.xmcp/tool-scopes.json` (scripts/tool-scopes.ts), because the host cannot
 * see xmcp's tool registry: the adapter bundle exports only its handler.
 */
export interface ToolScopeEntry {
    /** The tool file as xmcp's `.xmcp/import-map.js` names it. */
    readonly file: string;
    readonly name: string;
    readonly requiredScope: WorkoutScope;
}

/** Tool name to required scope, for every tool the adapter registers. */
export type ToolScopes = ReadonlyMap<string, WorkoutScope>;

/** A tool without a valid scope declaration; the build or startup stops. */
export class ToolScopeDeclarationError extends Error {}

function property(value: unknown, key: string): unknown {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) {
        return undefined;
    }

    return (value as Record<string, unknown>)[key];
}

function nonemptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/**
 * Read and validate the scope a loaded xmcp tool module declares: its default
 * export must come from `scopedTool` with a supported scope, it must have a
 * metadata name, and its description must start "Requires <scope>." so the
 * published contract states the scope.
 */
export function describeToolModule(file: string, module: unknown): ToolScopeEntry {
    const metadata = property(module, "metadata");
    const name = property(metadata, "name");
    const description = property(metadata, "description");

    if (!nonemptyString(name)) {
        throw new ToolScopeDeclarationError(`Tool ${file} must export metadata with a name.`);
    }

    const requiredScope = declaredToolScope(property(module, "default"));

    if (requiredScope === undefined) {
        throw new ToolScopeDeclarationError(`Tool ${name} must export its handler through scopedTool().`);
    }

    if (!isWorkoutScope(requiredScope)) {
        throw new ToolScopeDeclarationError(`Tool ${name} declares an unsupported scope.`);
    }

    if (typeof description !== "string" || !description.startsWith(`Requires ${requiredScope}. `)) {
        throw new ToolScopeDeclarationError(`Tool ${name} description must start with "Requires ${requiredScope}. ".`);
    }

    return Object.freeze({ file, name, requiredScope });
}

function manifestEntry(value: unknown): ToolScopeEntry {
    const keys = typeof value === "object" && value !== null ? Object.keys(value).sort() : [];
    const file = property(value, "file");
    const name = property(value, "name");
    const requiredScope = property(value, "requiredScope");

    if (keys.join() !== "file,name,requiredScope" || !nonemptyString(file) || !nonemptyString(name)) {
        throw new ToolScopeDeclarationError("The tool scope manifest is malformed.");
    }

    if (!isWorkoutScope(requiredScope)) {
        throw new ToolScopeDeclarationError(`Tool ${name} declares an unsupported scope.`);
    }

    return { file, name, requiredScope };
}

/**
 * Validate the build's manifest against the tool files xmcp registered. Every
 * registered file needs exactly one entry and names must be unique, so a tool
 * added or renamed since the manifest was written stops startup instead of
 * running without its HTTP scope check.
 */
export function toolScopes(manifest: unknown, registeredFiles: readonly string[]): ToolScopes {
    const tools = property(manifest, "tools");

    if (!Array.isArray(tools)) {
        throw new ToolScopeDeclarationError("The tool scope manifest is malformed.");
    }

    const entries = tools.map(manifestEntry);
    const scopes = new Map<string, WorkoutScope>();
    const files = new Set<string>();

    for (const entry of entries) {
        if (scopes.has(entry.name) || files.has(entry.file)) {
            throw new ToolScopeDeclarationError(`Tool ${entry.name} is declared more than once.`);
        }

        scopes.set(entry.name, entry.requiredScope);
        files.add(entry.file);
    }

    const registered = new Set(registeredFiles);
    const undeclared = [...registered].filter(file => !files.has(file));
    const unregistered = [...files].filter(file => !registered.has(file));

    if (undeclared.length > 0 || unregistered.length > 0) {
        throw new ToolScopeDeclarationError("The tool scope manifest does not match the xmcp build; run npm run build:tools.");
    }

    return scopes;
}

/** The tools/call names in a parsed JSON-RPC body (a message or a batch). */
function calledToolNames(body: unknown): string[] {
    const messages: unknown[] = Array.isArray(body) ? body : [body];

    return messages.flatMap(message => {
        const name = property(property(message, "params"), "name");

        if (property(message, "method") !== "tools/call" || typeof name !== "string") {
            return [];
        }

        return [name];
    });
}

function missingScope(request: Request, scopes: ToolScopes): WorkoutScope | undefined {
    for (const name of calledToolNames(request.body)) {
        const required = scopes.get(name);

        // Unknown tools reach xmcp, which answers JSON-RPC invalid params.
        if (required === undefined) {
            continue;
        }

        // Fails closed (generic 500) if the host attached a malformed context.
        if (!authenticatedRequest(request.auth).scopes.includes(required)) {
            return required;
        }
    }

    return undefined;
}

/**
 * Answer 403 `insufficient_scope` before xmcp runs a tool the caller lacks
 * the exact scope for, with today's challenge naming the scope and resource
 * metadata. This reads the JSON-RPC body the host has already parsed, before
 * xmcp sees it. Without host authentication (host tests only) there is no
 * challenge to give, and the in-call `scopedTool` check fails the call closed.
 */
export function requireToolScopes(handler: McpHandler, scopes: ToolScopes): McpHandler {
    return async (request, response) => {
        const auth = request.auth;

        if (auth !== undefined) {
            const required = missingScope(request, scopes);

            if (required !== undefined) {
                if (!auth.resourceMetadataUrl) {
                    throw new Error("Resource metadata URL is unavailable.");
                }

                response.setHeader(
                    "WWW-Authenticate",
                    `Bearer error="insufficient_scope", scope="${required}", resource_metadata="${auth.resourceMetadataUrl}"`,
                );
                response.status(403).json({ error: "insufficient_scope", scope: required });

                return;
            }
        }

        await handler(request, response);
    };
}

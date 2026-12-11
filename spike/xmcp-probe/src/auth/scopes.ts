// Mirrors src/authentication/scopes.ts plus a static tool-to-scope map. The
// Express middleware only sees the request body, not xmcp's tool registry, so
// the HTTP-level 403 needs this map; tool metadata repeats it for the MCP-level
// defense-in-depth check.
export const workoutScopes = Object.freeze(["workout:read", "workout:write"] as const);

export type WorkoutScope = typeof workoutScopes[number];

export const requiredScopeMetaKey = "workout/requiredScope";

export const toolScopes: Readonly<Record<string, WorkoutScope>> = Object.freeze({
    whoami: "workout:read",
    database_probe: "workout:write",
});

export function isWorkoutScope(value: unknown): value is WorkoutScope {
    return typeof value === "string" && (workoutScopes as readonly string[]).includes(value);
}

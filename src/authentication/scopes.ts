export const workoutScopes = Object.freeze(["workout:read", "workout:write"] as const);
export type WorkoutScope = typeof workoutScopes[number];

/** Only the two application scopes; any other token scope grants nothing. */
export function isWorkoutScope(value: unknown): value is WorkoutScope {
    return workoutScopes.some(scope => scope === value);
}

export function requireScope(granted: readonly string[], required: WorkoutScope): void {
    if (!granted.includes(required)) {
        throw new Error("Required application scope is unavailable.");
    }
}

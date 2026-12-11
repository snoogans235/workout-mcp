import assert from "node:assert/strict";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { after, before, describe, test } from "node:test";
import { callRaw } from "./support/client.js";
import { startOfflineIssuer, type OfflineIssuer } from "./support/issuer.js";
import { canBindLoopbackPort, startTarget, type Target } from "./support/target.js";

/** Non-loopback addresses of this machine that a 0.0.0.0 or :: listener would also accept. */
function getExternalAddresses(): string[] {
    return Object.values(networkInterfaces()).flat()
        .filter(address => address && !address.internal && !(address.family === "IPv6" && address.address.toLowerCase().startsWith("fe80")))
        .map(address => address!.address);
}

function tryConnect(host: string, port: number): Promise<"connected" | "refused"> {
    return new Promise(resolve => {
        const socket = connect({ host, port, timeout: 2000 });
        socket.once("connect", () => { socket.destroy(); resolve("connected"); });
        socket.once("timeout", () => { socket.destroy(); resolve("refused"); });
        socket.once("error", () => resolve("refused"));
    });
}

describe("loopback-only transport", () => {
    let issuer: OfflineIssuer;
    let target: Target;
    before(async () => { issuer = await startOfflineIssuer(); target = await startTarget(issuer); });
    after(async () => { await target?.stop(); await issuer?.close(); });

    test("the listener accepts loopback connections", async () => {
        assert.equal(await tryConnect("127.0.0.1", target.port), "connected");
    });

    test("the listener refuses connections on this machine's non-loopback addresses", async t => {
        const addresses = getExternalAddresses();
        if (addresses.length === 0) {
            t.skip("no non-loopback interface address is available to probe");
            return;
        }

        for (const address of addresses) {
            assert.equal(await tryConnect(address, target.port), "refused", `not reachable on ${address}`);
        }
    });

    for (const [description, headers] of [
        ["a non-local Host header", { host: "remote.example" }],
        ["a Host that only starts with 127.0.0.1", { host: "127.0.0.1.remote.example" }],
        ["a non-local Origin header", { origin: "https://remote.example" }],
        ["a null Origin", { origin: "null" }],
    ] as const) {
        test(`${description} is rejected with 403 before authentication`, async () => {
            const response = await callRaw(target, { body: {}, headers });

            assert.equal(response.status, 403);
            assert.equal(response.headers["www-authenticate"], undefined);
            assert.equal((response.json as { jsonrpc?: string }).jsonrpc, "2.0");
        });
    }
});

describe("shutdown on signals", () => {
    let issuer: OfflineIssuer;
    before(async () => { issuer = await startOfflineIssuer(); });
    after(async () => { await issuer?.close(); });

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
        test(`${signal} with an incomplete request in flight exits successfully and releases the port`, async () => {
            const target = await startTarget(issuer);
            const socket = connect(target.port, "127.0.0.1");
            socket.on("error", () => { /* Shutdown may reset the incomplete request. */ });
            try {
                await new Promise<void>(resolve => socket.once("connect", resolve));
                await new Promise<void>(resolve => socket.write(
                    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{", () => resolve()));

                const exit = await target.signal(signal);

                assert.deepEqual(exit, { code: 0, signal: null });
                assert.equal(await canBindLoopbackPort(target.port), true, "the port can be bound again");
            } finally {
                socket.destroy();
                await target.stop();
            }
        });
    }
});

import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

/**
 * A throwaway self-signed TLS certificate for the offline issuer. Generated in
 * memory with Node's crypto (no openssl binary), valid only for 127.0.0.1 and
 * localhost, and trusted only by the target process through NODE_EXTRA_CA_CERTS.
 */
export interface LoopbackCertificate {
    readonly certificatePem: string;
    readonly privateKey: KeyObject;
}

// Minimal DER encoding: enough for one X.509 v3 certificate.
function encodeLength(length: number): Buffer {
    if (length < 0x80) return Buffer.from([length]);
    const bytes: number[] = [];
    for (let value = length; value > 0; value >>= 8) bytes.unshift(value & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const element = (tag: number, ...content: Buffer[]) => {
    const body = Buffer.concat(content);
    return Buffer.concat([Buffer.from([tag]), encodeLength(body.length), body]);
};
const sequence = (...content: Buffer[]) => element(0x30, ...content);
const set = (...content: Buffer[]) => element(0x31, ...content);
const explicit = (tagNumber: number, ...content: Buffer[]) => element(0xa0 | tagNumber, ...content);
const octetString = (content: Buffer) => element(0x04, content);
const bitString = (content: Buffer) => element(0x03, Buffer.from([0]), content);
const utf8String = (value: string) => element(0x0c, Buffer.from(value, "utf8"));
const booleanTrue = () => element(0x01, Buffer.from([0xff]));

function integer(value: Buffer): Buffer {
    // Keep the serial positive.
    return element(0x02, value[0] & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function objectIdentifier(dotted: string): Buffer {
    const [first, second, ...rest] = dotted.split(".").map(Number);
    const bytes = [first * 40 + second];
    for (const arc of rest) {
        const encoded = [arc & 0x7f];
        for (let value = arc >> 7; value > 0; value >>= 7) encoded.unshift((value & 0x7f) | 0x80);
        bytes.push(...encoded);
    }
    return element(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Buffer {
    const iso = date.toISOString();
    const text = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
    return element(0x17, Buffer.from(text, "ascii"));
}

export function stubLoopbackCertificate(now = new Date()): LoopbackCertificate {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const ecdsaWithSha256 = sequence(objectIdentifier("1.2.840.10045.4.3.2"));
    const name = sequence(set(sequence(objectIdentifier("2.5.4.3"), utf8String("workout-mcp parity issuer"))));
    const subjectAltName = sequence(
        element(0x82, Buffer.from("localhost", "ascii")),
        element(0x87, Buffer.from([127, 0, 0, 1])),
    );
    const extensions = explicit(3, sequence(
        sequence(objectIdentifier("2.5.29.19"), booleanTrue(), octetString(sequence(booleanTrue()))),
        sequence(objectIdentifier("2.5.29.17"), octetString(subjectAltName)),
    ));
    const tbsCertificate = sequence(
        explicit(0, integer(Buffer.from([2]))),
        integer(randomBytes(16)),
        ecdsaWithSha256,
        name,
        sequence(utcTime(new Date(now.getTime() - 60 * 60 * 1000)), utcTime(new Date(now.getTime() + 24 * 60 * 60 * 1000))),
        name,
        publicKey.export({ type: "spki", format: "der" }),
        extensions,
    );
    const signature = sign("sha256", tbsCertificate, privateKey);
    const der = sequence(tbsCertificate, ecdsaWithSha256, bitString(signature));
    const lines = der.toString("base64").match(/.{1,64}/g) ?? [];
    return {
        certificatePem: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`,
        privateKey,
    };
}

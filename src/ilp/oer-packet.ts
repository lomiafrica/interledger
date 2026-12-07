import { createHash, createHmac } from "node:crypto";

export const ILP_TYPE_PREPARE = 12;
export const ILP_TYPE_FULFILL = 13;
export const ILP_TYPE_REJECT = 14;

export interface IlpPreparePacket {
  amount: bigint;
  expiresAt: Date;
  executionCondition: Buffer;
  destination: string;
  data: Buffer;
}

export interface IlpFulfillPacket {
  fulfillment: Buffer;
  data: Buffer;
}

export interface IlpRejectPacket {
  code: string;
  triggeredBy: string;
  message: string;
  data: Buffer;
}

function writeVarOctets(payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 128) {
    return Buffer.concat([Buffer.from([len]), payload]);
  }
  const lenHex = len.toString(16);
  const paddedHex = lenHex.length % 2 === 0 ? lenHex : `0${lenHex}`;
  const lenBytes = Buffer.from(paddedHex, "hex");
  return Buffer.concat([Buffer.from([0x80 | lenBytes.length]), lenBytes, payload]);
}

function readVarOctets(
  buf: Buffer,
  offset: number,
): { value: Buffer; nextOffset: number } {
  if (offset >= buf.length) {
    throw new Error("Unexpected EOF reading OER length prefix");
  }
  const first = buf[offset] ?? 0;
  if ((first & 0x80) === 0) {
    const end = offset + 1 + first;
    if (end > buf.length) {
      throw new Error("OER short-length octet string exceeds buffer");
    }
    return { value: buf.subarray(offset + 1, end), nextOffset: end };
  }
  const numLenBytes = first & 0x7f;
  if (numLenBytes === 0 || numLenBytes > 6 || offset + 1 + numLenBytes > buf.length) {
    throw new Error("Invalid OER long-length prefix");
  }
  let length = 0;
  for (let i = 0; i < numLenBytes; i += 1) {
    length = length * 256 + (buf[offset + 1 + i] ?? 0);
  }
  const start = offset + 1 + numLenBytes;
  const end = start + length;
  if (end > buf.length) {
    throw new Error("OER long-length octet string exceeds buffer");
  }
  return { value: buf.subarray(start, end), nextOffset: end };
}

function formatGeneralizedTime(date: Date): Buffer {
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  const ms = String(date.getUTCMilliseconds()).padStart(3, "0");
  return Buffer.from(`${yyyy}${mm}${dd}${hh}${mi}${ss}.${ms}Z`, "ascii");
}

function parseGeneralizedTime(raw: string): Date {
  const m =
    /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3}))?Z$/.exec(raw);
  if (!m) {
    throw new Error(`Invalid ILP GeneralizedTime: ${raw}`);
  }
  const ms = (m[7] ?? "0").padEnd(3, "0");
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${ms}Z`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Unparseable ILP GeneralizedTime: ${raw}`);
  }
  return parsed;
}

export function encodeIlpPrepare(packet: IlpPreparePacket): Buffer {
  if (packet.executionCondition.length !== 32) {
    throw new Error("ILP Prepare executionCondition must be 32 bytes");
  }
  const amountBuf = Buffer.alloc(8);
  amountBuf.writeBigUInt64BE(packet.amount, 0);
  const timeBuf = formatGeneralizedTime(packet.expiresAt);
  if (timeBuf.length !== 19) {
    throw new Error("ILP GeneralizedTime must encode to 19 ASCII bytes");
  }
  const destBuf = writeVarOctets(Buffer.from(packet.destination, "ascii"));
  const dataBuf = writeVarOctets(packet.data);
  const content = Buffer.concat([
    amountBuf,
    timeBuf,
    packet.executionCondition,
    destBuf,
    dataBuf,
  ]);
  return Buffer.concat([
    Buffer.from([ILP_TYPE_PREPARE]),
    writeVarOctets(content),
  ]);
}

export function decodeIlpPrepare(raw: Buffer): IlpPreparePacket {
  if (raw.length < 2 || raw[0] !== ILP_TYPE_PREPARE) {
    throw new Error("Buffer is not an ILP Prepare (0x0c) packet");
  }
  const { value: body } = readVarOctets(raw, 1);
  // Fixed header inside Prepare: 8-byte UInt64 + 19-byte GeneralizedTime (or 15-byte without ms) + 32-byte condition
  if (body.length < 8 + 15 + 32 + 2) {
    throw new Error("ILP Prepare packet body too short");
  }
  const amount = body.readBigUInt64BE(0);
  // GeneralizedTime in ILP v4 is fixed 19 bytes ("YYYYMMDDHHMMSS.sssZ") or 15 bytes ("YYYYMMDDHHMMSSZ")
  const zIndex = body.indexOf(0x5a, 8); // 'Z'
  if (zIndex === -1 || zIndex > 28) {
    throw new Error("Missing GeneralizedTime terminator Z in ILP Prepare");
  }
  const timeStr = body.subarray(8, zIndex + 1).toString("ascii");
  const expiresAt = parseGeneralizedTime(timeStr);
  const condStart = zIndex + 1;
  const condEnd = condStart + 32;
  if (condEnd > body.length) {
    throw new Error("Truncated executionCondition in ILP Prepare");
  }
  const executionCondition = Buffer.from(body.subarray(condStart, condEnd));
  const destRead = readVarOctets(body, condEnd);
  const dataRead = readVarOctets(body, destRead.nextOffset);
  return {
    amount,
    expiresAt,
    executionCondition,
    destination: destRead.value.toString("ascii"),
    data: Buffer.from(dataRead.value),
  };
}

export function encodeIlpFulfill(packet: IlpFulfillPacket): Buffer {
  if (packet.fulfillment.length !== 32) {
    throw new Error("ILP Fulfill fulfillment must be 32 bytes");
  }
  const content = Buffer.concat([
    packet.fulfillment,
    writeVarOctets(packet.data),
  ]);
  return Buffer.concat([
    Buffer.from([ILP_TYPE_FULFILL]),
    writeVarOctets(content),
  ]);
}

export function deserializeIlpFulfillOrReject(
  raw: Buffer,
):
  | { kind: "fulfill"; packet: IlpFulfillPacket }
  | { kind: "reject"; packet: IlpRejectPacket } {
  if (raw.length < 2) {
    throw new Error("Empty ILP response packet");
  }
  const ptype = raw[0];
  const { value: body } = readVarOctets(raw, 1);
  if (ptype === ILP_TYPE_FULFILL) {
    if (body.length < 33) {
      throw new Error("ILP Fulfill body too short");
    }
    const fulfillment = Buffer.from(body.subarray(0, 32));
    const dataRead = readVarOctets(body, 32);
    return {
      kind: "fulfill",
      packet: { fulfillment, data: Buffer.from(dataRead.value) },
    };
  }
  if (ptype === ILP_TYPE_REJECT) {
    if (body.length < 6) {
      throw new Error("ILP Reject body too short");
    }
    const code = body.subarray(0, 3).toString("ascii");
    const trig = readVarOctets(body, 3);
    const msg = readVarOctets(body, trig.nextOffset);
    const data = readVarOctets(body, msg.nextOffset);
    return {
      kind: "reject",
      packet: {
        code,
        triggeredBy: trig.value.toString("ascii"),
        message: msg.value.toString("utf8"),
        data: Buffer.from(data.value),
      },
    };
  }
  throw new Error(`Unsupported ILP response packet type: ${String(ptype)}`);
}

export function encodeIlpReject(packet: IlpRejectPacket): Buffer {
  const codeBuf = Buffer.from(packet.code.slice(0, 3).padEnd(3, "0"), "ascii");
  const content = Buffer.concat([
    codeBuf,
    writeVarOctets(Buffer.from(packet.triggeredBy, "ascii")),
    writeVarOctets(Buffer.from(packet.message, "utf8")),
    writeVarOctets(packet.data),
  ]);
  return Buffer.concat([
    Buffer.from([ILP_TYPE_REJECT]),
    writeVarOctets(content),
  ]);
}

export function deriveSandboxStreamCredentials(
  secretSeed: string,
  ilpPrefix: string,
  intentId: string,
): {
  ilpAddress: string;
  sharedSecretBase64Url: string;
  fulfillment: Buffer;
  executionCondition: Buffer;
} {
  const sharedSecret = createHmac("sha256", secretSeed)
    .update(`stream:${intentId}`)
    .digest();
  const fulfillment = createHmac("sha256", sharedSecret)
    .update(`fulfill:${intentId}`)
    .digest();
  const executionCondition = createHash("sha256").update(fulfillment).digest();
  return {
    ilpAddress: `${ilpPrefix}.${intentId}`,
    sharedSecretBase64Url: sharedSecret.toString("base64url"),
    fulfillment,
    executionCondition,
  };
}

/**
 * Computes the W3C / Interledger STREAM packet fulfillment per `ilp-protocol-stream`:
 *   fulfillmentKey = HMAC-SHA256(sharedSecret, "ilp_stream_fulfillment")
 *   fulfillment    = HMAC-SHA256(fulfillmentKey, preparePacketData)
 */
export function deriveStandardStreamPacketFulfillment(
  sharedSecretBase64Url: string,
  prepareData: Uint8Array,
): Buffer {
  const sharedSecret = Buffer.from(sharedSecretBase64Url, "base64url");
  const fulfillmentKey = createHmac("sha256", sharedSecret)
    .update("ilp_stream_fulfillment", "utf8")
    .digest();
  return createHmac("sha256", fulfillmentKey).update(prepareData).digest();
}

export function verifyPreimageMatchesCondition(
  preimage: Uint8Array,
  condition: Uint8Array,
): boolean {
  if (preimage.byteLength !== 32 || condition.byteLength !== 32) return false;
  const digest = createHash("sha256").update(preimage).digest();
  return digest.equals(Buffer.from(condition));
}


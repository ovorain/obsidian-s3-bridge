import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const textEncoder = new TextEncoder();

export function utf8(value: string): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(value);
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

export function hmacSha256(key: Uint8Array, data: string): Uint8Array {
  return hmac(sha256, key, utf8(data));
}

export function hex(bytes: Uint8Array): string {
  return bytesToHex(bytes);
}

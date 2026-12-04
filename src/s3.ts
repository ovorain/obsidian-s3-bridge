import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { hex, hmacSha256, sha256Hex, utf8 } from './crypto';

export interface ObjectStore {
  list(prefix: string): Promise<string[]>;
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, body: Uint8Array): Promise<void>;
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  prefix: string;
  forcePathStyle: boolean;
  allowHttp?: boolean;
}

export interface HttpRequest {
  url: string;
  method: 'GET' | 'PUT';
  headers: Record<string, string>;
  body?: ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: ArrayBuffer;
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export interface S3Request {
  method: HttpRequest['method'];
  /** An unencoded, prefix-relative key. Omit for bucket operations. */
  key?: string;
  query?: Readonly<Record<string, string>>;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array;
}

export interface S3StoreOptions {
  now?: () => Date;
  sleep?: (milliseconds: number) => Promise<void>;
}

interface S3Address {
  origin: string;
  host: string;
  basePath: string;
  objectPrefix: string;
}

const emptyBodyHash = sha256Hex(new Uint8Array());
const invalidKeyText = /[\p{Cc}\p{Cs}\\]/u;

function encodeComponent(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodePath(value: string): string {
  return value.split('/').map(encodeComponent).join('/');
}

function validateKeyText(value: string): void {
  if (typeof value !== 'string' || invalidKeyText.test(value) || value.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new Error('Invalid S3 object key or prefix: avoid dot segments, backslashes, and control characters');
  }
}

type RemoteAddressConfig = Pick<S3Config, 'endpoint' | 'region' | 'bucket' | 'prefix' | 'forcePathStyle' | 'allowHttp'>;

function prepareAddress(config: RemoteAddressConfig): S3Address {
  let endpoint: URL;
  try {
    if (typeof config.endpoint !== 'string' || !/^https?:\/\//i.test(config.endpoint.trim()) || /[?#\\\p{Cc}\p{Cs}]/u.test(config.endpoint)) throw new Error();
    endpoint = new URL(config.endpoint.trim());
    if (endpoint.username || endpoint.password) throw new Error();
  } catch {
    throw new Error('Invalid S3 endpoint: enter an HTTP(S) URL without credentials, a query, or a fragment');
  }
  if (endpoint.protocol !== 'https:' && config.allowHttp !== true) {
    throw new Error('S3 requires HTTPS unless you explicitly enable plain HTTP');
  }
  if (typeof config.bucket !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(config.bucket)) {
    throw new Error('Invalid S3 bucket: enter the bucket name without a path');
  }
  if (typeof config.region !== 'string' || !/^[a-z0-9-]+$/.test(config.region)) {
    throw new Error('Invalid S3 region: enter the service signing region');
  }
  validateKeyText(config.prefix);
  const prefix = config.prefix.replace(/^\/+|\/+$/g, '');
  let basePath: string;
  try {
    basePath = endpoint.pathname.replace(/\/+$/, '').split('/').map((segment) => encodeComponent(decodeURIComponent(segment))).join('/');
  } catch {
    throw new Error('Invalid S3 endpoint path encoding');
  }
  let host = endpoint.host;
  if (config.forcePathStyle) {
    basePath += `/${encodeComponent(config.bucket)}`;
  } else {
    if (endpoint.hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(endpoint.hostname) ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(config.bucket)) {
      throw new Error('Enable path-style addressing for this S3 endpoint or bucket name');
    }
    host = `${config.bucket}.${endpoint.host}`;
  }
  return { origin: `${endpoint.protocol}//${host}`, host, basePath, objectPrefix: prefix ? `${prefix}/` : '' };
}

/** Stable identifier for storing sync state for a remote. It excludes credentials. */
export function s3RemoteIdentity(config: RemoteAddressConfig): string {
  const { origin, basePath, objectPrefix } = prepareAddress(config);
  return sha256Hex(utf8(JSON.stringify([origin, basePath, objectPrefix, config.region, config.forcePathStyle])));
}

function validateCredentials(config: S3Config): void {
  if (typeof config.accessKeyId !== 'string' || !/^[a-zA-Z0-9_+=,.@-]+$/.test(config.accessKeyId)) {
    throw new Error('Invalid S3 access key ID');
  }
  if (typeof config.secretAccessKey !== 'string' || !config.secretAccessKey || /[\p{Cc}\p{Cs}]/u.test(config.secretAccessKey)) {
    throw new Error('Invalid S3 secret access key');
  }
  if (config.sessionToken !== undefined && (typeof config.sessionToken !== 'string' || !/^[\x21-\x7e]+$/.test(config.sessionToken))) {
    throw new Error('Invalid S3 session token: provide a token without whitespace or leave it unset');
  }
}

function canonicalQuery(query: S3Request['query']): string {
  const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  return Object.entries(query ?? {})
    .map(([key, value]) => [encodeComponent(key), encodeComponent(value)])
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => compare(leftKey, rightKey) || compare(leftValue, rightValue))
    .map(([key, value]) => `${key}=${value}`).join('&');
}

function requestHeaders(values: S3Request['headers']): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(values ?? {})) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[^\t\x20-\x7e]/.test(value)) {
      throw new Error('Invalid S3 request header');
    }
    const key = name.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(headers, key) || ['authorization', 'host', 'x-amz-date', 'x-amz-content-sha256', 'x-amz-security-token'].includes(key)) {
      throw new Error('Duplicate or reserved S3 request header');
    }
    headers[key] = value.trim().replace(/[\t ]+/g, ' ');
  }
  return headers;
}

function signRequest(config: S3Config, address: S3Address, request: S3Request, now: Date): HttpRequest {
  let path = address.basePath || '/';
  if (request.key !== undefined) {
    validateKeyText(request.key);
    if (!request.key) throw new Error('Invalid S3 object key: key cannot be empty');
    path = `${address.basePath}/${encodePath(address.objectPrefix + request.key)}`;
  }
  const query = canonicalQuery(request.query);
  const headers = requestHeaders(request.headers);
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const body = request.body;
  const payloadHash = body === undefined ? emptyBodyHash : sha256Hex(body);
  headers.host = address.host;
  headers['x-amz-date'] = date;
  headers['x-amz-content-sha256'] = payloadHash;
  if (config.sessionToken) headers['x-amz-security-token'] = config.sessionToken;
  const sortedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join('');
  const signedHeaderNames = sortedHeaderNames.join(';');
  const canonical = [request.method, path, query, canonicalHeaders, signedHeaderNames, payloadHash].join('\n');
  const scope = `${day}/${config.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256Hex(utf8(canonical))].join('\n');
  const dateKey = hmacSha256(utf8(`AWS4${config.secretAccessKey}`), day);
  const regionKey = hmacSha256(dateKey, config.region);
  const serviceKey = hmacSha256(regionKey, 's3');
  const signingKey = hmacSha256(serviceKey, 'aws4_request');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaderNames}, Signature=${hex(hmacSha256(signingKey, stringToSign))}`;
  const signed: HttpRequest = {
    method: request.method,
    url: `${address.origin}${path}${query ? `?${query}` : ''}`,
    headers,
  };
  if (body !== undefined) {
    signed.body = body.buffer instanceof ArrayBuffer && body.byteOffset === 0 && body.byteLength === body.buffer.byteLength
      ? body.buffer : Uint8Array.from(body).buffer;
  }
  return signed;
}

/** The returned host is part of the signature. S3ObjectStore removes it for the HTTP adapter. */
export function signS3Request(config: S3Config, request: S3Request, now = new Date()): HttpRequest {
  const address = prepareAddress(config);
  validateCredentials(config);
  return signRequest(config, address, request, now);
}

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: false,
  htmlEntities: true,
  processEntities: { enabled: true, allowedTags: ['Key', 'NextContinuationToken'] },
});
const xmlText = new TextDecoder('utf-8', { fatal: true });

type ListPage = { keys: string[]; nextToken?: string };

function own(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.prototype.hasOwnProperty.call(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}

function parseListPage(body: ArrayBuffer): ListPage {
  let rawToken: unknown;
  let keyCount: unknown;
  let truncated: boolean;
  let keys: string[];
  try {
    const xml = xmlText.decode(body);
    // The S3 response has no declarations of custom or external entities.
    if (xml.includes('<!DOCTYPE') || XMLValidator.validate(xml) !== true) throw new Error();
    const root = own(xmlParser.parse(xml), 'ListBucketResult');
    const truncationField = own(root, 'IsTruncated');
    if (typeof truncationField !== 'string' || !/^(true|false)$/.test(truncationField.trim())) throw new Error();
    truncated = truncationField.trim() === 'true';
    const encoding = own(root, 'EncodingType');
    if (encoding !== undefined && encoding !== 'url') throw new Error();
    const entries = own(root, 'Contents');
    const objects = Array.isArray(entries) ? entries : entries === undefined ? [] : [entries];
    keys = objects.map((object) => {
      const key = own(object, 'Key');
      if (typeof key !== 'string' || !key) throw new Error();
      return encoding === 'url' ? decodeURIComponent(key) : key;
    });
    keyCount = own(root, 'KeyCount');
    rawToken = own(root, 'NextContinuationToken');
  } catch {
    throw new Error('S3 ListObjectsV2 returned invalid XML. Check that the endpoint provides the S3 API.');
  }
  if (keyCount !== undefined && (typeof keyCount !== 'string' || keyCount.trim() !== String(keys.length))) {
    throw new Error('S3 ListObjectsV2 returned a key count that does not match the response.');
  }
  if (!truncated) return { keys };
  if (typeof rawToken !== 'string' || !rawToken) throw new Error('S3 ListObjectsV2 pagination response is missing a continuation token.');
  return { keys, nextToken: rawToken };
}

type Operation = 'ListObjectsV2' | 'GetObject' | 'PutObject';
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
const retryDelays = [250, 500];

function httpError(operation: Operation, status: number): Error {
  let advice = 'Check the endpoint and bucket configuration.';
  if (status === 401 || status === 403) advice = 'Check credentials, session token, bucket permissions, region, and device clock.';
  else if (status === 404) advice = 'Check the bucket name and addressing style.';
  else if (status >= 300 && status < 400) advice = 'Use the endpoint for the bucket’s region and check the addressing style.';
  else if (transientStatuses.has(status)) advice = 'The service may be unavailable or throttling requests. Try again later.';
  else if (status === 400) advice = 'Check the endpoint, signing region, bucket, and device clock.';
  return new Error(`S3 ${operation} failed (HTTP ${status}). ${advice}`);
}

export class S3ObjectStore implements ObjectStore {
  private readonly config: S3Config;
  private readonly address: S3Address;
  private readonly now: () => Date;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(config: S3Config, private readonly transport: HttpTransport, options: S3StoreOptions = {}) {
    this.config = { ...config };
    this.address = prepareAddress(this.config);
    validateCredentials(this.config);
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  async list(prefix: string): Promise<string[]> {
    validateKeyText(prefix);
    const fullPrefix = this.address.objectPrefix + prefix;
    const keys = new Set<string>();
    const seenTokens = new Set<string>();
    let token: string | undefined;
    do {
      const query: Record<string, string> = { 'list-type': '2', 'encoding-type': 'url', prefix: fullPrefix };
      if (token !== undefined) query['continuation-token'] = token;
      const response = await this.send('ListObjectsV2', { method: 'GET', query });
      const page = parseListPage(response.body);
      for (const key of page.keys) {
        if (!key.startsWith(fullPrefix)) throw new Error('S3 ListObjectsV2 returned an object outside the requested prefix.');
        keys.add(key.slice(this.address.objectPrefix.length));
      }
      token = page.nextToken;
      if (token !== undefined) {
        if (seenTokens.has(token)) throw new Error('S3 ListObjectsV2 pagination returned a repeated continuation token.');
        seenTokens.add(token);
      }
    } while (token !== undefined);
    return [...keys];
  }

  async get(key: string): Promise<Uint8Array | null> {
    const response = await this.send('GetObject', { method: 'GET', key });
    return response.status === 404 ? null : new Uint8Array(response.body);
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    await this.send('PutObject', { method: 'PUT', key, body: Uint8Array.from(body) });
  }

  private async send(operation: Operation, request: S3Request): Promise<HttpResponse> {
    for (let attempt = 0; ; attempt++) {
      const signed = signRequest(this.config, this.address, request, this.now());
      delete signed.headers.host;
      let response: HttpResponse | undefined;
      try {
        response = await this.transport(signed);
      } catch {
        // A transport/library error can contain request headers or credentials.
      }
      if (response && Number.isInteger(response.status) && response.status >= 100 && response.status <= 599) {
        const { status } = response;
        if ((status >= 200 && status < 300) || (operation === 'GetObject' && status === 404)) return response;
        if (!transientStatuses.has(status) || attempt >= retryDelays.length) throw httpError(operation, status);
      } else if (attempt >= retryDelays.length) {
        throw new Error(`S3 ${operation} failed after repeated network errors. Check the endpoint, connectivity, and TLS certificate.`);
      }
      await this.sleep(retryDelays[attempt]);
    }
  }
}

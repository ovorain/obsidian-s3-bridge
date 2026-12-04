import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  S3ObjectStore, s3RemoteIdentity, signS3Request,
  type HttpRequest, type HttpResponse, type S3Config,
} from '../src/s3';

const fixtureDate = new Date('2013-05-24T00:00:00.000Z');
const fixtureConfig: S3Config = {
  endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'examplebucket',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  prefix: '', forcePathStyle: false,
};
const config: S3Config = {
  ...fixtureConfig, endpoint: 'https://s3.test:9443/gateway/私有', bucket: 'sync-bucket', prefix: '共享/vault +',
  accessKeyId: 'access-key-sensitive', secretAccessKey: 'secret-key-sensitive',
  sessionToken: 'session-token-sensitive/+=', forcePathStyle: true,
};
const options = { now: () => fixtureDate, sleep: () => Promise.resolve() };
const response = (status: number, body: string | ArrayBuffer = ''): HttpResponse => ({
  status, headers: {}, body: typeof body === 'string' ? new TextEncoder().encode(body).buffer : body,
});

describe('S3 SigV4', () => {
  it('matches the published AWS GET Object with Range fixture', () => {
    // AWS S3 User Guide, signature calculations for the Authorization header, GET Object example.
    const signed = signS3Request(fixtureConfig, { method: 'GET', key: 'test.txt', headers: { Range: 'bytes=0-9' } }, fixtureDate);
    expect(signed.url).toBe('https://examplebucket.s3.amazonaws.com/test.txt');
    expect(signed.headers.host).toBe('examplebucket.s3.amazonaws.com');
    expect(signed.headers['x-amz-date']).toBe('20130524T000000Z');
    expect(signed.headers.authorization).toMatch(/SignedHeaders=host;range;x-amz-content-sha256;x-amz-date/);
    expect(signed.headers.authorization).toMatch(/Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  });

  it('encodes paths and queries exactly, preserves slashes, signs the session token, and hashes exact bytes', () => {
    const backing = Uint8Array.of(44, 0, 255, 17, 98);
    const body = backing.subarray(1, 4);
    const signed = signS3Request(config, {
      method: 'PUT', key: "笔记//v1 a!#%.bin", body,
      query: { 'x y': '+/=', 'z(': 'é' },
    }, fixtureDate);
    expect(signed.url).toBe('https://s3.test:9443/gateway/%E7%A7%81%E6%9C%89/sync-bucket/%E5%85%B1%E4%BA%AB/vault%20%2B/%E7%AC%94%E8%AE%B0//v1%20a%21%23%25.bin?x%20y=%2B%2F%3D&z%28=%C3%A9');
    expect(signed.headers.host).toBe('s3.test:9443');
    expect(signed.headers['x-amz-security-token']).toBe(config.sessionToken);
    expect(signed.headers.authorization).toContain('x-amz-security-token');
    expect(signed.headers['x-amz-content-sha256']).toBe(createHash('sha256').update(body).digest('hex'));
    expect(signed.body).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(signed.body!)).toEqual(body);
  });

  it('normalizes the remote identity independently of credentials', () => {
    const canonical = s3RemoteIdentity(config);
    const rotated = { ...config, accessKeyId: 'other-key', secretAccessKey: 'other-secret', sessionToken: undefined };
    expect(s3RemoteIdentity({ ...rotated, endpoint: 'https://S3.Test:9443/gateway/%E7%A7%81%E6%9C%89/', prefix: '/共享/vault +//' })).toBe(canonical);
    expect(s3RemoteIdentity({ ...config, prefix: 'another' })).not.toBe(canonical);
    expect(s3RemoteIdentity({ ...config, region: 'us-west-2' })).not.toBe(canonical);
  });

  it('enforces HTTPS by default, rejects unsafe URL components, and allows explicit local HTTP', () => {
    const request = { method: 'GET', key: 'x' } as const;
    const local = { ...config, endpoint: 'http://127.0.0.1:9000' };
    expect(() => signS3Request(local, request)).toThrow(/HTTPS/i);
    expect(signS3Request({ ...local, allowHttp: true }, request).url).toMatch(/^http:\/\/127\.0\.0\.1:9000\//);
    expect(() => signS3Request({ ...local, allowHttp: true, forcePathStyle: false }, request)).toThrow(/path.style/i);
    expect(() => signS3Request({ ...config, endpoint: 'https://user:secret@s3.test?unexpected' }, request)).toThrow(/endpoint/i);
    expect(() => signS3Request(config, { method: 'GET', key: 'one/../two' })).toThrow(/key/i);
  });
});

describe('S3 object store', () => {
  it('lists pages under the configured prefix and passes the opaque token back unchanged', async () => {
    const transport = vi.fn<(request: HttpRequest) => Promise<HttpResponse>>()
      .mockResolvedValueOnce(response(200, '<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><EncodingType>url</EncodingType><IsTruncated>true</IsTruncated><Contents><Key>%E5%85%B1%E4%BA%AB%2Fvault%20%2B%2Fv1%2F%E7%AC%94%E8%AE%B0%2B.txt</Key></Contents><NextContinuationToken>+a/&amp;=%20</NextContinuationToken></ListBucketResult>'))
      .mockResolvedValueOnce(response(200, '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>共享/vault +/v1/001&amp;x.txt</Key></Contents></ListBucketResult>'));
    const store = new S3ObjectStore(config, transport, options);
    await expect(store.list('v1/')).resolves.toEqual(['v1/笔记+.txt', 'v1/001&x.txt']);
    const first = transport.mock.calls[0][0];
    const next = transport.mock.calls[1][0];
    expect(first.url).toMatch(/\?encoding-type=url&list-type=2&prefix=%E5%85%B1%E4%BA%AB%2Fvault%20%2B%2Fv1%2F$/);
    expect(next.url).toContain('continuation-token=%2Ba%2F%26%3D%2520&');
    expect(first.headers).not.toHaveProperty('host');
    expect(first.headers.authorization).toContain('SignedHeaders=host;');
    expect(first.headers['x-amz-security-token']).toBe(config.sessionToken);
  });

  it('keeps key and token text intact when a compatible server does not encode it', async () => {
    const list = (xml: string) => new S3ObjectStore({ ...config, prefix: '' }, async () => response(200, xml), options).list('');
    await expect(list('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key> 001&#x2F;x&#38;y </Key></Contents></ListBucketResult>')).resolves.toEqual([' 001/x&y ']);
    await expect(list('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>')).resolves.toEqual([]);
  });

  it('reports invalid XML and broken pagination without leaking the response', async () => {
    const list = (xml: string) => new S3ObjectStore(config, async () => response(200, xml), options).list('');
    await expect(list('<ListBucketResult><Contents><Key>secret-key-sensitive</Contents>')).rejects.toThrow(/^S3 ListObjectsV2 returned invalid XML/);
    await expect(list('<!DOCTYPE root [<!ENTITY x SYSTEM "file:///secret">]><ListBucketResult/>')).rejects.toThrow(/invalid XML/i);
    await expect(list('<ListBucketResult><KeyCount>2</KeyCount><IsTruncated>false</IsTruncated><Contents><Key>共享/vault +/x.md</Key></Contents></ListBucketResult>')).rejects.toThrow(/key count/i);
    await expect(list('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>outside-prefix/x.md</Key></Contents></ListBucketResult>')).rejects.toThrow(/prefix/i);
    await expect(list('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>')).rejects.toThrow(/pagination/i);
    await expect(list('<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>last</NextContinuationToken></ListBucketResult>')).rejects.toThrow(/pagination/i);
  });

  it('returns null for missing reads and surfaces forbidden reads with actionable redacted errors', async () => {
    const transport = vi.fn<(request: HttpRequest) => Promise<HttpResponse>>()
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(response(403, `<Error><Message>${config.accessKeyId} ${config.secretAccessKey} ${config.sessionToken}</Message></Error>`));
    const store = new S3ObjectStore(config, transport, options);
    await expect(store.get('missing')).resolves.toBeNull();
    const error = await store.get('private-key-name').catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/GetObject.*403.*permissions/i);
    for (const value of [config.accessKeyId, config.secretAccessKey, config.sessionToken, config.endpoint, 'private-key-name']) {
      expect(String(error)).not.toContain(value);
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('reads and uploads raw bytes with bounded retry for transient responses and network errors', async () => {
    const sleep = vi.fn(async (_milliseconds: number) => undefined);
    const bytes = Uint8Array.of(7, 0, 255, 1);
    const transport = vi.fn<(request: HttpRequest) => Promise<HttpResponse>>()
      .mockRejectedValueOnce(new Error('request with secret-key-sensitive'))
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(200))
      .mockResolvedValueOnce(response(200, bytes.buffer));
    const store = new S3ObjectStore(config, transport, { ...options, sleep });
    await store.put('v1/blob', bytes.subarray(1));
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls[0][0]).toBeGreaterThan(0);
    expect(sleep.mock.calls[1][0]).toBeGreaterThan(sleep.mock.calls[0][0]);
    expect(transport.mock.calls.slice(0, 3).map(([request]) => request.method)).toEqual(['PUT', 'PUT', 'PUT']);
    expect(new Uint8Array(transport.mock.calls[2][0].body!)).toEqual(bytes.subarray(1));
    await expect(store.get('v1/blob')).resolves.toEqual(bytes);

    transport.mockReset().mockRejectedValue(new Error('secret-key-sensitive'));
    const error = await store.get('v1/blob').catch((value: unknown) => value);
    expect(String(error)).toMatch(/GetObject.*network.*endpoint/i);
    expect(String(error)).not.toContain(config.secretAccessKey);
    expect(transport).toHaveBeenCalledTimes(3);
  });
});

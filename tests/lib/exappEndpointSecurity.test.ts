import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertAllowedEndpoint,
  EndpointNotAllowedError,
  type EndpointPolicy,
  isLocalOrPrivateHost,
} from '../../src/lib/exapp/endpointSecurity.js';
import { parseInvokableHostnames } from '../../src/lib/exapp/invokableHostnames.js';

const denyAll: EndpointPolicy = { allowPrivateEndpoints: false, allowlist: [], invokableHostnames: [] };
const publicAny: EndpointPolicy = { ...denyAll, invokableHostnames: parseInvokableHostnames('["*"]') };

function rejectCode(rawUrl: string, policy: EndpointPolicy): string {
  try {
    assertAllowedEndpoint(rawUrl, policy);
  } catch (err) {
    assert.ok(err instanceof EndpointNotAllowedError);
    return err.code;
  }
  assert.fail(`expected rejection: ${rawUrl}`);
}

test('isLocalOrPrivateHost classifies local/private', () => {
  for (const h of ['localhost', 'foo.localhost', 'host.docker.internal', '127.0.0.1', '10.1.2.3', '192.168.0.5', '172.16.9.9', '169.254.1.1', '::1', 'echo']) {
    assert.equal(isLocalOrPrivateHost(h), true, h);
  }
  for (const h of ['example.com', '8.8.8.8', 'api.example.co.jp', '172.32.0.1']) {
    assert.equal(isLocalOrPrivateHost(h), false, h);
  }
});

test('isLocalOrPrivateHost treats trailing dot and IPv4-mapped IPv6 as local', () => {
  for (const h of ['localhost.', 'LOCALHOST', '[::1]', '::ffff:7f00:1', '[::ffff:7f00:1]']) {
    assert.equal(isLocalOrPrivateHost(h), true, h);
  }
});

test('public endpoint is rejected when invokable hostnames are empty (default)', () => {
  assert.equal(rejectCode('https://api.example.com/requests', denyAll), 'EXAPP_ENDPOINT_NOT_INVOKABLE');
});

test('public https endpoint is allowed with "*"', () => {
  const url = assertAllowedEndpoint('https://api.example.com/requests', publicAny);
  assert.equal(url.hostname, 'api.example.com');
});

test('public https endpoint is allowed only when the hostname matches', () => {
  const policy = { ...denyAll, invokableHostnames: parseInvokableHostnames('["api.example.com"]') };
  assert.ok(assertAllowedEndpoint('https://api.example.com:8443/requests', policy)); // ポートでは絞らない
  assert.equal(rejectCode('https://other.example.com/requests', policy), 'EXAPP_ENDPOINT_NOT_INVOKABLE');
});

test('public http endpoint is rejected even with "*"', () => {
  assert.equal(rejectCode('http://api.example.com/requests', publicAny), 'EXAPP_ENDPOINT_HTTPS_REQUIRED');
});

test('credentials or fragment in URL are rejected', () => {
  assert.equal(rejectCode('https://user:pass@api.example.com/x', publicAny), 'EXAPP_ENDPOINT_INVALID');
  assert.equal(rejectCode('https://user@api.example.com/x', publicAny), 'EXAPP_ENDPOINT_INVALID');
  assert.equal(rejectCode('https://api.example.com/x#frag', publicAny), 'EXAPP_ENDPOINT_INVALID');
  assert.equal(rejectCode('https://api.example.com/x#', publicAny), 'EXAPP_ENDPOINT_INVALID');
});

test('private endpoint blocked by default', () => {
  assert.equal(rejectCode('http://localhost:8080/x', denyAll), 'EXAPP_ENDPOINT_PRIVATE_BLOCKED');
});

test('private endpoint is not opened by public "*"', () => {
  assert.equal(rejectCode('https://localhost/x', publicAny), 'EXAPP_ENDPOINT_PRIVATE_BLOCKED');
  assert.equal(rejectCode('https://localhost./x', publicAny), 'EXAPP_ENDPOINT_PRIVATE_BLOCKED');
  assert.equal(rejectCode('https://[::ffff:127.0.0.1]/x', publicAny), 'EXAPP_ENDPOINT_PRIVATE_BLOCKED');
});

test('private endpoint allowed when opt-in + allowlist matches host', () => {
  const policy = { ...denyAll, allowPrivateEndpoints: true, allowlist: ['localhost', 'echo-app'] };
  assert.ok(assertAllowedEndpoint('http://localhost:8080/x', policy));
  assert.ok(assertAllowedEndpoint('http://echo-app:3000/run', policy));
});

test('private endpoint blocked when opt-in but host not in allowlist', () => {
  const policy = { ...denyAll, allowPrivateEndpoints: true, allowlist: ['localhost'] };
  assert.equal(rejectCode('http://192.168.0.9/x', policy), 'EXAPP_ENDPOINT_PRIVATE_NOT_ALLOWED');
});

test('CIDR allowlist matches IPv4', () => {
  const policy = { ...denyAll, allowPrivateEndpoints: true, allowlist: ['192.168.0.0/24'] };
  assert.ok(assertAllowedEndpoint('http://192.168.0.42/x', policy));
  assert.throws(() => assertAllowedEndpoint('http://192.168.1.42/x', policy), EndpointNotAllowedError);
});

test('non-http protocol rejected', () => {
  assert.equal(rejectCode('file:///etc/passwd', publicAny), 'EXAPP_ENDPOINT_INVALID');
  assert.equal(rejectCode('ftp://example.com/x', publicAny), 'EXAPP_ENDPOINT_INVALID');
});

test('invalid URL rejected', () => {
  assert.equal(rejectCode('not a url', publicAny), 'EXAPP_ENDPOINT_INVALID');
});

test('rejection error carries only the reason code and host, never the full URL', () => {
  const secret = 'SECRET-QUERY-VALUE';
  for (const raw of [
    `https://api.example.com/path?key=${secret}`,
    `http://api.example.com/path?key=${secret}`,
    `https://user:${secret}@api.example.com/path`,
    `https://api.example.com/path#${secret}`,
    `http://localhost/path?key=${secret}`,
    `not a url ${secret}`,
  ]) {
    try {
      assertAllowedEndpoint(raw, denyAll);
      assert.fail('expected rejection');
    } catch (err) {
      assert.ok(err instanceof EndpointNotAllowedError);
      const text = `${err.message} ${JSON.stringify(err)} ${err.invokeMessage}`;
      assert.doesNotMatch(text, new RegExp(secret), raw);
      assert.doesNotMatch(text, /\/path/, raw);
    }
  }
});

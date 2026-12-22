/**
 * Network filtering helpers for Gondolin VMs.
 *
 * The destination IP policy (shared with host-side fetches), the factory for
 * Gondolin's httpHooks option that gates outbound HTTP from the sandbox, and
 * the factory for its credential-injecting SSH egress proxy.
 */

import { generateKeyPair } from "node:crypto";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { BlockList, isIP, isIPv6 } from "node:net";
import { promisify } from "node:util";

import type { CreateHttpHooksOptions, HttpIpAllowInfo, VMOptions } from "@earendil-works/gondolin";
import { Agent, buildConnector, fetch as undiciFetch, type Dispatcher } from "undici";

import type { Logger } from "../../app/logging.js";
import { NetworkBoundaryService } from "../network-boundary-service.js";
import { getRedirectTarget } from "../network-boundary.js";
import { resolveLocalArtifactFilePath } from "../tools/url-utils.js";

// ── Destination IP policy ──────────────────────────────────────────────────

/** Refused by the destination IP policy before any connection was made. */
export class BlockedAddressError extends Error {
  constructor(hostname: string) {
    super(`Access to ${hostname} refused: it is an internal or blocked address.`);
    this.name = "BlockedAddressError";
  }
}

/**
 * The createHttpHooks options deciding which IPs may be connected to, for the VM
 * and for host-side fetches alike: gondolin's own internal ranges (loopback,
 * RFC-1918, link-local, CGNAT, ...) plus the configured blockedCidrs.
 */
function destinationIpPolicy(blockedCidrs: string[]): Pick<CreateHttpHooksOptions, "blockInternalRanges" | "isIpAllowed"> {
  const blockList = new BlockList();
  for (const cidr of blockedCidrs) {
    const [, address, prefixLength] = /^([^/]+)\/(\d+)$/u.exec(cidr) ?? [];
    try {
      blockList.addSubnet(address, Number(prefixLength), isIPv6(address) ? "ipv6" : "ipv4");
    } catch (error) {
      throw new Error(`Invalid agent.tools.gondolin.blockedCidrs entry: ${JSON.stringify(cidr)}`, { cause: error });
    }
  }
  return {
    blockInternalRanges: true,
    isIpAllowed: ({ ip, family }) => !blockList.check(ip, family === 6 ? "ipv6" : "ipv4"),
  };
}

/**
 * Dispatcher for host-side fetches of URLs the agent (so any chat user) chose.
 * Applies the VM's destination IP policy to the addresses actually connected to,
 * so redirects and DNS records changing between check and use cannot get around it.
 * Fails the fetch with a BlockedAddressError as `cause`. Use it with undici's own fetch:
 * Node's global one rejects dispatchers of another undici major.
 */
export function createGuardedDispatcher(blockedCidrs: string[] = []): Dispatcher {
  const policy = destinationIpPolicy(blockedCidrs);

  const resolveAllowed = async (
    target: Pick<HttpIpAllowInfo, "hostname" | "port" | "protocol">,
    options: LookupOptions = {},
  ): Promise<LookupAddress[]> => {
    const { createHttpHooks } = await import("@earendil-works/gondolin");
    const { httpHooks } = createHttpHooks(policy);
    const allowed: LookupAddress[] = [];
    for (const entry of await lookup(target.hostname, { ...options, all: true })) {
      if (await httpHooks.isIpAllowed!({ ...target, ip: entry.address, family: entry.family === 6 ? 6 : 4 })) {
        allowed.push(entry);
      }
    }
    if (allowed.length === 0) throw new BlockedAddressError(target.hostname);
    return allowed;
  };

  return new Agent({
    connect: (options, callback) => {
      const protocol = options.protocol === "https:" ? "https" : "http";
      const target = { hostname: options.hostname, protocol, port: Number(options.port) || (protocol === "https" ? 443 : 80) } as const;
      const connect = buildConnector({
        lookup: (_hostname, lookupOptions, done) => {
          resolveAllowed(target, lookupOptions).then(
            (allowed) => lookupOptions.all ? done(null, allowed) : done(null, allowed[0].address, allowed[0].family),
            (error: NodeJS.ErrnoException) => done(error, ""),
          );
        },
      });
      if (!isIP(target.hostname)) {
        connect(options, callback);
        return;
      }
      // Sockets skip the lookup for IP literals.
      resolveAllowed(target).then(
        () => connect(options, callback),
        (error: Error) => callback(error, null),
      );
    },
  });
}

// ── HTTP hooks factory ─────────────────────────────────────────────────────

export type VmNetworkFetch = NonNullable<VMOptions["fetch"]>;
type VmNetworkFetchInput = Parameters<VmNetworkFetch>[0];

export interface VmSecretDefinition {
  hosts: string[];
  value: string;
}

export interface CreateVmHttpHooksOptions {
  arc: string;
  blockedCidrs: string[];
  /** tools.artifacts: requests to its host are answered from `path`, never from the network. */
  artifacts?: { url: string; path: string };
  autoApproveRegexes?: RegExp[];
  secrets?: Record<string, VmSecretDefinition>;
  logger?: Logger;
  fetchImpl?: VmNetworkFetch;
}

export interface VmHttpHooksResult {
  httpHooks: NonNullable<VMOptions["httpHooks"]>;
  env: Record<string, string>;
  fetch: VmNetworkFetch;
}

const networkBoundary = new NetworkBoundaryService();

/**
 * Build the `httpHooks` option for Gondolin's VM constructor.
 *
 * Dynamically imports `createHttpHooks` from Gondolin so callers don't need
 * a static dependency on the package at import time.
 */
export async function createVmHttpHooks(opts: CreateVmHttpHooksOptions): Promise<VmHttpHooksResult> {
  const { createHttpHooks } = await import("@earendil-works/gondolin");

  const isRequestAllowed = async (url: string) =>
    await networkBoundary.isRequestAllowed(
      {
        arc: opts.arc,
        autoApproveRegexes: opts.autoApproveRegexes,
      },
      url,
    );
  // Canonical form (lowercase host, no default port), as gondolin's request URLs are.
  const artifacts = opts.artifacts && { ...opts.artifacts, url: new URL(opts.artifacts.url).href };
  const artifactsHostname = artifacts ? new URL(artifacts.url).hostname : undefined;
  const allowedHosts = opts.secrets && Object.keys(opts.secrets).length > 0
    // Without this, Gondolin derives the global host allowlist from secret.hosts,
    // which would accidentally block unrelated outbound HTTP whenever any
    // secret-backed env var is configured.
    ? ["*"]
    : undefined;

  const { httpHooks, env = {} } = createHttpHooks({
    allowedHosts,
    secrets: opts.secrets,
    ...destinationIpPolicy(opts.blockedCidrs),
    // Gondolin runs this before any policy, DNS or IP check, for plain HTTP and
    // WebSocket upgrades alike. The artifacts host often resolves to loopback
    // (m.or.cz -> 127.0.1.1), where anything else it serves to local clients only
    // (e.g. Apache's `Require local` /server-status) must stay out of reach; it
    // also gets no exemption from the internal-range block below.
    onRequest: artifacts && artifactsHostname !== undefined
      ? async (request) => {
        if (new URL(request.url).hostname !== artifactsHostname) return undefined;
        if (!(await isRequestAllowed(request.url))) {
          return new Response("Forbidden", { status: 403, statusText: "Forbidden" });
        }
        return await serveLocalArtifact(request, artifacts);
      }
      : undefined,
    isRequestAllowed: async (request) => await isRequestAllowed(request.url),
  });

  const fetchImpl = opts.fetchImpl ?? (undiciFetch as VmNetworkFetch);
  // Gondolin pins connections to the addresses it checked only in its own default fetch.
  const dispatcher = createGuardedDispatcher(opts.blockedCidrs);
  const trustAwareFetch: VmNetworkFetch = async (input, init) => {
    const hostFetchInit = stripGuestHandledHeaders(await bufferStreamingRequestBody(init));
    const requestUrl = getFetchInputUrl(input);
    let response: Awaited<ReturnType<VmNetworkFetch>>;
    try {
      response = await fetchImpl(input, { ...hostFetchInit, dispatcher });
    } catch (err) {
      let safeUrl = requestUrl;
      try {
        const parsed = new URL(requestUrl);
        safeUrl = `${parsed.origin}${parsed.pathname}`;
      } catch {
        // best effort only; keep the original fetch error
      }
      const method = hostFetchInit?.method ?? (
        typeof input === "object" && input !== null && "method" in input && typeof input.method === "string"
          ? input.method
          : "GET"
      );
      opts.logger?.warn(
        `Gondolin host fetch failed ${method.toUpperCase()} ${safeUrl}`,
        err,
        err instanceof Error ? err.cause : undefined,
      );
      throw err;
    }
    const redirectTarget = getRedirectTarget(response, requestUrl);
    if (redirectTarget) {
      await networkBoundary.recordRedirect(
        { arc: opts.arc },
        {
          fromUrl: requestUrl,
          rawUrl: redirectTarget,
        },
      );
    }
    return response;
  };

  return { httpHooks, env, fetch: trustAwareFetch };
}

// ── SSH egress factory ─────────────────────────────────────────────────────

export interface VmSshHostDefinition {
  username: string;
  privateKey: string;
  /** Pinned upstream host public keys (wire blobs). */
  hostKeys: Buffer[];
}

export interface CreateVmSshEgressOptions {
  arc: string;
  /** Keyed by canonical SSH target: "host", or "host:port" for non-default ports. */
  hosts: Record<string, VmSshHostDefinition>;
  logger?: Logger;
}

export interface VmSshEgress {
  ssh: NonNullable<VMOptions["ssh"]>;
  /** Guest path → content of the OpenSSH client config the guest needs to talk to the proxy. */
  guestFiles: Record<string, string>;
}

/**
 * Build the `ssh` option for Gondolin's VM constructor, or undefined when the
 * arc has no SSH hosts (leaving all SSH egress blocked).
 *
 * Gondolin terminates the guest's SSH connection on the host and re-issues each
 * exec request upstream using the host-held private key, so the guest gets
 * authenticated access without ever holding a credential it could leak.
 */
export async function createVmSshEgress(opts: CreateVmSshEgressOptions): Promise<VmSshEgress | undefined> {
  const targets = Object.keys(opts.hosts);
  if (targets.length === 0) return undefined;

  const proxyHostKey = await getSshProxyHostKey();
  const formatTarget = (hostname: string, port: number) => (port === 22 ? hostname : `${hostname}:${port}`);

  return {
    guestFiles: {
      // Every SSH server the guest can reach is the proxy, so its key is trusted for all hosts.
      "/etc/ssh/ssh_known_hosts": `* ${proxyHostKey.publicKey}\n`,
      // OpenSSH 10+ warns on every connection that the key exchange is not post-quantum and
      // that "the server may need to be upgraded". The server it is judging is the proxy, over
      // a hop that never leaves this machine; left in, the agent relays it as a finding about
      // the real upstream host.
      "/etc/ssh/ssh_config.d/muaddib-ssh-proxy.conf": "IgnoreUnknown WarnWeakCrypto\nWarnWeakCrypto no\n",
    },
    ssh: {
      allowedHosts: targets,
      credentials: Object.fromEntries(
        Object.entries(opts.hosts).map(([target, { username, privateKey }]) => [target, { username, privateKey }]),
      ),
      hostKey: proxyHostKey.privateKey,
      hostVerifier: (hostname, key, port) => {
        const pinned = opts.hosts[formatTarget(hostname.toLowerCase(), port)]?.hostKeys ?? [];
        const trusted = pinned.some((hostKey) => hostKey.equals(key));
        if (!trusted) {
          opts.logger?.warn(
            `Gondolin VM [${opts.arc}] ssh host key mismatch for ${hostname}:${port}: ` +
              `server presented ${readSshKeyType(key)} ${key.toString("base64")}, which is not in the configured hostKeys`,
          );
        }
        return trusted;
      },
      execPolicy: (request) => {
        // Quoted: the command is sandbox-controlled and may carry newlines or terminal escapes.
        opts.logger?.info(
          `Gondolin VM [${opts.arc}] ssh exec ${request.hostname}:${request.port}: ${JSON.stringify(request.command)}`,
        );
        return { allow: true };
      },
    },
  };
}

function encodeSshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

/** Key type name leading an SSH public key wire blob (best effort, for diagnostics). */
function readSshKeyType(blob: Buffer): string {
  return blob.length >= 4 ? blob.subarray(4, 4 + blob.readUInt32BE(0)).toString("latin1") : "unknown";
}

interface SshProxyHostKey {
  /** PKCS#1 PEM. */
  privateKey: string;
  /** OpenSSH "<type> <base64>" form. */
  publicKey: string;
}

let sshProxyHostKey: Promise<SshProxyHostKey> | undefined;

/**
 * Guest-facing host key of the SSH proxy, generated once per process.
 *
 * Left to itself Gondolin mints a throwaway key per VM that the guest has no way
 * to verify, so every `ssh` would fail strict host key checking. We supply the
 * key ourselves so its public half can be installed in the guest's known_hosts.
 * RSA in PKCS#1 PEM is the one format both node can export and ssh2 can load.
 */
function getSshProxyHostKey(): Promise<SshProxyHostKey> {
  sshProxyHostKey ??= promisify(generateKeyPair)("rsa", { modulusLength: 3072 }).then(({ publicKey, privateKey }) => {
    const { e, n } = publicKey.export({ format: "jwk" });
    // SSH mpints are signed: prefix a zero byte when the top bit is set.
    const mpint = (base64url: string) => {
      const bytes = Buffer.from(base64url, "base64url");
      return encodeSshString((bytes[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.alloc(1), bytes]) : bytes);
    };
    const blob = Buffer.concat([encodeSshString(Buffer.from("ssh-rsa")), mpint(e!), mpint(n!)]);
    return {
      privateKey: privateKey.export({ format: "pem", type: "pkcs1" }) as string,
      publicKey: `ssh-rsa ${blob.toString("base64")}`,
    };
  });
  return sshProxyHostKey;
}

const MAX_BUFFERED_STREAMING_REQUEST_BODY_BYTES = 64 * 1024 * 1024;

type VmNetworkFetchInit = Parameters<VmNetworkFetch>[1];
type VmNetworkFetchInitWithBody = NonNullable<VmNetworkFetchInit> & { body?: unknown };

async function bufferStreamingRequestBody(init: VmNetworkFetchInit): Promise<VmNetworkFetchInit> {
  if (!init) return init;

  const body = (init as VmNetworkFetchInitWithBody).body;
  if (!isReadableStreamLike(body)) return init;

  return {
    ...init,
    body: await readStreamBody(body),
  } as VmNetworkFetchInit;
}

function stripGuestHandledHeaders(init: VmNetworkFetchInit): VmNetworkFetchInit {
  if (!init) return init;

  const headers = (init as VmNetworkFetchInitWithBody & { headers?: unknown }).headers;
  const strippedHeaders = stripHeaders(headers, ["expect", "content-length"]);
  if (strippedHeaders === headers) return init;

  return {
    ...init,
    headers: strippedHeaders,
  } as VmNetworkFetchInit;
}

function stripHeaders(headers: unknown, headerNames: string[]): unknown {
  return headerNames.reduce((nextHeaders, headerName) => stripHeader(nextHeaders, headerName), headers);
}

function stripHeader(headers: unknown, headerName: string): unknown {
  if (!headers) return headers;
  const normalizedName = headerName.toLowerCase();

  if (headers instanceof Headers) {
    if (!headers.has(headerName)) return headers;
    const nextHeaders = new Headers(headers);
    nextHeaders.delete(headerName);
    return nextHeaders;
  }

  if (Array.isArray(headers)) {
    const nextHeaders = headers.filter((entry) => {
      const name = Array.isArray(entry) ? entry[0] : undefined;
      return typeof name !== "string" || name.toLowerCase() !== normalizedName;
    });
    return nextHeaders.length === headers.length ? headers : nextHeaders;
  }

  if (typeof headers !== "object") return headers;

  let found = false;
  const nextHeaders: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === normalizedName) {
      found = true;
      continue;
    }
    nextHeaders[key] = value;
  }

  return found ? nextHeaders : headers;
}

function isReadableStreamLike(value: unknown): value is ReadableStream<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { getReader?: unknown }).getReader === "function";
}

async function readStreamBody(stream: ReadableStream<unknown>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const chunk = bodyChunkToBuffer(value);
    totalBytes += chunk.length;
    if (totalBytes > MAX_BUFFERED_STREAMING_REQUEST_BODY_BYTES) {
      throw new Error(
        `Gondolin streaming HTTP request body exceeds ${MAX_BUFFERED_STREAMING_REQUEST_BODY_BYTES} bytes`,
      );
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks, totalBytes);
}

function bodyChunkToBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value);
  throw new Error(`Unsupported streaming HTTP request body chunk: ${typeof value}`);
}

function getFetchInputUrl(input: VmNetworkFetchInput): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return (input as { url: string }).url;
}

async function serveLocalArtifact(request: Request, artifacts: { url: string; path: string }): Promise<Response> {
  try {
    const filePath = resolveLocalArtifactFilePath(request.url, artifacts.url, artifacts.path);
    if (!filePath) {
      return new Response("Not Found", { status: 404, statusText: "Not Found" });
    }

    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response(`Method ${method} Not Allowed`, {
        status: 405,
        statusText: "Method Not Allowed",
      });
    }

    const data = await readFile(filePath);
    return new Response(method === "HEAD" ? null : data, {
      status: 200,
      statusText: "OK",
      headers: {
        "content-length": String(data.length),
        "content-type": "application/octet-stream",
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Path traversal detected") {
      return new Response("Forbidden", { status: 403, statusText: "Forbidden" });
    }

    const code = typeof (error as { code?: unknown })?.code === "string"
      ? (error as { code: string }).code
      : undefined;
    if (code === "EACCES" || code === "EPERM") {
      return new Response("Forbidden", { status: 403, statusText: "Forbidden" });
    }
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      return new Response("Not Found", { status: 404, statusText: "Not Found" });
    }
    throw error;
  }
}

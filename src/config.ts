/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { canonicalize } from 'json-canonicalize';
import { isMainThread } from 'node:worker_threads';
import { existsSync, readFileSync } from 'node:fs';

import { createFilter } from './filters.js';
import { assertMonotoneFilter } from './database/gql-l1-routing.js';
import * as env from './lib/env.js';
import { PRIVATE_NETWORK_RANGES } from './lib/trusted-proxies.js';
import { parsePublicOrigin } from './lib/public-origin.js';
import { resolveFacilitatorKeyId } from './payments/facilitator-utils.js';
import { initHttpSig } from './lib/httpsig.js';
import type { HttpSigSignerContext } from './lib/httpsig.js';
import logger from './log.js';
import { verificationPriorities } from './constants.js';
import {
  DEFAULT_CDB64_ROOT_TX_INDEX_SOURCES,
  DEFAULT_ROOT_TX_LOOKUP_ORDER,
  parseOffsetsRemoteLookupSources,
} from './lib/root-tx-defaults.js';

//
// HTTP server
//

// HTTP server port
export const PORT = +env.varOrDefault('PORT', '4000');

/**
 * Idle keep-alive timeout (ms) for core's HTTP server
 * (`server.keepAliveTimeout`).
 *
 * Envoy fronts core and pools upstream connections; if core (the server)
 * closes an idle keepalive connection before Envoy (the client) stops
 * reusing it, Envoy can dispatch a request onto a connection core is tearing
 * down, producing an instant reset that surfaces to clients as a 5xx with no
 * upstream response. To avoid that race the invariant must hold:
 *
 *   Envoy upstream idle_timeout < HTTP_KEEP_ALIVE_TIMEOUT_MS < HTTP_HEADERS_TIMEOUT_MS
 *
 * Node's own defaults invert the left side (keepAliveTimeout 5s vs Envoy's
 * 1h upstream idle default), so we raise core above Envoy's idle window here.
 *
 * @see ENVOY_ARIO_GATEWAY_UPSTREAM_IDLE_TIMEOUT in envoy/envoy.template.yaml
 *   (default 55s)
 * @default 60000 (60 seconds)
 */
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = env.positiveIntOrDefault(
  'HTTP_KEEP_ALIVE_TIMEOUT_MS',
  1000 * 60, // 60 seconds
);
/**
 * Headers timeout (ms) for core's HTTP server (`server.headersTimeout`).
 *
 * Must stay strictly greater than {@link HTTP_KEEP_ALIVE_TIMEOUT_MS} — Node
 * requires headersTimeout to exceed keepAliveTimeout, and the inequality is
 * enforced at startup below.
 *
 * @default 65000 (65 seconds)
 */
export const HTTP_HEADERS_TIMEOUT_MS = env.positiveIntOrDefault(
  'HTTP_HEADERS_TIMEOUT_MS',
  1000 * 65, // 65 seconds — must exceed HTTP_KEEP_ALIVE_TIMEOUT_MS
);
// Fail fast on a misconfigured override rather than handing Node an invalid
// pairing (headersTimeout must be strictly greater than keepAliveTimeout).
if (HTTP_HEADERS_TIMEOUT_MS <= HTTP_KEEP_ALIVE_TIMEOUT_MS) {
  throw new Error(
    `HTTP_HEADERS_TIMEOUT_MS (${HTTP_HEADERS_TIMEOUT_MS}) must be strictly ` +
      `greater than HTTP_KEEP_ALIVE_TIMEOUT_MS (${HTTP_KEEP_ALIVE_TIMEOUT_MS})`,
  );
}

// API key for accessing admin HTTP endpoints
// It's set once in the main thread
export let ADMIN_API_KEY = isMainThread
  ? env.varOrRandom('ADMIN_API_KEY')
  : undefined;

const ADMIN_API_KEY_FILE = isMainThread
  ? env.varOrUndefined('ADMIN_API_KEY_FILE')
  : undefined;

if (ADMIN_API_KEY_FILE !== undefined) {
  if (!existsSync(ADMIN_API_KEY_FILE)) {
    throw new Error(`ADMIN_API_KEY_FILE not found: ${ADMIN_API_KEY_FILE}`);
  }
  ADMIN_API_KEY = readFileSync(ADMIN_API_KEY_FILE).toString().trim();
}

//
// Redis
//

// Redis URL
export const REDIS_CACHE_URL = env.varOrDefault(
  'REDIS_CACHE_URL',
  'redis://localhost:6379',
);

export const REDIS_USE_TLS =
  env.varOrDefault('REDIS_USE_TLS', 'false') === 'true';

// Default Redis TTL
export const REDIS_CACHE_TTL_SECONDS = +env.varOrDefault(
  'REDIS_CACHE_TTL_SECONDS',
  `${60 * 60 * 8}`, // 8 hours by default
);

//
// Nodes
//

// Trusted Arweave node URL (for syncing the chain and retrieving chunks)
export const TRUSTED_NODE_URL = env.varOrDefault(
  'TRUSTED_NODE_URL',
  'https://arweave.net',
);

// Default preferred chunk GET nodes (data-1 through data-17 and tip-1 through
// tip-4.arweave.xyz). tip-5 is left out: on 2026-10-10 its port 1984 was closed
// from two separate networks, it served none of 60 random offsets, and tip-1's
// own peer list no longer carried it, so it only spent chunk attempts.
const DEFAULT_PREFERRED_CHUNK_GET_NODE_URLS = [
  'http://data-1.arweave.xyz:1984',
  'http://data-2.arweave.xyz:1984',
  'http://data-3.arweave.xyz:1984',
  'http://data-4.arweave.xyz:1984',
  'http://data-5.arweave.xyz:1984',
  'http://data-6.arweave.xyz:1984',
  'http://data-7.arweave.xyz:1984',
  'http://data-8.arweave.xyz:1984',
  'http://data-9.arweave.xyz:1984',
  'http://data-10.arweave.xyz:1984',
  'http://data-11.arweave.xyz:1984',
  'http://data-12.arweave.xyz:1984',
  'http://data-13.arweave.xyz:1984',
  'http://data-14.arweave.xyz:1984',
  'http://data-15.arweave.xyz:1984',
  'http://data-16.arweave.xyz:1984',
  'http://data-17.arweave.xyz:1984',
  'http://tip-1.arweave.xyz:1984',
  'http://tip-2.arweave.xyz:1984',
  'http://tip-3.arweave.xyz:1984',
  'http://tip-4.arweave.xyz:1984',
];

// Preferred URLs for chunk GET requests (comma-separated URLs)
const PREFERRED_CHUNK_GET_NODE_URLS_STRING = env.varOrUndefined(
  'PREFERRED_CHUNK_GET_NODE_URLS',
);
export const PREFERRED_CHUNK_GET_NODE_URLS =
  PREFERRED_CHUNK_GET_NODE_URLS_STRING !== undefined
    ? PREFERRED_CHUNK_GET_NODE_URLS_STRING.split(',').map((url) => url.trim())
    : DEFAULT_PREFERRED_CHUNK_GET_NODE_URLS;

// Validate preferred chunk GET URLs
PREFERRED_CHUNK_GET_NODE_URLS.forEach((url) => {
  try {
    new URL(url);
  } catch (error) {
    throw new Error(`Invalid URL in PREFERRED_CHUNK_GET_NODE_URLS: ${url}`);
  }
});

// DNS resolution interval for preferred chunk nodes (in seconds)
export const PREFERRED_CHUNK_NODE_DNS_RESOLUTION_INTERVAL_SECONDS =
  +env.varOrDefault(
    'PREFERRED_CHUNK_NODE_DNS_RESOLUTION_INTERVAL_SECONDS',
    '3600', // 1 hour by default
  );

// Trusted gateway URL (for retrieving contiguous data)
export const TRUSTED_GATEWAY_URL = env.varOrUndefined('TRUSTED_GATEWAY_URL');

// Trusted gateway URLs (for retrieving contiguous data)
export type TrustedGatewayConfig = { priority: number; trusted: boolean };

const rawTrustedGatewaysUrls = JSON.parse(
  env.varOrDefault(
    'TRUSTED_GATEWAYS_URLS',
    TRUSTED_GATEWAY_URL !== undefined
      ? JSON.stringify({ [TRUSTED_GATEWAY_URL]: 1 })
      : '{ "https://turbo-gateway.com": 1, "https://arweave.net": { "priority": 2, "trusted": false } }',
  ),
) as Record<string, number | { priority: number; trusted?: boolean }>;

// Normalize to TrustedGatewayConfig and validate
export const TRUSTED_GATEWAYS_URLS: Record<string, TrustedGatewayConfig> =
  Object.fromEntries(
    Object.entries(rawTrustedGatewaysUrls).map(([url, value]) => {
      try {
        new URL(url);
      } catch (error) {
        throw new Error(`Invalid URL in TRUSTED_GATEWAYS_URLS: ${url}`);
      }

      const config =
        typeof value === 'number'
          ? { priority: value, trusted: true }
          : { priority: value.priority, trusted: value.trusted ?? true };

      if (typeof config.priority !== 'number' || config.priority <= 0) {
        throw new Error(
          `Invalid priority in TRUSTED_GATEWAYS_URLS for ${url}: ${config.priority}`,
        );
      }

      return [url, config];
    }),
  );

// Trusted gateways blocked origins (origins to reject when forwarding)
export const TRUSTED_GATEWAYS_BLOCKED_ORIGINS = env
  .varOrDefault('TRUSTED_GATEWAYS_BLOCKED_ORIGINS', '')
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);

// Validate blocked origins
TRUSTED_GATEWAYS_BLOCKED_ORIGINS.forEach((origin) => {
  if (typeof origin !== 'string' || origin.trim().length === 0) {
    throw new Error(
      `Invalid origin in TRUSTED_GATEWAYS_BLOCKED_ORIGINS: ${origin}`,
    );
  }
});

// Trusted gateways blocked IPs and CIDR ranges to reject when forwarding
export const TRUSTED_GATEWAYS_BLOCKED_IPS_AND_CIDRS = env
  .varOrDefault('TRUSTED_GATEWAYS_BLOCKED_IPS_AND_CIDRS', '')
  .split(',')
  .map((cidr) => cidr.trim())
  .filter((cidr) => cidr.length > 0);

// Validate blocked IPs and CIDR ranges
TRUSTED_GATEWAYS_BLOCKED_IPS_AND_CIDRS.forEach((cidr) => {
  if (typeof cidr !== 'string' || cidr.trim().length === 0) {
    throw new Error(
      `Invalid IP/CIDR in TRUSTED_GATEWAYS_BLOCKED_IPS_AND_CIDRS: ${cidr}`,
    );
  }
  // Allow both exact IPs and CIDR notation
  // Individual IPs (no slash) are allowed for exact matching
  // CIDRs must include /prefix
});

// Client IPs/CIDRs that should only be served from local cache. Requests from
// these IPs skip all upstream data source fetching on cache miss, returning a
// fast failure so the caller can do its own downstream searches. Useful for HA
// peer setups where each node shares its cache but shouldn't do redundant
// upstream work on behalf of its peer.
export const CACHE_ONLY_CLIENT_IPS_AND_CIDRS = env
  .varOrDefault('CACHE_ONLY_CLIENT_IPS_AND_CIDRS', '')
  .split(',')
  .map((cidr) => cidr.trim())
  .filter((cidr) => cidr.length > 0);

export const TRUSTED_GATEWAYS_REQUEST_TIMEOUT_MS = +env.varOrDefault(
  'TRUSTED_GATEWAYS_REQUEST_TIMEOUT_MS',
  '10000',
);

// A trusted gateway answering 429 is skipped until its Retry-After has passed,
// instead of every request queueing for one of its sockets and getting another
// 429 (see GatewayThrottle). The cooldown is the response's Retry-After, capped
// at GATEWAYS_THROTTLE_BACKOFF_MAX_MS; without a usable Retry-After it is
// GATEWAYS_THROTTLE_BACKOFF_DEFAULT_MS.
export const GATEWAYS_THROTTLE_BACKOFF_ENABLED =
  env.varOrDefault('GATEWAYS_THROTTLE_BACKOFF_ENABLED', 'true') === 'true';
export const GATEWAYS_THROTTLE_BACKOFF_DEFAULT_MS = env.nonNegativeIntOrDefault(
  'GATEWAYS_THROTTLE_BACKOFF_DEFAULT_MS',
  30_000,
);
export const GATEWAYS_THROTTLE_BACKOFF_MAX_MS = env.nonNegativeIntOrDefault(
  'GATEWAYS_THROTTLE_BACKOFF_MAX_MS',
  300_000,
);

// The outbound agents' settings live with the agents (see the module).
export {
  GATEWAY_AGENT_IDLE_SOCKET_TIMEOUT_MS,
  GATEWAY_SLOW_SOCKET_ACQUISITION_LOG_THRESHOLD_MS,
  OUTBOUND_MAX_FREE_SOCKETS_PER_HOST,
  OUTBOUND_MAX_SOCKETS_PER_HOST,
} from './lib/outbound-http-config.js';

/**
 * A socket-cap setting: either a single positive integer applied to every host,
 * or a JSON object mapping an exact gateway URL to a per-host value, with an
 * optional `default` key for hosts not listed. Resolve with
 * {@link resolvePerHostNumber}.
 */
export type PerHostNumber = number | Record<string, number>;

/**
 * Parses a socket-cap env var that may be a bare positive integer or a JSON
 * object of `{ "<gatewayUrl>": positiveInt, ..., "default": positiveInt }`.
 *
 * @param envVarName - Name of the environment variable to read.
 * @param defaultValue - Value returned when the variable is unset or empty.
 * @returns A number (applies to all hosts) or a validated per-host map.
 * @throws If the value is neither a positive integer nor a JSON object whose
 *   entries are all positive integers.
 */
function parsePerHostNumber(
  envVarName: string,
  defaultValue: number,
): PerHostNumber {
  const raw = env.varOrUndefined(envVarName);
  if (raw === undefined) {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    if (value > 0) {
      return value;
    }
    throw new Error(
      `${envVarName} must be a positive integer, got: ${trimmed}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `${envVarName} must be a positive integer or a JSON object of {"<gatewayUrl>": number}, got: ${trimmed}`,
    );
  }
  if (typeof parsed === 'number') {
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
    throw new Error(`${envVarName} must be a positive integer, got: ${parsed}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `${envVarName} must be a positive integer or a JSON object of {"<gatewayUrl>": number}`,
    );
  }
  for (const [host, value] of Object.entries(parsed)) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new Error(
        `${envVarName} entry "${host}" must be a positive integer, got: ${value}`,
      );
    }
  }
  return parsed as Record<string, number>;
}

/**
 * Resolves a {@link PerHostNumber} for a specific gateway URL: a bare number
 * applies to all hosts; an object prefers an exact-host entry, then its
 * `default` key, then the built-in fallback.
 *
 * @param cfg - The parsed number-or-per-host setting.
 * @param host - The exact gateway URL to resolve for.
 * @param fallback - Value used when an object has no matching host or `default`.
 * @returns The resolved socket cap for `host`.
 */
export function resolvePerHostNumber(
  cfg: PerHostNumber,
  host: string,
  fallback: number,
): number {
  if (typeof cfg === 'number') {
    return cfg;
  }
  return cfg[host] ?? cfg['default'] ?? fallback;
}

// Max concurrent sockets per TRUSTED gateway host (internal peer gateways). The
// keep-alive agent queues requests once this many sockets to a host are busy; on
// a healthy but busy node the default (16) can leave inter-gateway requests
// queued for seconds waiting for a slot (visible as high
// gateway_socket_acquisition_seconds). Trusted peers are low-risk to raise.
// Accepts a bare integer or a per-host JSON object (see PerHostNumber).
export const GATEWAY_MAX_SOCKETS_PER_HOST = parsePerHostNumber(
  'GATEWAY_MAX_SOCKETS_PER_HOST',
  16,
);

// Max concurrent sockets per UNTRUSTED gateway host (e.g. arweave.net, behind a
// CDN). Defaults to GATEWAY_MAX_SOCKETS_PER_HOST when unset; set it lower to
// avoid overwhelming a CDN-fronted upstream, which can throttle or 502 under
// high concurrency. Accepts a bare integer or a per-host JSON object.
export const GATEWAY_UNTRUSTED_MAX_SOCKETS_PER_HOST: PerHostNumber =
  env.varOrUndefined('GATEWAY_UNTRUSTED_MAX_SOCKETS_PER_HOST') !== undefined
    ? parsePerHostNumber('GATEWAY_UNTRUSTED_MAX_SOCKETS_PER_HOST', 16)
    : GATEWAY_MAX_SOCKETS_PER_HOST;

// Max idle keep-alive sockets kept warm per gateway host. A low value forces new
// TCP/TLS connections under bursty load (adding connect latency and churn);
// raise it toward the max-sockets value when raising GATEWAY_MAX_SOCKETS_PER_HOST
// so idle capacity is reused instead of reopened. Accepts a bare integer or a
// per-host JSON object.
export const GATEWAY_MAX_FREE_SOCKETS_PER_HOST = parsePerHostNumber(
  'GATEWAY_MAX_FREE_SOCKETS_PER_HOST',
  4,
);

// Kill-switch for the untrusted-gateway provenance-param omission. By default
// (false) the `ar-io-*` query params are NOT sent to untrusted gateways
// (`trusted: false`), because CDN-fronted gateways such as arweave.net (behind
// CDN77) return 502 on those param names — provenance still travels via
// X-AR-IO-* headers. Set to `true` to revert to the legacy behavior of sending
// the params to every gateway (rollback lever; not normally needed).
export const TRUSTED_GATEWAYS_SEND_UNTRUSTED_PARAMS =
  env.varOrDefault('TRUSTED_GATEWAYS_SEND_UNTRUSTED_PARAMS', 'false') ===
  'true';

export const STREAM_STALL_TIMEOUT_MS = env.positiveIntOrDefault(
  'STREAM_STALL_TIMEOUT_MS',
  1000 * 30, // 30 seconds
);

// PE-9098: when a trusted gateway answers a Range request with a full 200
// body (e.g., nginx with proxy_cache but no `slice` module), we slice
// locally to satisfy the consumer's region. The upstream still streams
// the prefix bytes [0, region.offset) across the wire — bandwidth we
// can't recover. If region.offset exceeds this threshold the bandwidth
// cost is unacceptable, so we reject the response and let the data
// source chain fall through to the next priority tier instead.
// Default: 10 MiB. Parsed as a non-negative integer — a malformed env
// value would otherwise become NaN, and `NaN > X` is false, which would
// silently disable the cap entirely (defeats the safety purpose).
const GATEWAYS_RANGE_ACCEPT_200_MAX_OFFSET_DEFAULT = 10 * 1024 * 1024;
const parsedRangeAccept200MaxOffset = Number(
  env.varOrDefault(
    'GATEWAYS_RANGE_ACCEPT_200_MAX_OFFSET',
    String(GATEWAYS_RANGE_ACCEPT_200_MAX_OFFSET_DEFAULT),
  ),
);
export const GATEWAYS_RANGE_ACCEPT_200_MAX_OFFSET =
  Number.isFinite(parsedRangeAccept200MaxOffset) &&
  parsedRangeAccept200MaxOffset >= 0
    ? Math.floor(parsedRangeAccept200MaxOffset)
    : GATEWAYS_RANGE_ACCEPT_200_MAX_OFFSET_DEFAULT;

// Wall-clock cap on a single HTTP-response stream's total time from
// attachment to completion. Belt-and-suspenders for the
// backpressure-pause-then-upstream-stall wedge: STREAM_STALL_TIMEOUT_MS
// is cleared on pause, so an upstream that goes silent while we're
// paused for backpressure can hang forever. This cap fires regardless
// of pause state and forces a worker to give up after the configured
// duration so the bundle is retried on a different peer. Generous
// default — only legitimately slow transfers exceeding ~1.1 MB/s on a
// 1 GB bundle would trip it.
export const STREAM_REQUEST_TIMEOUT_MS = env.positiveIntOrDefault(
  'STREAM_REQUEST_TIMEOUT_MS',
  1000 * 60 * 15, // 15 minutes
);

// Wall-clock cap on DataImporter.download() — the entire span from queue
// dequeue through stream completion. Covers TWO failure modes that
// STREAM_REQUEST_TIMEOUT_MS cannot:
//   (1) Pre-stream wedge: workers blocked in `await getData()` waiting for
//       the cascade to produce a stream (e.g., every source in
//       BACKGROUND_RETRIEVAL_ORDER failing/timing-out serially).
//       STREAM_REQUEST_TIMEOUT_MS is on the stream itself and never
//       attaches in this state.
//   (2) Belt-and-suspenders for the stream phase if a per-stream cap
//       somehow doesn't fire.
// Implementation propagates abort into the cascade via AbortController —
// SequentialDataSource and each inner source (ArIO/Gateways/TxChunks)
// already honor the signal end-to-end. Default sized comfortably above
// STREAM_REQUEST_TIMEOUT_MS so legitimate slow downloads finish before
// this fires.
export const DATA_IMPORTER_DOWNLOAD_TIMEOUT_MS = env.positiveIntOrDefault(
  'DATA_IMPORTER_DOWNLOAD_TIMEOUT_MS',
  1000 * 60 * 20, // 20 minutes
);

// GraphQL root TX lookup gateways (separate from data retrieval gateways).
// arweave.net, named directly: the previous default,
// arweave-search.goldsky.com, now answers every request with a 307 to
// https://arweave.net/graphql, so nodes on the default were already querying
// arweave.net through an extra hop. arweave.net rate-limits some addresses on
// its gateway endpoints (429, retry-after 299); `{}` turns this source off.
export const GRAPHQL_ROOT_TX_GATEWAYS_URLS = JSON.parse(
  env.varOrDefault(
    'GRAPHQL_ROOT_TX_GATEWAYS_URLS',
    '{ "https://arweave.net": 1 }',
  ),
) as Record<string, number>;

// Validate GraphQL root TX gateway URLs and weights
Object.entries(GRAPHQL_ROOT_TX_GATEWAYS_URLS).forEach(([url, weight]) => {
  try {
    new URL(url);
  } catch (error) {
    throw new Error(`Invalid URL in GRAPHQL_ROOT_TX_GATEWAYS_URLS: ${url}`);
  }
  if (typeof weight !== 'number' || weight <= 0) {
    throw new Error(
      `Invalid weight in GRAPHQL_ROOT_TX_GATEWAYS_URLS for ${url}: ${weight}`,
    );
  }
});

// GraphQL on-demand resolution
export const GRAPHQL_ON_DEMAND_RESOLUTION_ENABLED =
  env.varOrDefault('GRAPHQL_ON_DEMAND_RESOLUTION_ENABLED', 'true') === 'true';

export const GRAPHQL_ON_DEMAND_RESOLUTION_TIMEOUT_MS = env.positiveIntOrDefault(
  'GRAPHQL_ON_DEMAND_RESOLUTION_TIMEOUT_MS',
  5000,
);

export const GRAPHQL_ON_DEMAND_RESOLUTION_MAX_CONCURRENT =
  env.positiveIntOrDefault('GRAPHQL_ON_DEMAND_RESOLUTION_MAX_CONCURRENT', 1);

// Fan-out GraphQL upstreams (empty disables the GatewaysGqlQueryable layer).
// Format: JSON array of URLs, e.g. '["https://arweave.net","https://ar-io.dev"]'.
export const GATEWAYS_GQL_URLS: string[] = (() => {
  const raw = env.varOrDefault('GATEWAYS_GQL_URLS', '[]');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`GATEWAYS_GQL_URLS must be a JSON array of URLs: ${raw}`);
  }
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string')) {
    throw new Error(`GATEWAYS_GQL_URLS must be a JSON array of URLs: ${raw}`);
  }
  for (const url of parsed as string[]) {
    try {
      new URL(url);
    } catch (error) {
      throw new Error(`Invalid URL in GATEWAYS_GQL_URLS: ${url}`);
    }
  }
  return parsed as string[];
})();

// When GATEWAYS_GQL_URLS is set, also include the local GqlQueryable in the
// merge. Defaults to true so a gateway with its own index contributes its data
// alongside remote upstreams.
export const GATEWAYS_GQL_INCLUDE_LOCAL =
  env.varOrDefault('GATEWAYS_GQL_INCLUDE_LOCAL', 'true') === 'true';

// Axios request timeout. Should be slightly less than the circuit breaker
// timeout so axios aborts with a real error before the breaker fires its
// own timeout error.
export const GATEWAYS_GQL_REQUEST_TIMEOUT_MS = env.positiveIntOrDefault(
  'GATEWAYS_GQL_REQUEST_TIMEOUT_MS',
  9_500,
);

// Per-upstream circuit breaker around the GraphQL HTTP call. An open breaker
// causes the fan-out to skip that upstream and continue with the rest.
export const GATEWAYS_GQL_CIRCUIT_BREAKER_TIMEOUT_MS = env.positiveIntOrDefault(
  'GATEWAYS_GQL_CIRCUIT_BREAKER_TIMEOUT_MS',
  10_000,
);
export const GATEWAYS_GQL_CIRCUIT_BREAKER_ERROR_THRESHOLD_PERCENTAGE =
  env.positiveIntOrDefault(
    'GATEWAYS_GQL_CIRCUIT_BREAKER_ERROR_THRESHOLD_PERCENTAGE',
    80,
  );
export const GATEWAYS_GQL_CIRCUIT_BREAKER_ROLLING_COUNT_TIMEOUT_MS =
  env.positiveIntOrDefault(
    'GATEWAYS_GQL_CIRCUIT_BREAKER_ROLLING_COUNT_TIMEOUT_MS',
    60 * 1_000,
  );
export const GATEWAYS_GQL_CIRCUIT_BREAKER_RESET_TIMEOUT_MS =
  env.positiveIntOrDefault(
    'GATEWAYS_GQL_CIRCUIT_BREAKER_RESET_TIMEOUT_MS',
    30 * 1_000,
  );

// Soft deadline for the GraphQL fan-out list queries (transactions/blocks).
// When enabled, once at least one upstream has returned a usable result the
// merge waits at most this long for the remaining upstreams, then returns a
// partial merge with an `UPSTREAM_SOFT_DEADLINE` warning for each source that
// had not yet responded. The abandoned requests keep running in the
// background so the per-upstream circuit breaker still observes their true
// outcome (a real success or timeout). The deadline is only armed after the
// first usable result, so an all-slow moment never turns a would-succeed
// query into a failure. When disabled (the default), the fan-out waits for
// every upstream to settle (bounded by GATEWAYS_GQL_REQUEST_TIMEOUT_MS),
// preserving the prior behavior.
export const GATEWAYS_GQL_SOFT_DEADLINE_ENABLED =
  env.varOrDefault('GATEWAYS_GQL_SOFT_DEADLINE_ENABLED', 'false') === 'true';
// A GraphQL request that has already passed through this many gateways
// (X-AR-IO-Hops) is answered from the local index only, never fanned out
// again, so two gateways listing each other in GATEWAYS_GQL_URLS cannot call
// each other without end. 2 lets a gateway that fans out to another that
// fans out to its own indexers (turbo-gateway.com) still reach them.
export const GATEWAYS_GQL_MAX_HOPS = env.positiveIntOrDefault(
  'GATEWAYS_GQL_MAX_HOPS',
  2,
);

export const GATEWAYS_GQL_SOFT_DEADLINE_MS = env.positiveIntOrDefault(
  'GATEWAYS_GQL_SOFT_DEADLINE_MS',
  2_000,
);

// GraphQL root TX lookup rate limiting
export const GRAPHQL_ROOT_TX_RATE_LIMIT_BURST_SIZE = +env.varOrDefault(
  'GRAPHQL_ROOT_TX_RATE_LIMIT_BURST_SIZE',
  '5',
);
export const GRAPHQL_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL = +env.varOrDefault(
  'GRAPHQL_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL',
  '6', // 6 per minute = 1 per 10 seconds
);
export const GRAPHQL_ROOT_TX_RATE_LIMIT_INTERVAL = env.varOrDefault(
  'GRAPHQL_ROOT_TX_RATE_LIMIT_INTERVAL',
  'minute',
) as 'second' | 'minute' | 'hour' | 'day';

// GraphQL root TX lookup request batching (coalesces many concurrent per-ID
// lookups into single `transactions(ids: [...])` queries). Disabled by default;
// when enabled, the per-batch outbound request consumes one rate-limiter token
// (instead of one token per ID), so a page-load burst of asset lookups no
// longer starves the bucket.
export const GRAPHQL_ROOT_TX_BATCH_ENABLED =
  env.varOrDefault('GRAPHQL_ROOT_TX_BATCH_ENABLED', 'false') === 'true';
// Coalescing window: how long a forming batch waits for more IDs before it
// flushes. A batch also flushes eagerly once it reaches the max batch size.
export const GRAPHQL_ROOT_TX_BATCH_WINDOW_MS = env.positiveIntOrDefault(
  'GRAPHQL_ROOT_TX_BATCH_WINDOW_MS',
  20,
);
// Default max IDs per batched query. Arweave GraphQL caps `first` at 100, so
// this should not exceed 100. Per-endpoint overrides may lower it further.
// Must be >= 1: a value of 0 would make GraphQLRootTxBatcher.flush() drain no
// IDs yet keep re-scheduling, spinning forever — so validate at parse time.
export const GRAPHQL_ROOT_TX_BATCH_MAX_SIZE = env.positiveIntOrDefault(
  'GRAPHQL_ROOT_TX_BATCH_MAX_SIZE',
  100,
);
if (GRAPHQL_ROOT_TX_BATCH_MAX_SIZE > 100) {
  throw new Error(
    'GRAPHQL_ROOT_TX_BATCH_MAX_SIZE must not exceed 100 ' +
      `(Arweave GraphQL caps \`first\` at 100), got: ${GRAPHQL_ROOT_TX_BATCH_MAX_SIZE}`,
  );
}
// Optional per-endpoint max batch size overrides, e.g.
// '{"http://10.84.0.83:14000": 50}'. Endpoints absent from the map use
// GRAPHQL_ROOT_TX_BATCH_MAX_SIZE.
export const GRAPHQL_ROOT_TX_BATCH_MAX_SIZE_BY_URL = JSON.parse(
  env.varOrDefault('GRAPHQL_ROOT_TX_BATCH_MAX_SIZE_BY_URL', '{}'),
) as Record<string, number>;
Object.entries(GRAPHQL_ROOT_TX_BATCH_MAX_SIZE_BY_URL).forEach(([url, size]) => {
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size <= 0 ||
    size > 100
  ) {
    throw new Error(
      `Invalid size in GRAPHQL_ROOT_TX_BATCH_MAX_SIZE_BY_URL for ${url}: ${size} ` +
        '(must be an integer in [1, 100])',
    );
  }
});
// Max number of IDs that may be waiting (pending + in-flight) before new
// lookups are shed (resolved as not-found) rather than queued unbounded.
export const GRAPHQL_ROOT_TX_BATCH_MAX_QUEUE_DEPTH = env.positiveIntOrDefault(
  'GRAPHQL_ROOT_TX_BATCH_MAX_QUEUE_DEPTH',
  1000,
);
// Max time a batch will wait to acquire a rate-limiter token before giving up
// (the batch's IDs then resolve as not-found rather than blocking forever).
export const GRAPHQL_ROOT_TX_BATCH_TOKEN_MAX_WAIT_MS = env.positiveIntOrDefault(
  'GRAPHQL_ROOT_TX_BATCH_TOKEN_MAX_WAIT_MS',
  5000,
);

// Gateways root TX lookup URLs (for HEAD request offset discovery)
export const GATEWAYS_ROOT_TX_URLS = JSON.parse(
  env.varOrDefault(
    'GATEWAYS_ROOT_TX_URLS',
    '{ "https://turbo-gateway.com": 1 }',
  ),
) as Record<string, number>;

// Validate gateways root TX URLs and weights
Object.entries(GATEWAYS_ROOT_TX_URLS).forEach(([url, weight]) => {
  try {
    new URL(url);
  } catch (error) {
    throw new Error(`Invalid URL in GATEWAYS_ROOT_TX_URLS: ${url}`);
  }
  if (typeof weight !== 'number' || weight <= 0) {
    throw new Error(
      `Invalid weight in GATEWAYS_ROOT_TX_URLS for ${url}: ${weight}`,
    );
  }
});

// Gateways root TX lookup request configuration
export const GATEWAYS_ROOT_TX_REQUEST_TIMEOUT_MS = +env.varOrDefault(
  'GATEWAYS_ROOT_TX_REQUEST_TIMEOUT_MS',
  '10000',
);

// Gateways root TX lookup rate limiting
export const GATEWAYS_ROOT_TX_RATE_LIMIT_BURST_SIZE = +env.varOrDefault(
  'GATEWAYS_ROOT_TX_RATE_LIMIT_BURST_SIZE',
  '5',
);
export const GATEWAYS_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL =
  +env.varOrDefault(
    'GATEWAYS_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL',
    '6', // 6 per minute = 1 per 10 seconds
  );
export const GATEWAYS_ROOT_TX_RATE_LIMIT_INTERVAL = env.varOrDefault(
  'GATEWAYS_ROOT_TX_RATE_LIMIT_INTERVAL',
  'minute',
) as 'second' | 'minute' | 'hour' | 'day';

// Peer AR.IO nodes queried for root TX offsets via `GET /ar-io/offsets/:id`.
// Same `{ url: priority }` shape as GATEWAYS_ROOT_TX_URLS (lower number =
// higher priority). Defaults to empty: unlike the header-based `gateways`
// source, this endpoint only exists on nodes running a release that serves it,
// so peers are opted in explicitly rather than guessed at.
export const PEERS_ROOT_TX_URLS = JSON.parse(
  env.varOrDefault('PEERS_ROOT_TX_URLS', '{}'),
) as Record<string, number>;

// Validate peer root TX URLs and priorities
Object.entries(PEERS_ROOT_TX_URLS).forEach(([url, priority]) => {
  try {
    new URL(url);
  } catch (error) {
    throw new Error(`Invalid URL in PEERS_ROOT_TX_URLS: ${url}`);
  }
  if (typeof priority !== 'number' || priority <= 0) {
    throw new Error(
      `Invalid priority in PEERS_ROOT_TX_URLS for ${url}: ${priority}`,
    );
  }
});

// Peer root TX lookup request configuration. The default is aggressive
// relative to the `gateways` source (10s) because this endpoint only reads the
// peer's local disk (its index, then any local CDB64 indexes) — a slow
// response means the peer is unhealthy, not that the work is genuinely
// expensive, so failing over quickly is correct.
export const PEERS_ROOT_TX_REQUEST_TIMEOUT_MS = +env.varOrDefault(
  'PEERS_ROOT_TX_REQUEST_TIMEOUT_MS',
  '2000',
);

// Peer root TX lookup rate limiting. Far more permissive than the `gateways`
// source for the same reason: the peer answers from local disk, never with a
// retrieval. A miss is the costliest answer, a read or two for each local
// CDB64 source the peer has, which is still far cheaper than a HEAD probe.
export const PEERS_ROOT_TX_RATE_LIMIT_BURST_SIZE = +env.varOrDefault(
  'PEERS_ROOT_TX_RATE_LIMIT_BURST_SIZE',
  '100',
);
export const PEERS_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL = +env.varOrDefault(
  'PEERS_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL',
  '600', // 600 per minute = 10 per second
);
export const PEERS_ROOT_TX_RATE_LIMIT_INTERVAL = env.varOrDefault(
  'PEERS_ROOT_TX_RATE_LIMIT_INTERVAL',
  'minute',
) as 'second' | 'minute' | 'hour' | 'day';

// `GET /ar-io/offsets/:id` fallback to remote root TX sources. When nothing on
// this node places an ID (local index, local CDB64, stable L1 check), the
// route may ask the sources in OFFSETS_REMOTE_LOOKUP_SOURCES (of those in
// ROOT_TX_LOOKUP_ORDER) for a hint naming the item's root, and answers only
// with a location it finds itself in that root's own bundle index (read from
// Arweave chunks) and authenticates by the item's signature over its full
// contents. Off by default: the endpoint otherwise never
// makes a network request. Requests that arrived through another gateway
// (`X-AR-IO-Hops` >= 1) never trigger it.
export const OFFSETS_REMOTE_LOOKUP_ENABLED =
  env.varOrDefault('OFFSETS_REMOTE_LOOKUP_ENABLED', 'false') === 'true';

// Root TX sources asked for a hint, by source label: `peers` (default),
// `turbo`, `cdb64-remote`. Anything else is a startup error.
export const OFFSETS_REMOTE_LOOKUP_SOURCES = parseOffsetsRemoteLookupSources(
  env.varOrDefault('OFFSETS_REMOTE_LOOKUP_SOURCES', 'peers'),
);

// Remote offsets lookups in flight at once. When all are busy, a request for
// another ID is answered 404 at once rather than queued.
export const OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY = env.positiveIntOrDefault(
  'OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY',
  8,
);

// Remote offsets lookups started per minute (burst up to 10), on a token
// bucket of their own. When it is empty, a request is a 404 at once.
export const OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE = env.positiveIntOrDefault(
  'OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE',
  120,
);

// Deadline for one whole remote offsets lookup (the hint and the bundle index
// search); past it the request is a 404.
export const OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS = env.positiveIntOrDefault(
  'OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS',
  10000,
);
// Node replaces a timer delay above 2^31 - 1 ms with 1 ms, which would abort
// every lookup at once.
if (OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS > 2147483647) {
  throw new Error(
    `OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS must be at most 2147483647, got: ${OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS}`,
  );
}

// Largest data item (header + payload) the remote offsets lookup will
// authenticate by streaming it from Arweave chunks to verify its signature;
// a larger item is a 404.
export const OFFSETS_REMOTE_VERIFY_MAX_BYTES = env.positiveIntOrDefault(
  'OFFSETS_REMOTE_VERIFY_MAX_BYTES',
  104857600,
);

// How long an ID whose remote lookup found nothing (or a mismatch, an error
// or the deadline) is answered 404 without being looked up again.
export const OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS = env.positiveIntOrDefault(
  'OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS',
  30000,
);

// Chain-anchored chunk metadata source (offset → tx + data_root via
// reference-peer `/chunk/{offset}/data` headers, cross-checked against
// the chain). Fast-path replacement for the log₂(height) block binary
// search inside CompositeTxBoundarySource. See ar-io/ar-io-node#681.
export const CHUNK_METADATA_ANCHOR_ENABLED =
  env.varOrDefault('CHUNK_METADATA_ANCHOR_ENABLED', 'true') === 'true';

// Reference peers for chunk-metadata anchoring, as a JSON map of URL to
// priority (lower first). Unset: the GATEWAYS_ROOT_TX_URLS pool, else every
// TRUSTED_GATEWAYS_URLS entry. `{}` leaves anchoring with no peers, which
// turns it off. Each probe asks the first peer not backed off after a
// failure. Its own setting so anchoring can be pointed elsewhere, or
// stopped, without changing root-TX lookups.
export const CHUNK_METADATA_ANCHOR_PEER_URLS = (() => {
  const raw = env.varOrUndefined('CHUNK_METADATA_ANCHOR_PEER_URLS');
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = JSON.parse(raw) as Record<string, number>;
  for (const [url, priority] of Object.entries(parsed)) {
    try {
      new URL(url);
    } catch {
      throw new Error(`Invalid URL in CHUNK_METADATA_ANCHOR_PEER_URLS: ${url}`);
    }
    if (typeof priority !== 'number' || priority <= 0) {
      throw new Error(
        `Invalid priority in CHUNK_METADATA_ANCHOR_PEER_URLS for ${url}: ${priority}`,
      );
    }
  }
  return parsed;
})();

// HTTP timeout (ms) for the peer HEAD/GET against `/chunk/{offset}/data`.
// Kept tight: a slow reference peer should fail fast and let the
// composite fall through to the existing tx-path / chain-search source.
// Must be > 0; a zero timeout would immediately abort every request.
export const CHUNK_METADATA_ANCHOR_REQUEST_TIMEOUT_MS =
  env.positiveIntOrDefault('CHUNK_METADATA_ANCHOR_REQUEST_TIMEOUT_MS', 5000);

// LRU cache size for anchored tx metadata. Each entry is keyed by tx-id
// and holds the chain-verified bounds; sizing for the typical working
// set of recently-probed txs. Must be > 0 — a zero-size cache is just
// dead code.
export const CHUNK_METADATA_ANCHOR_TX_CACHE_SIZE = env.positiveIntOrDefault(
  'CHUNK_METADATA_ANCHOR_TX_CACHE_SIZE',
  1024,
);

// LRU TTL (seconds) for cached anchored tx metadata. Bounds the window
// over which a single chain cross-check covers repeated chunk probes
// against the same tx. Values are immutable for stable txs, so TTL is
// purely an eviction knob, not a correctness one — set to 0 to disable
// time-based eviction (lru-cache interprets `ttl: 0` as no TTL; entries
// then only evict under size pressure).
export const CHUNK_METADATA_ANCHOR_TX_CACHE_TTL_SECONDS =
  env.nonNegativeIntOrDefault(
    'CHUNK_METADATA_ANCHOR_TX_CACHE_TTL_SECONDS',
    300,
  );

// How long (seconds) an offset the anchor could not resolve is left
// unprobed. Every gateway on the defaults shares one reference peer, so a
// chunk none of them holds is otherwise re-probed on every request for it.
// 0 turns the miss cache off.
export const CHUNK_METADATA_ANCHOR_MISS_CACHE_TTL_SECONDS =
  env.nonNegativeIntOrDefault(
    'CHUNK_METADATA_ANCHOR_MISS_CACHE_TTL_SECONDS',
    60,
  );

// LRU cache size for resolved manifest paths. Keyed by (manifest id, path);
// values are immutable per manifest transaction, so no TTL is needed. Caching
// resolutions lets repeat requests for the same manifest path skip re-fetching
// and re-parsing the manifest body.
export const MANIFEST_RESOLUTION_CACHE_SIZE = env.positiveIntOrDefault(
  'MANIFEST_RESOLUTION_CACHE_SIZE',
  5000,
);

// Root TX index lookup order configuration.
// Available sources: 'db', 'peers', 'gateways', 'graphql', 'hyperbeam', 'cdb',
// 'cdb-remote', 'turbo'. Sources are probed in order and the first actionable
// result wins.
// - 'cdb':        CDB64 indexes (CDB64_ROOT_TX_INDEX_SOURCES). Without
//                 'cdb-remote' in the order it asks every CDB64 source, local
//                 and remote, as it always has; with it, only those read from
//                 local disk (such as installed Index Sharing bands).
// - 'cdb-remote': CDB64 sources read over the network, including the shipped
//                 resources/ indexes (partitions on Arweave).
// - 'peers':    GET /ar-io/offsets/:id against peer AR.IO nodes. One indexed
//               read on the peer; cheap whether it hits or misses.
// - 'gateways': HEAD /raw/:id against peer AR.IO gateways, harvesting
//               X-AR-IO-Root-* headers. Works against any release, but a miss
//               costs the peer a full retrieval cascade — list it *after*
//               'peers' so it only serves peers that lack the endpoint.
export const ROOT_TX_LOOKUP_ORDER = env
  .varOrDefault('ROOT_TX_LOOKUP_ORDER', DEFAULT_ROOT_TX_LOOKUP_ORDER)
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

// CDB64 root TX index configuration
export const CDB64_ROOT_TX_INDEX_WATCH =
  env.varOrDefault('CDB64_ROOT_TX_INDEX_WATCH', 'true') === 'true';

// CDB64 index sources (comma-separated list)
// Supported formats:
//   - Local path: "data/cdb64-root-tx-index" (file or directory)
//   - Arweave TX ID: "ABC123def456..." (43-char base64url)
//   - Bundle data item: "TxId:offset:size" (offset and size in bytes)
//   - HTTP URL: "https://example.com/index.cdb"
// Default points to shipped manifest for remote CDB64 index on Arweave
export const CDB64_ROOT_TX_INDEX_SOURCES = env
  .varOrDefault(
    'CDB64_ROOT_TX_INDEX_SOURCES',
    DEFAULT_CDB64_ROOT_TX_INDEX_SOURCES,
  )
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

// CDB64 remote source caching configuration
export const CDB64_REMOTE_CACHE_MAX_REGIONS = env.positiveIntOrDefault(
  'CDB64_REMOTE_CACHE_MAX_REGIONS',
  100,
);
export const CDB64_REMOTE_CACHE_TTL_MS = env.positiveIntOrDefault(
  'CDB64_REMOTE_CACHE_TTL_MS',
  300000, // 5 minutes
);
export const CDB64_REMOTE_REQUEST_TIMEOUT_MS = env.positiveIntOrDefault(
  'CDB64_REMOTE_REQUEST_TIMEOUT_MS',
  30000, // 30 seconds
);
export const CDB64_REMOTE_MAX_CONCURRENT_REQUESTS = env.positiveIntOrDefault(
  'CDB64_REMOTE_MAX_CONCURRENT_REQUESTS',
  4,
);
export const CDB64_REMOTE_SEMAPHORE_TIMEOUT_MS = env.positiveIntOrDefault(
  'CDB64_REMOTE_SEMAPHORE_TIMEOUT_MS',
  5000, // 5 seconds
);

// CDB64 remote retrieval order for fetching CDB files from Arweave
// Available sources: gateways, chunks, tx-data
// Note: These are base sources without root TX resolution (to avoid circular deps)
export const CDB64_REMOTE_RETRIEVAL_ORDER = env
  .varOrDefault('CDB64_REMOTE_RETRIEVAL_ORDER', 'chunks')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s.length > 0);

// Shared root TX cache configuration
export const ROOT_TX_CACHE_MAX_SIZE = +env.varOrDefault(
  'ROOT_TX_CACHE_MAX_SIZE',
  '10000',
);
export const ROOT_TX_CACHE_TTL_MS = +env.varOrDefault(
  'ROOT_TX_CACHE_TTL_MS',
  '300000', // 5 minutes
);

// Turbo endpoint configuration
export const TURBO_ENDPOINT = env.varOrDefault(
  'TURBO_ENDPOINT',
  'https://turbo.ardrive.io',
);
export const TURBO_REQUEST_TIMEOUT_MS = +env.varOrDefault(
  'TURBO_REQUEST_TIMEOUT_MS',
  '10000',
);
export const TURBO_REQUEST_RETRY_COUNT = +env.varOrDefault(
  'TURBO_REQUEST_RETRY_COUNT',
  '3',
);

// Turbo root TX lookup rate limiting
export const TURBO_ROOT_TX_RATE_LIMIT_BURST_SIZE = +env.varOrDefault(
  'TURBO_ROOT_TX_RATE_LIMIT_BURST_SIZE',
  '5',
);
export const TURBO_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL = +env.varOrDefault(
  'TURBO_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL',
  '6', // 6 per minute = 1 per 10 seconds
);
export const TURBO_ROOT_TX_RATE_LIMIT_INTERVAL = env.varOrDefault(
  'TURBO_ROOT_TX_RATE_LIMIT_INTERVAL',
  'minute',
) as 'second' | 'minute' | 'hour' | 'day';

// HyperBEAM root TX lookup configuration
export const HYPERBEAM_ENDPOINT = env.varOrDefault(
  'HYPERBEAM_ENDPOINT',
  'https://arweave.net',
);
export const HYPERBEAM_REQUEST_TIMEOUT_MS = +env.varOrDefault(
  'HYPERBEAM_REQUEST_TIMEOUT_MS',
  '500',
);
export const HYPERBEAM_ROOT_TX_RATE_LIMIT_BURST_SIZE = +env.varOrDefault(
  'HYPERBEAM_ROOT_TX_RATE_LIMIT_BURST_SIZE',
  '5',
);
export const HYPERBEAM_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL =
  +env.varOrDefault(
    'HYPERBEAM_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL',
    '6', // 6 per minute = 1 per 10 seconds
  );
export const HYPERBEAM_ROOT_TX_RATE_LIMIT_INTERVAL = env.varOrDefault(
  'HYPERBEAM_ROOT_TX_RATE_LIMIT_INTERVAL',
  'minute',
) as 'second' | 'minute' | 'hour' | 'day';

// Circuit breaker configuration for root TX index lookups
// Support both old and new environment variable names for backward compatibility
export const ROOT_TX_INDEX_CIRCUIT_BREAKER_FAILURE_THRESHOLD =
  +env.varOrDefault(
    'ROOT_TX_INDEX_CIRCUIT_BREAKER_FAILURE_THRESHOLD',
    env.varOrDefault('CIRCUIT_BREAKER_FAILURE_THRESHOLD', '5'),
  );
export const ROOT_TX_INDEX_CIRCUIT_BREAKER_TIMEOUT_MS = +env.varOrDefault(
  'ROOT_TX_INDEX_CIRCUIT_BREAKER_TIMEOUT_MS',
  env.varOrDefault('CIRCUIT_BREAKER_TIMEOUT_MS', '60000'), // 1 minute
);
export const ROOT_TX_INDEX_CIRCUIT_BREAKER_SUCCESS_THRESHOLD =
  +env.varOrDefault(
    'ROOT_TX_INDEX_CIRCUIT_BREAKER_SUCCESS_THRESHOLD',
    env.varOrDefault('CIRCUIT_BREAKER_SUCCESS_THRESHOLD', '2'),
  );

export const WEIGHTED_PEERS_TEMPERATURE_DELTA = +env.varOrDefault(
  'WEIGHTED_PEERS_TEMPERATURE_DELTA',
  '2',
);

// How fast an AR.IO peer's selection weight returns to its category default
// when nothing reports on it: half the distance every this many ms. Without
// it a peer that failed during an outage keeps its low weight until it is
// picked and succeeds, which its low weight makes unlikely. 0 turns decay
// off, and with it the weighted-draw order of a key's home set, which is
// then sorted strictly by weight as before decay existed.
export const PEER_WEIGHT_DECAY_HALF_LIFE_MS = env.nonNegativeIntOrDefault(
  'PEER_WEIGHT_DECAY_HALF_LIFE_MS',
  15 * 60 * 1000,
);

// Per-peer concurrency limiter
export const PEER_MAX_CONCURRENT_OUTBOUND = env.positiveIntOrDefault(
  'PEER_MAX_CONCURRENT_OUTBOUND',
  10,
);

// Number of candidate peers selected for data retrieval
export const PEER_CANDIDATE_COUNT = env.positiveIntOrDefault(
  'PEER_CANDIDATE_COUNT',
  5,
);

// Exclude gateways the registry reports as `leaving` from the peer pool.
//
// A gateway leaves either because its operator withdrew it or because the
// network marked it non-responsive for 30 consecutive epochs. In both cases it
// should no longer be serving requests, and the second makes `leaving` a
// network-consensus liveness signal rather than a mere intent flag.
//
// Without this the pool is roughly half corpses: on turbo-gateway gw1
// (2026-08-28) 334 of 646 registered gateways were `leaving`, and peer errors
// were dominated by `ENOTFOUND` against hostnames that no longer resolve. Every
// such peer is a retrieval slot spent to rediscover, one DNS timeout at a time,
// something the registry already knew.
//
// Only an explicit 'leaving' is excluded; unknown or absent status is kept, so
// a registry that stops reporting status degrades to the previous behaviour
// instead of emptying the peer list. Set false to restore that behaviour.
export const SKIP_LEAVING_GATEWAYS =
  env.varOrDefault('SKIP_LEAVING_GATEWAYS', 'true') === 'true';

// Hedged request configuration
export const PEER_HEDGE_DELAY_MS = env.nonNegativeIntOrDefault(
  'PEER_HEDGE_DELAY_MS',
  500,
);

export const PEER_MAX_HEDGED_REQUESTS = env.positiveIntOrDefault(
  'PEER_MAX_HEDGED_REQUESTS',
  3,
);

// File the AR.IO peer list is saved to after each successful registry read
// and loaded from at startup, so a restart while the registry is unreachable
// keeps the previous peers.
export const AR_IO_PEER_LIST_CACHE_PATH = env.varOrDefault(
  'AR_IO_PEER_LIST_CACHE_PATH',
  'data/peers/ar-io-peers.json',
);

// Consistent hash ring configuration
export const PEER_HASH_RING_VIRTUAL_NODES = env.positiveIntOrDefault(
  'PEER_HASH_RING_VIRTUAL_NODES',
  150,
);

export const PEER_HASH_RING_HOME_SET_SIZE = env.positiveIntOrDefault(
  'PEER_HASH_RING_HOME_SET_SIZE',
  3,
);

export const GATEWAY_PEERS_WEIGHTS_CACHE_DURATION_MS = +env.varOrDefault(
  'GATEWAY_PEERS_WEIGHTS_CACHE_DURATION_MS',
  `${5 * 1000}`, // 5 seconds
);

// the size of the array from which the average performance is calculated
// this average is used to give a weight to the peers. Longer window means
// a better average is calculated, but it shouldn't matter too much.
export const GATEWAY_PEERS_REQUEST_WINDOW_COUNT = +env.varOrDefault(
  'GATEWAY_PEERS_REQUEST_WINDOW_COUNT',
  '20',
);

export const ARWEAVE_NODE_IGNORE_URLS: string[] =
  env.varOrUndefined('ARWEAVE_NODE_IGNORE_URLS')?.split(',') ?? [];

// Default preferred chunk POST nodes (tip-1 through tip-4.arweave.xyz; tip-5 is
// unreachable, see DEFAULT_PREFERRED_CHUNK_GET_NODE_URLS). Four still meet
// CHUNK_POST_MIN_PREFERRED_SUCCESS_COUNT (2) and CHUNK_POST_MIN_SUCCESS_COUNT (3).
const DEFAULT_PREFERRED_CHUNK_POST_NODE_URLS = [
  'http://tip-1.arweave.xyz:1984',
  'http://tip-2.arweave.xyz:1984',
  'http://tip-3.arweave.xyz:1984',
  'http://tip-4.arweave.xyz:1984',
];

// Preferred chunk POST URLs (prioritized over discovered peers)
const PREFERRED_CHUNK_POST_NODE_URLS_STRING = env.varOrUndefined(
  'PREFERRED_CHUNK_POST_NODE_URLS',
);
export const PREFERRED_CHUNK_POST_NODE_URLS =
  PREFERRED_CHUNK_POST_NODE_URLS_STRING !== undefined
    ? PREFERRED_CHUNK_POST_NODE_URLS_STRING.split(',').map((url) => url.trim())
    : DEFAULT_PREFERRED_CHUNK_POST_NODE_URLS;

// Validate preferred chunk POST URLs
PREFERRED_CHUNK_POST_NODE_URLS.forEach((url) => {
  try {
    new URL(url);
  } catch (error) {
    throw new Error(`Invalid URL in PREFERRED_CHUNK_POST_NODE_URLS: ${url}`);
  }
});

// Maximum queue depth before skipping a peer for chunk POST
export const CHUNK_POST_QUEUE_DEPTH_THRESHOLD = +env.varOrDefault(
  'CHUNK_POST_QUEUE_DEPTH_THRESHOLD',
  '20',
);

// Minimum number of successful chunk POST responses required
export const CHUNK_POST_MIN_SUCCESS_COUNT = +env.varOrDefault(
  'CHUNK_POST_MIN_SUCCESS_COUNT',
  '3',
);

// Minimum number of successful preferred peer chunk POST responses required
export const CHUNK_POST_MIN_PREFERRED_SUCCESS_COUNT = +env.varOrDefault(
  'CHUNK_POST_MIN_PREFERRED_SUCCESS_COUNT',
  '2',
);

// Maximum number of peers to broadcast to in parallel
export const CHUNK_POST_PEER_CONCURRENCY = +env.varOrDefault(
  'CHUNK_POST_PEER_CONCURRENCY',
  String(CHUNK_POST_MIN_SUCCESS_COUNT),
);

// Maximum consecutive 4xx failures before stopping broadcast (0 to disable)
export const CHUNK_POST_MAX_CONSECUTIVE_FAILURES = +env.varOrDefault(
  'CHUNK_POST_MAX_CONSECUTIVE_FAILURES',
  '5',
);

/**
 * When true, keep broadcasting a chunk to every selected peer even after the
 * success threshold has been met, maximizing propagation/redundancy instead of
 * stopping early. The success threshold still governs the result reported to
 * the uploader; this only controls how widely we keep posting. The dead-peer
 * tail stays bounded by CHUNK_POST_MAX_CONSECUTIVE_FAILURES (a sustained run of
 * unreachable/broken peers still stops the broadcast). Defaults to false to
 * preserve the efficient stop-at-threshold behavior.
 */
export const CHUNK_POST_CONTINUE_PAST_THRESHOLD =
  env
    .varOrDefault('CHUNK_POST_CONTINUE_PAST_THRESHOLD', 'false')
    .toLowerCase() === 'true';

// Maximum number of concurrent chunk posts per node
export const CHUNK_POST_PER_NODE_CONCURRENCY = +env.varOrDefault(
  'CHUNK_POST_PER_NODE_CONCURRENCY',
  String(CHUNK_POST_QUEUE_DEPTH_THRESHOLD),
);

// Maximum number of concurrent peer info requests during refresh
export const PEER_REFRESH_CONCURRENCY = +env.varOrDefault(
  'PEER_REFRESH_CONCURRENCY',
  '50',
);

// Initial weight for preferred chunk POST peers
export const PREFERRED_CHUNK_POST_WEIGHT = +env.varOrDefault(
  'PREFERRED_CHUNK_POST_WEIGHT',
  '100',
);

// Cache duration for sorted chunk POST peers
export const CHUNK_POST_SORTED_PEERS_CACHE_DURATION_MS = +env.varOrDefault(
  'CHUNK_POST_SORTED_PEERS_CACHE_DURATION_MS',
  '10000', // 10 seconds
);

// Chunk POST response timeout in milliseconds
const CHUNK_POST_RESPONSE_TIMEOUT_MS_STRING = env.varOrUndefined(
  'CHUNK_POST_RESPONSE_TIMEOUT_MS',
);
export const CHUNK_POST_RESPONSE_TIMEOUT_MS =
  CHUNK_POST_RESPONSE_TIMEOUT_MS_STRING !== undefined
    ? +CHUNK_POST_RESPONSE_TIMEOUT_MS_STRING
    : undefined;

// Chunk POST abort timeout in milliseconds
const CHUNK_POST_ABORT_TIMEOUT_MS_STRING = env.varOrUndefined(
  'CHUNK_POST_ABORT_TIMEOUT_MS',
);
export const CHUNK_POST_ABORT_TIMEOUT_MS =
  CHUNK_POST_ABORT_TIMEOUT_MS_STRING !== undefined
    ? +CHUNK_POST_ABORT_TIMEOUT_MS_STRING
    : undefined;

// Arweave POST dry-run mode (skip actual posting to chain for testing)
// When enabled, skips posting both transaction headers and chunks to the Arweave network
export const ARWEAVE_POST_DRY_RUN =
  env.varOrDefault('ARWEAVE_POST_DRY_RUN', 'false').toLowerCase() === 'true';

// Skip validation in dry-run mode (for faster testing without signature/merkle verification)
export const ARWEAVE_POST_DRY_RUN_SKIP_VALIDATION =
  env
    .varOrDefault('ARWEAVE_POST_DRY_RUN_SKIP_VALIDATION', 'false')
    .toLowerCase() === 'true';

// Assumed size for base64-encoded chunk GET responses (used for x402 payment and rate limiting)
// Default: 368,640 bytes (360 KiB) = 256 KiB raw data * 1.4 base64url encoding overhead
export const CHUNK_GET_BASE64_SIZE_BYTES = +env.varOrDefault(
  'CHUNK_GET_BASE64_SIZE_BYTES',
  '368640',
);

// Maximum raw chunk size (256 KiB) - used for raw binary chunk endpoint rate limiting
export const MAX_CHUNK_SIZE = 256 * 1024;

// The maximum number of peers to attempt when fetching a chunk via GET.
// Each attempt is capped at PEER_CHUNK_REQUEST_TIMEOUT_MS (500 ms). On the older
// half of the weave a chunk is often held by only one of the preferred tip
// nodes, so 5 weighted-random attempts regularly ran out before reaching it; 8
// covers all the preferred tips plus fallbacks. A miss costs at most 4 s.
export const ARWEAVE_PEER_CHUNK_GET_MAX_PEER_ATTEMPT_COUNT =
  env.positiveIntOrDefault('ARWEAVE_PEER_CHUNK_GET_MAX_PEER_ATTEMPT_COUNT', 8);

// How many candidate peers to select from each pool for chunk GET requests
export const ARWEAVE_PEER_CHUNK_GET_PEER_SELECTION_COUNT =
  env.positiveIntOrDefault('ARWEAVE_PEER_CHUNK_GET_PEER_SELECTION_COUNT', 10);

// Timeout for TX geometry resolution requests (getTxOffset/getTxField)
export const ARWEAVE_CHUNK_GET_GEOMETRY_TIMEOUT_MS = env.positiveIntOrDefault(
  'ARWEAVE_CHUNK_GET_GEOMETRY_TIMEOUT_MS',
  5000,
);

// Retry count for TX geometry resolution requests (getTxOffset/getTxField)
export const ARWEAVE_CHUNK_GET_GEOMETRY_RETRY_COUNT =
  env.nonNegativeIntOrDefault('ARWEAVE_CHUNK_GET_GEOMETRY_RETRY_COUNT', 2);

//
// DNS-based peer discovery and Envoy EDS
//

/**
 * Comma-separated list of DNS hostnames to resolve for Arweave peer discovery.
 * Set to empty string to disable DNS-based peer discovery and fall back to
 * static Envoy clusters (TRUSTED_NODE_HOST/FALLBACK_NODE_HOST).
 */
const ARWEAVE_PEER_DNS_RECORDS_STRING = env.varOrDefault(
  'ARWEAVE_PEER_DNS_RECORDS',
  'peers.arweave.xyz',
);
export const ARWEAVE_PEER_DNS_RECORDS =
  ARWEAVE_PEER_DNS_RECORDS_STRING.trim() !== ''
    ? ARWEAVE_PEER_DNS_RECORDS_STRING.split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : [];

export const ARWEAVE_PEER_DNS_PORT = env.positiveIntOrDefault(
  'ARWEAVE_PEER_DNS_PORT',
  1984,
);

export const ARWEAVE_NODE_MAX_HEIGHT_LAG = env.positiveIntOrDefault(
  'ARWEAVE_NODE_MAX_HEIGHT_LAG',
  5,
);

export const ARWEAVE_NODE_MAX_HEIGHT_LEAD = env.positiveIntOrDefault(
  'ARWEAVE_NODE_MAX_HEIGHT_LEAD',
  5,
);

export const ARWEAVE_HEIGHT_MIN_CONSENSUS_COUNT = env.positiveIntOrDefault(
  'ARWEAVE_HEIGHT_MIN_CONSENSUS_COUNT',
  2,
);

export const ARWEAVE_NODE_FULL_SYNC_THRESHOLD = env.positiveIntOrDefault(
  'ARWEAVE_NODE_FULL_SYNC_THRESHOLD',
  100,
);

export const ARWEAVE_PEER_HEALTH_CHECK_INTERVAL_MS = env.positiveIntOrDefault(
  'ARWEAVE_PEER_HEALTH_CHECK_INTERVAL_MS',
  30000,
);

export const ENVOY_EDS_DIRECTORY = env.varOrDefault(
  'ENVOY_EDS_DIRECTORY',
  'data/envoy-eds',
);

//
// Data
//

// On-demand data retrieval priority order
// Available sources: 'ar-io-network', 'trusted-gateways', 'trusted-gateways-offset-aware', 'chunks', 'chunks-offset-aware', 'chunks-data-item', 'tx-data', 's3', 'turbo-s3', 'turbo-elasticache', 'turbo-dynamodb'
// - 'chunks': Standard chunk retrieval for transactions
// - 'chunks-offset-aware': Chunk retrieval with automatic data item resolution and offset-aware parent traversal
// - 'chunks-data-item': Deprecated alias for 'chunks-offset-aware' (kept for backwards compatibility)
// - 'trusted-gateways-offset-aware': Trusted gateways with upstream offset support (uses cached offsets, no searching)
// Legacy sources: 'ar-io-peers', 'ario-peer' (use 'ar-io-network' instead)
export const ON_DEMAND_RETRIEVAL_ORDER = env
  .varOrDefault(
    'ON_DEMAND_RETRIEVAL_ORDER',
    'trusted-gateways,ar-io-network,chunks-offset-aware,tx-data',
  )
  .split(',');

// Headers that indicate a compute-origin request (e.g., from HyperBEAM).
// When any of these headers are present, remote forwarding is skipped to
// prevent request loops.
export const SKIP_FORWARDING_HEADERS = env
  .varOrDefault('SKIP_FORWARDING_HEADERS', 'ao-peer-port')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter((h) => h.length > 0);

// User-Agent substrings that indicate a request should skip remote forwarding.
// Comma-separated list of substrings for case-insensitive matching.
export const SKIP_FORWARDING_USER_AGENTS = env
  .varOrDefault('SKIP_FORWARDING_USER_AGENTS', '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s.length > 0);

// When true, requests with missing or empty User-Agent headers skip remote
// forwarding. This catches HTTP clients like Erlang's gun (used by HyperBEAM)
// that don't send a User-Agent header.
export const SKIP_FORWARDING_EMPTY_USER_AGENT =
  env.varOrDefault('SKIP_FORWARDING_EMPTY_USER_AGENT', 'true') === 'true';

// Background data retrieval priority order
export const BACKGROUND_RETRIEVAL_ORDER = env
  .varOrDefault('BACKGROUND_RETRIEVAL_ORDER', 'chunks')
  .split(',');

// Cache type for contiguous metadata (access time, etc.). Defaults to 'node'
// here for development but is set to 'redis' in 'docker-compose.yaml'.
export const CONTIGUOUS_METADATA_CACHE_TYPE = env.varOrDefault(
  'CHUNK_METADATA_CACHE_TYPE',
  'node',
);

// Chunk data retrieval priority order (comma-separated list of sources)
// Available sources: 'ar-io-network', 'arweave-network', 'legacy-s3'
//
// 'arweave-network' (miners) leads by default: miners are protocol-incentivized
// to store and serve arbitrary chunks, while AR.IO gateways only hold what they
// happened to cache. Asking the gateway layer first turns the common case into a
// near-certain miss, and the misses concentrate on whichever gateway originated
// the data. 'ar-io-network' stays in the chain as a fallback for chunks the
// miner set cannot serve.
export const CHUNK_DATA_RETRIEVAL_ORDER = env
  .varOrDefault('CHUNK_DATA_RETRIEVAL_ORDER', 'arweave-network,ar-io-network')
  .split(',');

// Chunk metadata retrieval priority order (comma-separated list of sources)
// Available sources: 'ar-io-network', 'arweave-network', 'legacy-psql'
// Ordered miners-first for the same reason as CHUNK_DATA_RETRIEVAL_ORDER above.
export const CHUNK_METADATA_RETRIEVAL_ORDER = env
  .varOrDefault(
    'CHUNK_METADATA_RETRIEVAL_ORDER',
    'arweave-network,ar-io-network',
  )
  .split(',');

// Parallelism configuration for composite chunk sources
export const CHUNK_DATA_SOURCE_PARALLELISM = +env.varOrDefault(
  'CHUNK_DATA_SOURCE_PARALLELISM',
  '1',
);

export const CHUNK_METADATA_SOURCE_PARALLELISM = +env.varOrDefault(
  'CHUNK_METADATA_SOURCE_PARALLELISM',
  '1',
);

// Concurrency limit for chunk fetch requests across all concurrent HTTP requests
export const CHUNK_REQUEST_CONCURRENCY = env.positiveIntOrDefault(
  'CHUNK_REQUEST_CONCURRENCY',
  50,
);

// Timeout in ms for receiving the first chunk data; 0 disables
export const CHUNK_FIRST_DATA_TIMEOUT_MS = env.nonNegativeIntOrDefault(
  'CHUNK_FIRST_DATA_TIMEOUT_MS',
  10000,
);

// Resolve TxChunksDataSource geometry (data_root, offset, size) from the local
// stable transactions index before the trusted node. Every cold range read
// otherwise costs two trusted-node requests, which share a 5 req/s budget with
// the transaction offset importer.
export const TX_CHUNKS_GEOMETRY_DB_ENABLED =
  env.varOrDefault('TX_CHUNKS_GEOMETRY_DB_ENABLED', 'true') === 'true';

// Maximum entries in TxChunksDataSource's in-memory cache of locally resolved
// geometry. Entries are immutable (stable transactions only).
export const TX_CHUNKS_GEOMETRY_CACHE_SIZE = env.positiveIntOrDefault(
  'TX_CHUNKS_GEOMETRY_CACHE_SIZE',
  10000,
);

// Wall-clock deadline (ms) for serving a single chunk request
// (/chunk/:offset and /chunk/:offset/data). The per-source timeouts in the
// retrieval cascade are additive with no overall ceiling, and some awaited
// operations don't honor the abort signal, so a slow serve can otherwise run
// until the upstream proxy (nginx/envoy, ~15s observed) cuts it — yielding a
// 504 that also leaves the in-flight work running. This bounds the whole
// retrieval below that cap so the gateway returns promptly (a 404, matching
// the timeout-as-not-found contract) and releases the connection itself. Must
// stay below the proxy read timeout. 0 disables.
export const CHUNK_SERVE_DEADLINE_MS = env.nonNegativeIntOrDefault(
  'CHUNK_SERVE_DEADLINE_MS',
  12000,
);

// Wall-clock deadline (ms) for serving a chunk request that arrived from
// another gateway (X-AR-IO-Hops >= 1), applied instead of
// CHUNK_SERVE_DEADLINE_MS.
//
// A peer gives us one second before it gives up (PEER_REQUEST_TIMEOUT_MS in
// ar-io-chunk-source.ts) and then goes to its own sources, so work past that
// point is delivered to nobody. Measured on a production gateway pair: ~1.09M
// chunk serves per day hit the 12s cap across two nodes, while a cold fetch
// completes in ~600ms at the median -- so the cost is concentrated in a tail
// that no caller is still waiting for.
//
// The default is deliberately well above the caller's 1s rather than equal to
// it: a fetch that is nearly done is worth finishing (it populates the cache
// for later readers), and one second is this implementation's timeout, not a
// protocol guarantee -- other clients may wait longer. 0 falls back to
// CHUNK_SERVE_DEADLINE_MS, preserving existing behavior.
export const CHUNK_PEER_ORIGIN_DEADLINE_MS = env.nonNegativeIntOrDefault(
  'CHUNK_PEER_ORIGIN_DEADLINE_MS',
  3000,
);

// How to treat chunk requests forwarded by another AR.IO gateway
// (X-AR-IO-Hops >= 1): `off`, `audit` or `enforce`.
//
// A peer that asks us for a chunk gives us one second before it gives up
// (PEER_REQUEST_TIMEOUT_MS in ar-io-chunk-source.ts) and has its own miner
// path, so remote work started for it outlives its patience. In every mode
// a forwarded request therefore has its offset resolved from the local
// database only (CompositeTxBoundarySource: no anchor probe, AR.IO peer or
// chain search), and the AR.IO peer sources bound forwarding depth with
// validateHopCount. This setting governs only where the chunk bytes may
// then come from: `off` allows any source except AR.IO peers, `enforce`
// also declines Arweave nodes, leaving this gateway's caches and
// operator-owned storage (legacy S3/PostgreSQL).
//
// `audit` changes nothing and records, via chunk_peer_origin_audit_total,
// the requests `enforce` would refuse (`bytes="remote"`). Run it before
// enforcing on any gateway that originates data.
//
// Defaults to `off`, preserving existing behavior.
export const CHUNK_PEER_ORIGIN_MODE = (() => {
  const value = env.varOrDefault('CHUNK_PEER_ORIGIN_MODE', 'off');
  if (value !== 'off' && value !== 'audit' && value !== 'enforce') {
    throw new Error(
      `Invalid CHUNK_PEER_ORIGIN_MODE: ${value}. Must be off, audit or enforce`,
    );
  }
  return value;
})();

// Chain fallback for chunk offset requests
export const CHUNK_OFFSET_CHAIN_FALLBACK_ENABLED =
  env.varOrDefault('CHUNK_OFFSET_CHAIN_FALLBACK_ENABLED', 'true') === 'true';

// Cache settings for chain fallback binary search
export const CHUNK_OFFSET_CHAIN_FALLBACK_BLOCK_CACHE_SIZE = +env.varOrDefault(
  'CHUNK_OFFSET_CHAIN_FALLBACK_BLOCK_CACHE_SIZE',
  '2000',
);

export const CHUNK_OFFSET_CHAIN_FALLBACK_BLOCK_CACHE_TTL_MS = +env.varOrDefault(
  'CHUNK_OFFSET_CHAIN_FALLBACK_BLOCK_CACHE_TTL_MS',
  `${60 * 10 * 1000}`, // 10 minutes
);

export const CHUNK_OFFSET_CHAIN_FALLBACK_TX_OFFSET_CACHE_SIZE =
  +env.varOrDefault(
    'CHUNK_OFFSET_CHAIN_FALLBACK_TX_OFFSET_CACHE_SIZE',
    '10000',
  );

export const CHUNK_OFFSET_CHAIN_FALLBACK_TX_OFFSET_CACHE_TTL_MS =
  +env.varOrDefault(
    'CHUNK_OFFSET_CHAIN_FALLBACK_TX_OFFSET_CACHE_TTL_MS',
    `${60 * 5 * 1000}`, // 5 minutes
  );

export const CHUNK_OFFSET_CHAIN_FALLBACK_TX_DATA_CACHE_SIZE = +env.varOrDefault(
  'CHUNK_OFFSET_CHAIN_FALLBACK_TX_DATA_CACHE_SIZE',
  '10000',
);

export const CHUNK_OFFSET_CHAIN_FALLBACK_TX_DATA_CACHE_TTL_MS =
  +env.varOrDefault(
    'CHUNK_OFFSET_CHAIN_FALLBACK_TX_DATA_CACHE_TTL_MS',
    `${60 * 5 * 1000}`, // 5 minutes
  );

export const CHUNK_OFFSET_CHAIN_FALLBACK_CONCURRENCY = +env.varOrDefault(
  'CHUNK_OFFSET_CHAIN_FALLBACK_CONCURRENCY',
  '5',
);

// Chunk rebroadcasting configuration
// Comma-separated list of sources that trigger rebroadcasting
// Valid sources: 'legacy-s3', 'ar-io-network', 'arweave-network'
// Empty string disables rebroadcasting
export const CHUNK_REBROADCAST_SOURCES = env
  .varOrDefault('CHUNK_REBROADCAST_SOURCES', '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

export const CHUNK_REBROADCAST_RATE_LIMIT_TOKENS = env.positiveIntOrDefault(
  'CHUNK_REBROADCAST_RATE_LIMIT_TOKENS',
  60,
);

const VALID_RATE_LIMIT_INTERVALS = ['second', 'minute', 'hour', 'day'] as const;
export const CHUNK_REBROADCAST_RATE_LIMIT_INTERVAL = env.enumOrDefault(
  'CHUNK_REBROADCAST_RATE_LIMIT_INTERVAL',
  VALID_RATE_LIMIT_INTERVALS,
  'minute',
);

export const CHUNK_REBROADCAST_MAX_CONCURRENT = env.positiveIntOrDefault(
  'CHUNK_REBROADCAST_MAX_CONCURRENT',
  5,
);

export const CHUNK_REBROADCAST_DEDUP_TTL_SECONDS = env.positiveIntOrDefault(
  'CHUNK_REBROADCAST_DEDUP_TTL_SECONDS',
  3600,
);

export const CHUNK_REBROADCAST_MIN_SUCCESS_COUNT = env.positiveIntOrDefault(
  'CHUNK_REBROADCAST_MIN_SUCCESS_COUNT',
  1,
);

// Response size threshold (in bytes) above which Cache-Control will use 'private' directive.
// This helps CDNs respect rate limiting and x402 payment requirements for large responses.
// Default: 104857600 (100 MB)
export const CACHE_PRIVATE_SIZE_THRESHOLD = +env.varOrDefault(
  'CACHE_PRIVATE_SIZE_THRESHOLD',
  '104857600',
);

// Comma-separated list of content types that should have 'private' Cache-Control directive.
// Supports wildcards (e.g., 'image/*' matches 'image/png', 'image/jpeg').
// This helps CDNs respect rate limiting and x402 payment requirements for specific content types.
// Default: '' (empty - no content types)
// Note: Patterns are normalized (lowercased) for case-insensitive matching
export const CACHE_PRIVATE_CONTENT_TYPES = env
  .varOrDefault('CACHE_PRIVATE_CONTENT_TYPES', '')
  .split(',')
  .map((type) => type.trim().toLowerCase())
  .filter((type) => type.length > 0);

// Cache duration defaults (in seconds) for Cache-Control max-age headers.
// Default applied by middleware when no handler sets Cache-Control.
export const CACHE_DEFAULT_MAX_AGE = env.positiveIntOrDefault(
  'CACHE_DEFAULT_MAX_AGE',
  30,
);
// Stable (deeply confirmed) data — 30 days.
export const CACHE_STABLE_MAX_AGE = env.positiveIntOrDefault(
  'CACHE_STABLE_MAX_AGE',
  2592000,
);
// Unstable data from a trusted source — 12 hours.
export const CACHE_UNSTABLE_TRUSTED_MAX_AGE = env.positiveIntOrDefault(
  'CACHE_UNSTABLE_TRUSTED_MAX_AGE',
  43200,
);
// Unstable data from an untrusted source — 2 hours.
export const CACHE_UNSTABLE_MAX_AGE = env.positiveIntOrDefault(
  'CACHE_UNSTABLE_MAX_AGE',
  7200,
);
// Not-found responses — 1 minute.
export const CACHE_NOT_FOUND_MAX_AGE = env.positiveIntOrDefault(
  'CACHE_NOT_FOUND_MAX_AGE',
  60,
);
// Blocked (451) responses — same as stable data by default (30 days).
export const CACHE_BLOCKED_MAX_AGE = env.positiveIntOrDefault(
  'CACHE_BLOCKED_MAX_AGE',
  2592000,
);
/**
 * Cache-Control max-age (seconds) for `APEX_TX_ID` responses, paired with
 * `must-revalidate`. Default: 3600 (1 hour).
 *
 * `APEX_TX_ID` is operator-controlled and typically rotated infrequently,
 * but when it IS rotated upstream proxy caches would otherwise pin the
 * previous content for the data-layer max-age (up to
 * `CACHE_STABLE_MAX_AGE` with `immutable`). 1h with `must-revalidate`
 * bounds the poisoning window while preserving typical caching benefits;
 * operators who rotate more frequently can lower this. See PE-9072.
 */
export const CACHE_APEX_MAX_AGE = env.positiveIntOrDefault(
  'CACHE_APEX_MAX_AGE',
  3600,
);

// Tag response headers
export const ARWEAVE_TAG_RESPONSE_HEADERS_ENABLED =
  env.varOrDefault('ARWEAVE_TAG_RESPONSE_HEADERS_ENABLED', 'true') === 'true';

export const ARWEAVE_TAG_RESPONSE_HEADERS_MAX = env.positiveIntOrDefault(
  'ARWEAVE_TAG_RESPONSE_HEADERS_MAX',
  100,
);

export const ARWEAVE_TAG_RESPONSE_HEADERS_MAX_BYTES = env.positiveIntOrDefault(
  'ARWEAVE_TAG_RESPONSE_HEADERS_MAX_BYTES',
  8192,
);

export const TX_METADATA_RESOLVE_CONCURRENCY = env.positiveIntOrDefault(
  'TX_METADATA_RESOLVE_CONCURRENCY',
  1,
);

//
// HTTPSIG response signing (RFC 9421)
//

export const HTTPSIG_ENABLED =
  env.varOrDefault('HTTPSIG_ENABLED', 'true') === 'true';

export const HTTPSIG_KEY_FILE = env.varOrDefault(
  'HTTPSIG_KEY_FILE',
  'data/keys/httpsig.pem',
);

export const HTTPSIG_BIND_REQUEST =
  env.varOrDefault('HTTPSIG_BIND_REQUEST', 'true') === 'true';

/**
 * Buffered Content-Digest threshold (bytes). When > 0 and a /raw/:id
 * response is uncached + has a known size at-or-below this threshold,
 * the data path buffers the body to compute SHA-256 and emit
 * Content-Digest. The header is in CO_SIGNABLE_HEADERS, so once emitted
 * it's covered by the HTTPSIG signature — making the body verifiable
 * end-to-end. Cached and HEAD responses are unaffected (they already
 * emit the stored digest). Set to 0 to disable buffered emission and
 * preserve streaming-without-digest behavior for the uncached path.
 *
 * Parsed strictly as a non-negative safe integer. `Number.parseInt`
 * accepts malformed prefixes (`"1e6"` → 1, `"2MB"` → 2, `"08x"` → 8)
 * which would silently let smaller-than-expected limits through; the
 * `^\d+$` guard rejects those before parsing. NaN/negative/unsafe
 * input falls back to the default — the size cap (`size > maxBytes`)
 * and disabled-branch check (`maxBytes <= 0`) both evaluate false for
 * NaN, so accepting bad input would let unbounded buffers through.
 *
 * Default: 2 MiB.
 */
const HTTPSIG_BODY_DIGEST_BUFFER_MAX_BYTES_DEFAULT = 2 * 1024 * 1024;
const httpSigBodyDigestBufferMaxBytesRaw = env.varOrDefault(
  'HTTPSIG_BODY_DIGEST_BUFFER_MAX_BYTES',
  String(HTTPSIG_BODY_DIGEST_BUFFER_MAX_BYTES_DEFAULT),
);
const httpSigBodyDigestBufferMaxBytesParsed = /^\d+$/.test(
  httpSigBodyDigestBufferMaxBytesRaw,
)
  ? Number.parseInt(httpSigBodyDigestBufferMaxBytesRaw, 10)
  : Number.NaN;
export const HTTPSIG_BODY_DIGEST_BUFFER_MAX_BYTES =
  Number.isSafeInteger(httpSigBodyDigestBufferMaxBytesParsed) &&
  httpSigBodyDigestBufferMaxBytesParsed >= 0
    ? httpSigBodyDigestBufferMaxBytesParsed
    : HTTPSIG_BODY_DIGEST_BUFFER_MAX_BYTES_DEFAULT;

// Observer Solana keypair for HTTPSIG signing. When set, the observer's
// Ed25519 key is used directly — its Solana address is registered on-chain
// in the GAR, so verification is a simple lookup (no attestation needed).
// When unset, falls back to an auto-generated PEM at HTTPSIG_KEY_FILE.
export const OBSERVER_KEYPAIR_PATH = env.varOrUndefined(
  'OBSERVER_KEYPAIR_PATH',
);

// Alternative to OBSERVER_KEYPAIR_PATH: a base58-encoded 64-byte Solana
// secret key (the format Phantom and other browser wallets export).
// Convenient for operators who don't already have a keypair JSON on disk.
// Setting both OBSERVER_KEYPAIR_PATH and OBSERVER_PRIVATE_KEY is rejected
// at HTTPSIG init as ambiguous.
export const OBSERVER_PRIVATE_KEY = env.varOrUndefined('OBSERVER_PRIVATE_KEY');

// HTTPSIG signing state. Populated by `initializeHttpSig()`, which the
// application entry point calls explicitly during startup. Kept out of
// module-evaluation side effects so that importing config.ts (e.g., from
// tests) does not touch the filesystem.
export let HTTPSIG_SIGNER: HttpSigSignerContext | undefined;
export let HTTPSIG_INIT_ERROR: string | undefined;

let _httpSigInitAttempted = false;

export function initializeHttpSig(): void {
  if (!isMainThread || !HTTPSIG_ENABLED || _httpSigInitAttempted) {
    return;
  }
  _httpSigInitAttempted = true;

  try {
    HTTPSIG_SIGNER = initHttpSig({
      keyFile: HTTPSIG_KEY_FILE,
      observerKeypairPath: OBSERVER_KEYPAIR_PATH,
      observerPrivateKey: OBSERVER_PRIVATE_KEY,
      log: logger,
    });
  } catch (error: any) {
    HTTPSIG_INIT_ERROR = error?.message ?? String(error);
    logger.error('HTTPSIG initialization failed; signing disabled', {
      error: HTTPSIG_INIT_ERROR,
    });
  }
}

//
// Indexing
//

// Whether or not to run indexing processes (used on readers when running with
// replication)
export const START_WRITERS =
  env.varOrDefault('START_WRITERS', 'true') === 'true';

// Indexing range
export const START_HEIGHT = +env.varOrDefault('START_HEIGHT', '0');
/** Whether START_HEIGHT was set, so an explicit 0 is told from the default. */
export const START_HEIGHT_SET =
  env.varOrUndefined('START_HEIGHT') !== undefined;
export const STOP_HEIGHT = +env.varOrDefault('STOP_HEIGHT', 'Infinity');

//
// L1 band import
//

/**
 * Fill the L1 history beneath this gateway from installed `parquet-l1`
 * bands (subscribe to them with the index-swarm sidecar), while it runs.
 * With an empty `core.db` and no START_HEIGHT, the block importer then
 * starts at the chain tip instead of 0, and the history beneath arrives
 * from the bands.
 */
export const L1_BAND_IMPORT_ENABLED =
  env.varOrDefault('L1_BAND_IMPORT_ENABLED', 'false') === 'true';

/** Where the index-swarm sidecar installs `parquet-l1` bands. */
export const L1_BAND_IMPORT_BANDS_DIR = env.varOrDefault(
  'L1_BAND_IMPORT_BANDS_DIR',
  'data/indexes/installed/parquet-l1',
);

/** Seconds between fill runs, counted from the end of the last. */
export const L1_BAND_IMPORT_INTERVAL_SECONDS = +env.varOrDefault(
  'L1_BAND_IMPORT_INTERVAL_SECONDS',
  '600',
);

/**
 * Fill from blocks the import's checks cannot bind to the chain: pre-2.0
 * blocks and post-2.0 blocks holding a format-1 transaction with data,
 * which today's `l1-3` bands carry no witnesses for (every band below
 * height 2,000,000). Off by default, so those bands are refused; on, they
 * are filled with their other checks passed, and the run logs what it
 * accepted.
 */
export const L1_BAND_IMPORT_ALLOW_UNVERIFIED =
  env.varOrDefault('L1_BAND_IMPORT_ALLOW_UNVERIFIED', 'false') === 'true';

/**
 * Where the fill anchors and samples (`--anchor-from`): comma-separated
 * gateways or Arweave nodes serving /block/ and /tx/. By default this
 * gateway's trusted node and the trusted gateways not marked
 * `trusted: false`. The sample's refutations and source-attested fields
 * need two distinct machines among them; the worker warns at its first
 * run when they resolve to fewer.
 */
export function l1BandImportSampleSources(
  explicit: string | undefined,
  trustedNodeUrl: string,
  trustedGateways: Record<string, { trusted?: boolean }>,
): string[] {
  return (
    explicit ??
    [
      trustedNodeUrl,
      ...Object.entries(trustedGateways)
        .filter(([, config]) => config.trusted !== false)
        .map(([url]) => url),
    ].join(',')
  )
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.length > 0)
    .filter((url, i, all) => all.indexOf(url) === i);
}
export const L1_BAND_IMPORT_SAMPLE_FROM = l1BandImportSampleSources(
  env.varOrUndefined('L1_BAND_IMPORT_SAMPLE_FROM'),
  TRUSTED_NODE_URL,
  TRUSTED_GATEWAYS_URLS,
);

/**
 * Fill with no sample of headers and signatures: transaction ids, their
 * order and every transaction field then go unchecked. Off by default.
 */
export const L1_BAND_IMPORT_ALLOW_UNSAMPLED =
  env.varOrDefault('L1_BAND_IMPORT_ALLOW_UNSAMPLED', 'false') === 'true';

/** SQLite page cache for a fill run, in MiB, in a process of its own. */
export const L1_BAND_IMPORT_CACHE_MIB = +env.varOrDefault(
  'L1_BAND_IMPORT_CACHE_MIB',
  '512',
);

/**
 * Import installed `parquet-l2` bands (subscribe to them with the
 * index-swarm sidecar) into this gateway's ClickHouse, so its GraphQL
 * answers for their data items without unbundling them. Every band is
 * verified first; `clickhouse-auto-import` loads what is queued.
 */
export const L2_BAND_IMPORT_ENABLED =
  env.varOrDefault('L2_BAND_IMPORT_ENABLED', 'false') === 'true';

/** Installed L2 indexes to import, comma-separated, e.g. `ardrive-l2`. */
export const L2_BAND_IMPORT_INDEXES = env
  .varOrDefault('L2_BAND_IMPORT_INDEXES', '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

/**
 * Where to import: `clickhouse` (a gateway with ClickHouse) or `sqlite`
 * (one without: the items are written into `bundles.db`).
 */
export const L2_BAND_IMPORT_TARGET = env.varOrDefault(
  'L2_BAND_IMPORT_TARGET',
  'clickhouse',
);

/**
 * The publisher's signed index publication every imported band must be
 * listed in, e.g. `https://turbo-gateway.com/ar-io/indexes`.
 */
export const L2_BAND_IMPORT_PUBLICATION = env.varOrUndefined(
  'L2_BAND_IMPORT_PUBLICATION',
);

/** Seconds between import runs, counted from the end of the last. */
export const L2_BAND_IMPORT_INTERVAL_SECONDS = +env.varOrDefault(
  'L2_BAND_IMPORT_INTERVAL_SECONDS',
  '600',
);

/**
 * Arweave nodes the on-chain sample reads items from, comma-separated
 * (default: the tip and data nodes `index-l2-verify` uses).
 */
export const L2_BAND_IMPORT_ARWEAVE_NODES = env
  .varOrDefault('L2_BAND_IMPORT_ARWEAVE_NODES', '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

/**
 * On-chain sample items per band (of 20) that may go unread, nodes lacking
 * their chunks, and the band still be imported (`--max-unchecked`). 0 by
 * default: a band with any item unread waits and is tried again. An unread
 * item is counted as possibly fabricated, and the bound the sample gives is
 * stated with it; the ledger records the value a band was accepted with.
 */
export const L2_BAND_IMPORT_MAX_UNCHECKED = +env.varOrDefault(
  'L2_BAND_IMPORT_MAX_UNCHECKED',
  '0',
);

/** Jobs waiting for clickhouse-auto-import before a run writes no more. */
export const L2_BAND_IMPORT_MAX_QUEUED = +env.varOrDefault(
  'L2_BAND_IMPORT_MAX_QUEUED',
  '2',
);

//
// Verification
//

// Whether or not to enable the background data verification worker
export const ENABLE_BACKGROUND_DATA_VERIFICATION =
  env.varOrDefault('ENABLE_BACKGROUND_DATA_VERIFICATION', 'true') === 'true';

// Whether to enable data item root transaction search when attributes are incomplete
export const ENABLE_DATA_ITEM_ROOT_TX_SEARCH =
  env.varOrDefault('ENABLE_DATA_ITEM_ROOT_TX_SEARCH', 'true') === 'true';

// Whether to allow data retrieval without offset information in offset-aware sources
export const ENABLE_PASSTHROUGH_WITHOUT_OFFSETS =
  env.varOrDefault('ENABLE_PASSTHROUGH_WITHOUT_OFFSETS', 'true') === 'true';

export const BACKGROUND_DATA_VERIFICATION_INTERVAL_SECONDS = +env.varOrDefault(
  'BACKGROUND_DATA_VERIFICATION_INTERVAL_SECONDS',
  '600', // 10 minutes
);

export const BACKGROUND_DATA_VERIFICATION_WORKER_COUNT = +env.varOrDefault(
  'BACKGROUND_DATA_VERIFICATION_WORKER_COUNT',
  '1',
);

export const BACKGROUND_DATA_VERIFICATION_STREAM_TIMEOUT_MS = +env.varOrDefault(
  'BACKGROUND_DATA_VERIFICATION_STREAM_TIMEOUT_MS',
  `${1000 * 30}`, // 30 seconds
);

export const MIN_DATA_VERIFICATION_PRIORITY = +env.varOrDefault(
  'MIN_DATA_VERIFICATION_PRIORITY',
  `${verificationPriorities.arns}`, // Verify all ArNS data (priority 60+) and preferred names (priority 80)
);

export const MAX_VERIFICATION_RETRIES = +env.varOrDefault(
  'MAX_VERIFICATION_RETRIES',
  '5', // Maximum number of verification retry attempts
);

// Filter determining which ANS-104 bundles to unbundle
export const ANS104_UNBUNDLE_FILTER_PARSED = JSON.parse(
  env.varOrDefault('ANS104_UNBUNDLE_FILTER', '{"never": true}'),
);
export const ANS104_UNBUNDLE_FILTER_STRING = canonicalize(
  ANS104_UNBUNDLE_FILTER_PARSED,
);
export const ANS104_UNBUNDLE_FILTER = createFilter(
  JSON.parse(ANS104_UNBUNDLE_FILTER_STRING),
  logger,
);

// Auto-enable data item indexing when verification is enabled
const getDefaultIndexFilter = () => {
  const explicitFilter = env.varOrUndefined('ANS104_INDEX_FILTER');
  // If filter is explicitly set, use it as-is
  if (explicitFilter !== undefined) {
    return explicitFilter;
  }
  // If verification is enabled, auto-enable data item indexing, otherwise disable it
  return ENABLE_BACKGROUND_DATA_VERIFICATION
    ? '{"always": true}'
    : '{"never": true}';
};

// Filter determining which ANS-104 data items to index
export const ANS104_INDEX_FILTER_PARSED = JSON.parse(getDefaultIndexFilter());
export const ANS104_INDEX_FILTER_STRING = canonicalize(
  ANS104_INDEX_FILTER_PARSED,
);
export const ANS104_INDEX_FILTER = createFilter(
  JSON.parse(ANS104_INDEX_FILTER_STRING),
  logger,
);

// Filter classifying which GraphQL `transactions` queries may be served
// exclusively from the L1 (base-layer) SQLite index, bypassing ClickHouse.
// Uses the same composable filter DSL as the indexing filters, but restricted
// to its monotone subset (tags/attributes/and/or/always/never) so the
// query-entailment decision is sound — see `assertMonotoneFilter` /
// `isL1OnlyQuery` in database/gql-l1-routing.ts. Default `{"never": true}`
// leaves routing off (all queries continue to hit ClickHouse). The filter is
// an operator ASSERTION that queries it entails are L1-only; any bundled
// matches are intentionally excluded from routed queries.
export const GQL_L1_ONLY_ROUTING_FILTER_PARSED = JSON.parse(
  env.varOrDefault('GQL_L1_ONLY_ROUTING_FILTER', '{"never": true}'),
);
assertMonotoneFilter(GQL_L1_ONLY_ROUTING_FILTER_PARSED);
export const GQL_L1_ONLY_ROUTING_FILTER_STRING = canonicalize(
  GQL_L1_ONLY_ROUTING_FILTER_PARSED,
);
export const GQL_L1_ONLY_ROUTING_FILTER = createFilter(
  JSON.parse(GQL_L1_ONLY_ROUTING_FILTER_STRING),
  logger,
);
export const GQL_L1_ONLY_ROUTING_ENABLED =
  GQL_L1_ONLY_ROUTING_FILTER.constructor.name !== 'NeverMatch';

// Auto-enable workers when verification is enabled (even if unbundle filter is "never")
const getDefaultWorkerCount = (defaultCount: string) => {
  const isNeverMatch = ANS104_UNBUNDLE_FILTER.constructor.name === 'NeverMatch';

  // If verification is enabled, we need workers for verification-driven unbundling
  if (ENABLE_BACKGROUND_DATA_VERIFICATION) {
    return defaultCount;
  }

  // If verification is disabled and unbundle filter is "never", no workers needed
  if (isNeverMatch) {
    return '0';
  }

  return defaultCount;
};

// The number of ANS-104 worker threads to run
export const ANS104_UNBUNDLE_WORKERS = +env.varOrDefault(
  'ANS104_UNBUNDLE_WORKERS',
  getDefaultWorkerCount('1'),
);

// The number of ANS-104 bundle downloads to attempt in parallel
export const ANS104_DOWNLOAD_WORKERS = +env.varOrDefault(
  'ANS104_DOWNLOAD_WORKERS',
  getDefaultWorkerCount('5'),
);

// Wall-clock timeout (ms) for fetching bundle bytes in Ans104Parser before
// stream processing begins. Set to `0` to disable.
export const ANS104_UNBUNDLE_GET_DATA_TIMEOUT_MS = env.nonNegativeIntOrDefault(
  'ANS104_UNBUNDLE_GET_DATA_TIMEOUT_MS',
  30000,
);

// Wall-clock timeout (ms) for streaming bundle bytes to temp file in
// Ans104Parser. This complements STREAM_STALL_TIMEOUT_MS by bounding
// drip-feed/non-terminating streams that never go fully idle. Set to `0` to
// disable.
export const ANS104_UNBUNDLE_STREAM_TOTAL_TIMEOUT_MS =
  env.nonNegativeIntOrDefault(
    'ANS104_UNBUNDLE_STREAM_TOTAL_TIMEOUT_MS',
    120000,
  );

// Wall-clock timeout (ms) on an in-flight parse job inside an Ans104Parser
// worker thread. PR #746 closed the upstream getData/stream-to-disk hangs,
// but the worker can still hang INSIDE parseBundle (e.g. on a malformed
// bundle, an arbundles edge case, or any infinite-loop path) without
// exiting and without posting a terminal message. When it does, every job
// it touched stops responding; the fastq slot stays held; the unbundle
// queue grows without draining. Observed twice in production: ~2.5 hours
// of healthy operation, then total halt with `bundles_unbundle_in_flight`
// pinned at the worker count and `ans104_parser_worker_exits_total` flat.
//
// When this timer fires we call `worker.terminate()`. That synthesizes a
// non-zero exit, which the existing 'exit' handler picks up to reject the
// stuck job's promise and respawn a fresh worker. The dead bundle goes
// to `bundle-repair-worker` for retry. Default 10 minutes is comfortably
// above the largest legitimate parse time we've observed; tighten if your
// bundles are smaller. Set to `0` to disable.
export const ANS104_PARSE_JOB_TIMEOUT_MS = env.nonNegativeIntOrDefault(
  'ANS104_PARSE_JOB_TIMEOUT_MS',
  600000,
);

/**
 * Wall-clock cap (ms) on `Ans104Parser.parseBundle`'s `await getData()`.
 *
 * Promise.race fallback for the AbortSignal-based
 * {@link ANS104_UNBUNDLE_GET_DATA_TIMEOUT_MS}: in ~99% of cases the abort
 * wins and this never fires, but in the remaining cases the data-source
 * cascade fails to honor AbortSignal, leaving the await permanently hung
 * (~140 minute hangs observed on real workloads).
 *
 * When this cap fires, the parseBundle promise rejects with a "wall-clock
 * cap" error and the worker is freed — the underlying cascade promise
 * leaks (held sockets/peer-slots) until it eventually unwedges, which is
 * acceptable given the alternative is a permanent worker stall.
 *
 * Default 5 minutes — 10× the
 * {@link ANS104_UNBUNDLE_GET_DATA_TIMEOUT_MS} default of 30000ms — so it
 * only fires for true zombies; "slow but eventually resolves" cases still
 * win on the abort path. Set to `0` to disable.
 */
export const ANS104_UNBUNDLE_GET_DATA_WALL_CLOCK_TIMEOUT_MS =
  env.nonNegativeIntOrDefault(
    'ANS104_UNBUNDLE_GET_DATA_WALL_CLOCK_TIMEOUT_MS',
    300000,
  );

// Whether or not to attempt to rematch old bundles using the current filter
export const FILTER_CHANGE_REPROCESS =
  env.varOrDefault('FILTER_CHANGE_REPROCESS', 'false') === 'true';

// Whether or not to backfill bundle records (only needed for DBs that existed
// before unbundling was implemented)
export const BACKFILL_BUNDLE_RECORDS =
  env.varOrDefault('BACKFILL_BUNDLE_RECORDS', 'false') === 'true';

// Whether or not to write the data item signatures to the database
export const WRITE_ANS104_DATA_ITEM_DB_SIGNATURES =
  env.varOrDefault('WRITE_ANS104_DATA_ITEM_DB_SIGNATURES', 'false') === 'true';

// Whether or not to write the transaction signatures to the database
export const WRITE_TRANSACTION_DB_SIGNATURES =
  env.varOrDefault('WRITE_TRANSACTION_DB_SIGNATURES', 'false') === 'true';

// Optimistic L1 transaction indexing (corner C). When enabled, a trusted
// poster (admin-key holder) may submit signed L1 tx headers to
// `POST /ar-io/admin/queue-optimistic-tx` to make the tx resolvable
// (GraphQL `transaction(id)`, with `block: null`) before it mines. The tx is
// inserted into `new_transactions` with a NULL height; the normal block-import
// path promotes it in place when it mines, and never-mined rows are reclaimed
// by the existing stale-new-transaction GC. The data-verification serving
// guard (always-on, independent of this flag) ensures an optimistic tx's data
// is never stamped `verified` until its root tx is stable. Off by default.
export const OPTIMISTIC_TX_INDEXING_ENABLED =
  env.varOrDefault('OPTIMISTIC_TX_INDEXING_ENABLED', 'false') === 'true';

// Grace period (seconds) before a never-mined optimistic (NULL-height)
// transaction is reclaimed from `new_transactions` by the stale-new-data GC.
// Must exceed worst-case mine + index latency so a legitimately-pending tx is
// not evicted before it confirms. Default 2h matches the prior hardcoded
// behavior; tune from observed confirmation latency.
export const OPTIMISTIC_TX_CLEANUP_WAIT_SECONDS = env.positiveIntOrDefault(
  'OPTIMISTIC_TX_CLEANUP_WAIT_SECONDS',
  60 * 60 * 2,
);

// Maximum number of transaction headers accepted in a single
// `POST /ar-io/admin/queue-optimistic-tx` request. Each accepted tx triggers a
// sequential signature verification, so this caps the worst-case work a single
// (admin-authenticated) request can schedule — the 10 MB body limit alone would
// otherwise permit thousands of small headers.
export const OPTIMISTIC_TX_MAX_BATCH_SIZE = env.positiveIntOrDefault(
  'OPTIMISTIC_TX_MAX_BATCH_SIZE',
  100,
);

// Whether or not to enable the data database WAL cleanup worker
export const ENABLE_DATA_DB_WAL_CLEANUP =
  env.varOrDefault('ENABLE_DATA_DB_WAL_CLEANUP', 'false') === 'true';

// The maximum number of data items to queue for indexing before skipping
// indexing new data items
export const MAX_DATA_ITEM_QUEUE_SIZE = +env.varOrDefault(
  'MAX_DATA_ITEM_QUEUE_SIZE',
  '100000',
);

// Hard cap on DataItemIndexer's internal queue. Items pushed when the queue
// is at this size are dropped (and the dropped counter is incremented).
// Bundle re-enqueue via `bundle-repair-worker` is the recovery mechanism.
// `0` disables the cap (unbounded growth — matches pre-cap behavior).
export const DATA_ITEM_INDEXER_QUEUE_SIZE = +env.varOrDefault(
  'DATA_ITEM_INDEXER_QUEUE_SIZE',
  '500000',
);

/**
 * Fastq concurrency for `DataItemIndexer`'s `indexDataItem` worker.
 *
 * Default 1 matches pre-existing behavior: a single in-flight
 * `saveDataItem` await at a time. Raising lets the main thread pipeline
 * JS prep (event emit, metric inc, log) for the next item while the
 * prior `saveDataItem` is in flight to the SQLite worker thread. The
 * SQLite worker itself is single-threaded per database, so the upper
 * bound on speedup is the gap between per-item JS work and per-item
 * SQLite execute.
 *
 * @remarks
 * Try `4` first when the failed-bundle backlog is the dominant load
 * (large bundles, 50–500 items each); back off if main-thread CPU
 * saturates. Validated as a strictly positive integer — `0`, negative,
 * or non-integer values fall back to the default.
 *
 * @default 1
 */
export const DATA_ITEM_INDEXER_WORKER_COUNT = env.positiveIntOrDefault(
  'DATA_ITEM_INDEXER_WORKER_COUNT',
  1,
);

// queue-data-item admin endpoint hardening (corner B). Admin POSTs are
// prioritized — they bypass the indexer's drop cap (unshift), so an
// unthrottled bundler burst balloons the queue and starves the regular
// unbundling pipeline rather than dropping. Cap the per-request batch and
// apply depth-based backpressure so oversized/overload requests get a
// retryable 4xx/503 instead of silent queue growth. Defaults are starting
// points; tune from the load characterization.
export const QUEUE_DATA_ITEM_MAX_BATCH_SIZE = env.positiveIntOrDefault(
  'QUEUE_DATA_ITEM_MAX_BATCH_SIZE',
  5000,
);
export const QUEUE_DATA_ITEM_BACKPRESSURE_DEPTH = env.positiveIntOrDefault(
  'QUEUE_DATA_ITEM_BACKPRESSURE_DEPTH',
  100000,
);

// Hard cap on Ans104DataIndexer's internal queue. Same semantics as
// DATA_ITEM_INDEXER_QUEUE_SIZE: drop on full, `0` = unbounded.
export const ANS104_DATA_INDEXER_QUEUE_SIZE = +env.varOrDefault(
  'ANS104_DATA_INDEXER_QUEUE_SIZE',
  '500000',
);

// Server-side hard deadline (ms) for GraphQL resolvers. Composed with the
// caller's request signal so the resolver chain — including downstream
// attribute fetches and arweave-client requests — is forcibly cancelled
// after this duration even if the client connection close hasn't yet
// surfaced. Picked slightly above the typical client/upstream 10s timeout
// so legitimate slow fetches still complete most of the time, while
// zombie work doesn't accumulate indefinitely. Set to `0` to disable.
export const GRAPHQL_RESOLVER_DEADLINE_MS = env.nonNegativeIntOrDefault(
  'GRAPHQL_RESOLVER_DEADLINE_MS',
  12000,
);

// Number of `ANS104_DATA_ITEM_MATCHED` items to dispatch into the data-item
// indexers per `setImmediate` drain cycle. The unbundler worker thread can
// emit thousands of matched-item messages per second when processing large
// bundles; doing the indexer enqueue work synchronously inside the
// eventEmitter handler monopolizes the JS thread and starves other
// callbacks (HTTP, GraphQL, SQLite-worker replies). Buffering items and
// processing them in batches between event-loop turns guarantees the loop
// makes a full cycle every batch, which lets those callbacks run.
//
// Larger values reduce per-batch overhead but extend the time between
// loop turns. Smaller values yield to I/O more often at a small per-item
// cost. 100 is a starting point — observable via the `queue_length`
// gauge with `queue_name="matchedItemBuffer"`.
export const BUNDLE_DATA_ITEM_DRAIN_BATCH = env.positiveIntOrDefault(
  'BUNDLE_DATA_ITEM_DRAIN_BATCH',
  100,
);

// The maximum number of bundles to queue for unbundling before skipping
export const BUNDLE_DATA_IMPORTER_QUEUE_SIZE = +env.varOrDefault(
  'BUNDLE_DATA_IMPORTER_QUEUE_SIZE',
  '1000',
);

// The maximum number of data imports to queue for verification purposes
export const VERIFICATION_DATA_IMPORTER_QUEUE_SIZE = +env.varOrDefault(
  'VERIFICATION_DATA_IMPORTER_QUEUE_SIZE',
  '1000',
);

// The maximum number of data items indexed to flush stable data items
export const DATA_ITEM_FLUSH_COUNT_THRESHOLD = +env.varOrDefault(
  'DATA_ITEM_FLUSH_COUNT_THRESHOLD',
  '1000',
);

// The interval in seconds to flush stable data items
export const MAX_FLUSH_INTERVAL_SECONDS = +env.varOrDefault(
  'MAX_FLUSH_INTERVAL_SECONDS',
  '600',
);

// Parquet export (DuckDB) resource limits. The exporter runs `COPY (... ORDER
// BY ...) TO parquet` inside an in-memory DuckDB instance; without a spill
// path a single ultra-dense block height (tens/hundreds of thousands of data
// items → millions of tag rows to sort) can exhaust memory and the worker is
// OOM-killed. Setting a memory_limit plus a temp_directory lets DuckDB process
// the sort out-of-core (spill to disk) instead of dying. Keep the limit below
// the core container's memory ceiling.
export const PARQUET_EXPORT_DUCKDB_MEMORY_LIMIT = env.varOrDefault(
  'PARQUET_EXPORT_DUCKDB_MEMORY_LIMIT',
  '2GB',
);

// Upper bound on how much DuckDB may spill to its temp_directory for a single
// export. Guards against a runaway sort filling the data volume.
export const PARQUET_EXPORT_DUCKDB_MAX_TEMP_DIRECTORY_SIZE = env.varOrDefault(
  'PARQUET_EXPORT_DUCKDB_MAX_TEMP_DIRECTORY_SIZE',
  '64GB',
);

// Optional cap on DuckDB worker threads during export. Fewer threads lowers
// peak sort memory. Unset → leave DuckDB's default (one per core).
export const PARQUET_EXPORT_DUCKDB_THREADS = env.positiveIntOrUndefined(
  'PARQUET_EXPORT_DUCKDB_THREADS',
);

export const BUNDLE_REPAIR_RETRY_INTERVAL_SECONDS = +env.varOrDefault(
  'BUNDLE_REPAIR_RETRY_INTERVAL_SECONDS',
  '300', // 5 minutes
);

export const BUNDLE_REPAIR_UPDATE_TIMESTAMPS_INTERVAL_SECONDS =
  +env.varOrDefault(
    'BUNDLE_REPAIR_UPDATE_TIMESTAMPS_INTERVAL_SECONDS',
    '300', // 5 minutes
  );

export const BUNDLE_REPAIR_BACKFILL_INTERVAL_SECONDS = +env.varOrDefault(
  'BUNDLE_REPAIR_BACKFILL_INTERVAL_SECONDS',
  '900', // 15 minutes
);

export const BUNDLE_REPAIR_FILTER_REPROCESS_INTERVAL_SECONDS =
  +env.varOrDefault(
    'BUNDLE_REPAIR_FILTER_REPROCESS_INTERVAL_SECONDS',
    '300', // 15 minutes
  );

export const BUNDLE_REPAIR_RETRY_BATCH_SIZE = +env.varOrDefault(
  'BUNDLE_REPAIR_RETRY_BATCH_SIZE',
  '5000',
);

// Upper bound on how many times the repair loop will retry a single bundle.
// A bundle that never finishes unbundling keeps matched_data_item_count NULL
// forever and so can never be stamped fully-indexed; without a cap it is
// re-selected and re-walked every cycle indefinitely. Once a bundle reaches
// this many attempts it is dropped from the retry pool (and is the natural
// hand-off boundary for a future dead-letter queue — keep the DLQ's selection
// threshold in sync with this value).
export const BUNDLE_REPAIR_MAX_RETRY_ATTEMPTS = env.positiveIntOrDefault(
  'BUNDLE_REPAIR_MAX_RETRY_ATTEMPTS',
  50,
);

// Minimum seconds between retries of the same bundle. The pre-existing
// reprocess cooldown keys on last_queued_at, which only advances when the
// unbundler actually processes the item — so under queue backpressure it
// never advances and the same bundles are re-selected every cycle. This
// cooldown keys on last_retried_at (always bumped by updateBundleRetry), so
// it holds even when the unbundler is saturated.
export const BUNDLE_REPAIR_RETRY_COOLDOWN_SECONDS = env.nonNegativeIntOrDefault(
  'BUNDLE_REPAIR_RETRY_COOLDOWN_SECONDS',
  900, // 15 minutes
);

//
// PostgreSQL
//

// A URL format of: postgres://username:password@host:port/database
// the password can be omitted and passed in as filesystem path
export const LEGACY_PSQL_CONNECTION_STRING = env.varOrUndefined(
  'LEGACY_PSQL_CONNECTION_STRING',
);

// The path to the file containing the password for the PostgreSQL connection
// this enhances security by not exposing the password in the connection string.
// This is ar-io specific environment variable,
// note that postgres.js also respects built-in env-vars like PGHOST, PGPORT etc.
// see more: https://github.com/porsager/postgres?tab=readme-ov-file#environmental-variables
export const LEGACY_PSQL_PASSWORD_FILE = env.varOrUndefined(
  'LEGACY_PSQL_PASSWORD_FILE',
);

// very common workaround needed for various cloud providers
// see more: https://github.com/porsager/postgres?tab=readme-ov-file#ssl
export const LEGACY_PSQL_SSL_REJECT_UNAUTHORIZED =
  env.varOrDefault('LEGACY_PSQL_SSL_REJECT_UNAUTHORIZED', 'true') === 'true';

// Connection pool settings
export const LEGACY_PSQL_MAX_CONNECTIONS = +env.varOrDefault(
  'LEGACY_PSQL_MAX_CONNECTIONS',
  '10',
);

export const LEGACY_PSQL_IDLE_TIMEOUT_SECONDS = +env.varOrDefault(
  'LEGACY_PSQL_IDLE_TIMEOUT_SECONDS',
  '30',
);

export const LEGACY_PSQL_CONNECT_TIMEOUT_SECONDS = +env.varOrDefault(
  'LEGACY_PSQL_CONNECT_TIMEOUT_SECONDS',
  '10',
);

export const LEGACY_PSQL_MAX_LIFETIME_SECONDS = +env.varOrDefault(
  'LEGACY_PSQL_MAX_LIFETIME_SECONDS',
  '1800', // 30 minutes
);

// Server-level timeout settings (sent to PostgreSQL)
export const LEGACY_PSQL_STATEMENT_TIMEOUT_MS = +env.varOrDefault(
  'LEGACY_PSQL_STATEMENT_TIMEOUT_MS',
  '5000', // 5 seconds - prevents queries from running forever
);

export const LEGACY_PSQL_IDLE_IN_TRANSACTION_TIMEOUT_MS = +env.varOrDefault(
  'LEGACY_PSQL_IDLE_IN_TRANSACTION_TIMEOUT_MS',
  '10000', // 10 seconds - cleans up stuck transactions
);

//
// File system cleanup
//

// The number of files to process in each batch during cleanup
export const FS_CLEANUP_WORKER_BATCH_SIZE = +env.varOrDefault(
  'FS_CLEANUP_WORKER_BATCH_SIZE',
  '2000',
);

// The pause duration between cleanup batches in milliseconds
export const FS_CLEANUP_WORKER_BATCH_PAUSE_DURATION = +env.varOrDefault(
  'FS_CLEANUP_WORKER_BATCH_PAUSE_DURATION',
  '5000',
);

// The pause duration before restarting cleanup from the beginning in milliseconds
export const FS_CLEANUP_WORKER_RESTART_PAUSE_DURATION = +env.varOrDefault(
  'FS_CLEANUP_WORKER_RESTART_PAUSE_DURATION',
  `${1000 * 60 * 60 * 4}`, // every 4 hours
);

// Max concurrent readdir/stat syscalls during the cleanup tree walk. The walk is
// Size of the libuv thread pool backing every `fs.promises` call. Node's own
// default is 4; the runtime reads this from the environment at startup, so this
// constant only mirrors it for sizing decisions here.
export const UV_THREADPOOL_SIZE =
  +env.varOrDefault('UV_THREADPOOL_SIZE', '4') || 4;

// dominated by directory-traversal I/O latency on large, deeply-sharded caches;
// raising this hides that latency (parallel traversal) at the cost of more
// concurrent filesystem load. Lower it if the walk contends with request I/O.
//
// The default is derived from the libuv thread pool rather than fixed, because
// that pool is the resource actually being contended. Every `fs.promises` call
// -- each walk `stat()`, and every filesystem operation on the request path --
// is served by it, and it is small by default (`UV_THREADPOOL_SIZE`, 4).
//
// A fixed default cannot be safe across deployments: 64 is 16x oversubscribed
// against a stock pool, and on a host that raises the pool to 64 it lets a
// single worker consume all of it. Several workers run concurrently (chunk data
// plus one per staging directory), so they must each stay well under the pool
// size for the total to leave room for request handling.
//
// /16 keeps the total for a typical four-worker deployment at a quarter of the
// pool. That is deliberately conservative: an over-large value degrades the
// service in a way that is hard to read (the event loop and CPU stay healthy
// while the process cannot answer HTTP at all), whereas an over-small value
// only makes cleanup slower. Raise it if cleanup cannot keep up and the pool
// has headroom.
export const FS_CLEANUP_WORKER_WALK_CONCURRENCY = +env.varOrDefault(
  'FS_CLEANUP_WORKER_WALK_CONCURRENCY',
  `${Math.max(1, Math.floor(UV_THREADPOOL_SIZE / 16))}`,
);

// Cache TTL for the SQLite worker's getDebugInfo response. The /ar-io/admin/debug
// endpoint runs ~8 unfiltered COUNT(*) scans plus aggregation across new and
// stable data items, which can monopolize the single debug worker thread when
// polled frequently (e.g. by clickhouse-auto-import). Setting > 0 caches the
// computed snapshot for this many milliseconds. Set to 0 to disable.
export const GET_DEBUG_INFO_CACHE_TTL_MS = env.nonNegativeIntOrDefault(
  'GET_DEBUG_INFO_CACHE_TTL_MS',
  5 * 60 * 1000, // 5 minutes
);

//
// GraphQL
//

export const TAG_SELECTIVITY = JSON.parse(
  env.varOrDefault(
    'TAG_SELECTIVITY',
    JSON.stringify({
      'Parent-Folder-Id': 20,
      Message: 20,
      'Drive-Id': 10,
      Process: 10,
      Recipient: 10,
      'App-Name': -10,
      'Content-Type': -10,
      'Data-Protocol': -10,
    }),
  ),
) as Record<string, number>;

// ClickHouse
export const CLICKHOUSE_URL = env.varOrUndefined('CLICKHOUSE_URL');
export const CLICKHOUSE_USER = env.varOrUndefined('CLICKHOUSE_USER');
export const CLICKHOUSE_PASSWORD = env.varOrUndefined('CLICKHOUSE_PASSWORD');

// When true, GraphQL queries restrict the SQLite fallback to heights above
// ClickHouse's max indexed height (minus a safety buffer) so the two stores
// don't both scan the same range. Disabled by default.
export const CLICKHOUSE_SQLITE_MIN_HEIGHT_ENABLED =
  env.varOrDefault('CLICKHOUSE_SQLITE_MIN_HEIGHT_ENABLED', 'false') === 'true';

// Heights below (clickhouseMax - buffer) are considered safely covered by
// ClickHouse. The buffer guards against partially ingested recent blocks.
export const CLICKHOUSE_SQLITE_MIN_HEIGHT_BUFFER = +env.varOrDefault(
  'CLICKHOUSE_SQLITE_MIN_HEIGHT_BUFFER',
  '10',
);

// TTL for the cached ClickHouse max-height lookup used by the boundary
// optimization above.
export const CLICKHOUSE_MAX_HEIGHT_CACHE_TTL_SECONDS = +env.varOrDefault(
  'CLICKHOUSE_MAX_HEIGHT_CACHE_TTL_SECONDS',
  '60',
);

// Timeout for ClickHouse queries. Applied both as the server-side
// max_execution_time and as the client-side HTTP request_timeout (with a
// small buffer so the server's timeout error surfaces before the client
// aborts).
export const CLICKHOUSE_QUERY_TIMEOUT_SECONDS = +env.varOrDefault(
  'CLICKHOUSE_QUERY_TIMEOUT_SECONDS',
  '3',
);

// Per-query `max_rows_to_read` applied to GraphQL queries against the
// ClickHouse `transactions` table. Acts as a hard guardrail against
// unintended full scans: if the planner falls back to a full-table scan
// (e.g., a skip index regressed, a projection shadows the main table, or
// a query is written without an indexable predicate), ClickHouse throws
// `Code: 158` instead of burning through the whole table.
export const CLICKHOUSE_GQL_MAX_ROWS_TO_READ = env.positiveIntOrDefault(
  'CLICKHOUSE_GQL_MAX_ROWS_TO_READ',
  10_000_000,
);

// Multiplier applied to `pageSize + 1` to size the inner LIMIT in the
// GQL transactions query. The inner SELECT enables ClickHouse's read-
// in-order early termination (a plain `ORDER BY pk LIMIT N` is what
// the planner can short-circuit; an intervening `LIMIT 1 BY` blocks
// it). The outer `LIMIT 1 BY` then dedupes unmerged
// ReplacingMergeTree versions.
//
// When a region of the table has more unmerged versions per PK than this
// covers, the deduped inner window yields fewer than `pageSize + 1` unique
// rows even though more matches exist. The query detects that (the inner
// window came back full) and continues from the last unique row's cursor;
// id lookups, which have no order to continue from, retry with 4x the
// headroom instead (see queryChTransactionRows).
export const CLICKHOUSE_GQL_DEDUPE_HEADROOM = env.positiveIntOrDefault(
  'CLICKHOUSE_GQL_DEDUPE_HEADROOM',
  4,
);

// Gate for routing owner-filtered GraphQL `transactions` queries through
// `owner_projection` (plus the reactive height-windowing fallback on
// `max_rows_to_read`). The main `transactions` table is height-ordered, so a
// sparse owner's rows scatter across millions of granules and finding a page
// can trip the row cap; the owner-ordered projection seeks straight to the
// owner's slice instead. Disabled by default for staged rollout — when off,
// owner queries plan exactly as before.
export const CLICKHOUSE_GQL_OWNER_PROJECTION_ROUTING_ENABLED =
  env.varOrDefault(
    'CLICKHOUSE_GQL_OWNER_PROJECTION_ROUTING_ENABLED',
    'false',
  ) === 'true';

// Gate for resolving GraphQL `ids` and `bundledIn` parent ids through the
// ClickHouse `transaction_ids` lookup table, then reading `transactions` by
// primary key. Without it an id lookup relies on `id_bloom`, whose cost grows
// with the table (~4M rows per id at ~400M rows), and `bundledIn` has no index.
// Enable only once `transaction_ids` is backfilled (see
// src/database/clickhouse/schema.sql): an id missing from the lookup table is
// treated as absent from ClickHouse. Disabled by default.
export const CLICKHOUSE_GQL_ID_LOOKUP_ENABLED =
  env.varOrDefault('CLICKHOUSE_GQL_ID_LOOKUP_ENABLED', 'false') === 'true';

// Comma-separated allowlist of `Entity-Type` tag values for which owner-filtered
// GQL queries use owner_projection routing (only consulted when
// CLICKHOUSE_GQL_OWNER_PROJECTION_ROUTING_ENABLED is true). These are the
// ArDrive entity types whose per-owner result set is small, so the projection's
// in-memory sort (read-in-order is disabled to use the projection) is cheap. A
// query qualifies only when it carries an `Entity-Type` filter whose values are
// ALL in this list — so `file` (millions per owner → an expensive full sort
// re-done every page), bare-owner queries, and owner+other-tag queries are
// excluded and keep planning as before. Large-result queries want the dedicated
// owner-ordered table instead.
export const CLICKHOUSE_GQL_OWNER_PROJECTION_ENTITY_TYPES = env
  .varOrDefault(
    'CLICKHOUSE_GQL_OWNER_PROJECTION_ENTITY_TYPES',
    'drive,folder,snapshot',
  )
  .split(',')
  .map((value) => value.trim())
  .filter((value) => value.length > 0);

// Circuit breaker around the SQLite leg of the composite GQL transactions
// query. ClickHouse and SQLite run in parallel; an open breaker degrades
// responses to ClickHouse-only results instead of dragging the caller down
// with a slow or unhealthy SQLite. The ClickHouse leg is governed by its
// own `max_execution_time` and `max_rows_to_read` and propagates errors
// to the caller — the breaker only covers SQLite.
export const CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_TIMEOUT_MS =
  env.positiveIntOrDefault(
    'CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_TIMEOUT_MS',
    5_000,
  );
export const CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_ERROR_THRESHOLD_PERCENTAGE =
  env.positiveIntOrDefault(
    'CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_ERROR_THRESHOLD_PERCENTAGE',
    80,
  );
export const CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_ROLLING_COUNT_TIMEOUT_MS =
  env.positiveIntOrDefault(
    'CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_ROLLING_COUNT_TIMEOUT_MS',
    60 * 1_000,
  );
export const CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_RESET_TIMEOUT_MS =
  env.positiveIntOrDefault(
    'CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_RESET_TIMEOUT_MS',
    30 * 1_000,
  );

/**
 * Toggle the ClickHouse streaming pipeline for the unstable head. When
 * enabled, indexed blocks / transactions / data items are streamed into
 * `new_blocks` / `new_transactions` so the unstable head is queryable
 * from CH directly instead of only from SQLite. The stable Parquet
 * pipeline is unchanged — once a row stabilizes it lands in
 * `transactions` and the unstable copy ages out via TTL.
 *
 * Default: false. Safe to flip without coordinating with Parquet.
 */
export const CLICKHOUSE_STREAMING_ENABLED =
  env.varOrDefault('CLICKHOUSE_STREAMING_ENABLED', 'false') === 'true';

/**
 * Maximum rows buffered before the streamer issues a bulk INSERT. The
 * time-based flush ({@link CLICKHOUSE_STREAMER_FLUSH_INTERVAL_MS})
 * ensures rows aren't held indefinitely when ingest is slow.
 *
 * Default: 500.
 */
export const CLICKHOUSE_STREAMER_BATCH_SIZE = env.positiveIntOrDefault(
  'CLICKHOUSE_STREAMER_BATCH_SIZE',
  500,
);

/**
 * Time-based flush interval (ms). Rows queued shorter than this still
 * flush at this cadence, capping unstable-head latency at the configured
 * value (plus the bulk-insert RTT).
 *
 * Default: 1000 ms.
 */
export const CLICKHOUSE_STREAMER_FLUSH_INTERVAL_MS = env.positiveIntOrDefault(
  'CLICKHOUSE_STREAMER_FLUSH_INTERVAL_MS',
  1_000,
);

/**
 * Hard cap on the streamer's in-memory buffer. Once exceeded, the
 * streamer drops oldest rows to keep memory bounded under sustained CH
 * unavailability. Drops are logged + metric'd; the missing rows will
 * land via the stable Parquet pipeline once they stabilize.
 *
 * Default: 10 000.
 */
export const CLICKHOUSE_STREAMER_QUEUE_MAX_SIZE = env.positiveIntOrDefault(
  'CLICKHOUSE_STREAMER_QUEUE_MAX_SIZE',
  10_000,
);

/**
 * When true, the GraphQL composite layer skips the SQLite leg entirely.
 * Pairs with {@link CLICKHOUSE_STREAMING_ENABLED} for operators who want
 * CH to be the sole read path: streaming covers the unstable head,
 * Parquet covers stable, and SQLite stays write-only (still feeds the
 * Parquet export → stable pipeline). When false (default), SQLite
 * remains as a degraded-mode fallback governed by
 * {@link CLICKHOUSE_SQLITE_FALLBACK_CIRCUIT_BREAKER_TIMEOUT_MS}.
 */
export const CLICKHOUSE_GQL_SKIP_SQLITE_READS =
  env.varOrDefault('CLICKHOUSE_GQL_SKIP_SQLITE_READS', 'false') === 'true';

/**
 * Circuit-breaker timeout (ms) for the SQLite leg when streaming is
 * enabled. In that mode CH-unstable covers the live tip and SQLite is a
 * last-resort fallback for outages — a tight timeout keeps GraphQL
 * responsive when CH itself is healthy. Distinct from
 * `CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_TIMEOUT_MS` (which sizes for SQLite
 * being on the critical path) so operators running both modes on
 * different nodes don't have to choose one envelope.
 *
 * Default: 250 ms.
 */
export const CLICKHOUSE_SQLITE_FALLBACK_CIRCUIT_BREAKER_TIMEOUT_MS =
  env.positiveIntOrDefault(
    'CLICKHOUSE_SQLITE_FALLBACK_CIRCUIT_BREAKER_TIMEOUT_MS',
    250,
  );

//
// Healthchecks
//

export const MAX_EXPECTED_DATA_ITEM_INDEXING_INTERVAL_SECONDS_STRING =
  env.varOrUndefined('MAX_EXPECTED_DATA_ITEM_INDEXING_INTERVAL_SECONDS');

export const MAX_EXPECTED_DATA_ITEM_INDEXING_INTERVAL_SECONDS =
  MAX_EXPECTED_DATA_ITEM_INDEXING_INTERVAL_SECONDS_STRING !== undefined
    ? +MAX_EXPECTED_DATA_ITEM_INDEXING_INTERVAL_SECONDS_STRING
    : undefined;

//
// ArNS and sandboxing
//

// Parse comma-separated apex ArNS names (positionally matched to root hosts)
const APEX_ARNS_NAMES_RAW = env.varOrUndefined('APEX_ARNS_NAME');
const APEX_ARNS_NAMES: string[] = (APEX_ARNS_NAMES_RAW ?? '')
  .split(',')
  .map((s) => s.trim());

/**
 * Root host entries for ArNS resolution, parsed from the comma-separated
 * `ARNS_ROOT_HOST` env var. Each entry includes:
 * - `host` — the root domain (e.g., "arweave.dev")
 * - `subdomainLength` — extra subdomain components in the host itself
 * - `apexName` — optional ArNS name to resolve at the root path, from
 *   `APEX_ARNS_NAME`. A single value applies to all hosts; comma-separated
 *   values are mapped positionally. An empty positional slot means no apex.
 */
export const ARNS_ROOT_HOSTS: {
  host: string;
  subdomainLength: number;
  apexName?: string;
}[] = (() => {
  const hosts = (env.varOrUndefined('ARNS_ROOT_HOST') ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h !== '');

  // Fail fast if more apex names than hosts — likely a misconfiguration
  if (APEX_ARNS_NAMES.length > 1 && APEX_ARNS_NAMES.length > hosts.length) {
    throw new Error(
      `APEX_ARNS_NAME has ${APEX_ARNS_NAMES.length} entries but ` +
        `ARNS_ROOT_HOST has only ${hosts.length}. ` +
        'Each apex name must map to a root host.',
    );
  }

  return hosts.map((host, i) => {
    // Single apex name → apply to all hosts (backward compat).
    // Multiple → positional match. Empty string → no apex for that host.
    const positionalApex =
      APEX_ARNS_NAMES.length === 1 ? APEX_ARNS_NAMES[0] : APEX_ARNS_NAMES[i];
    return {
      host,
      subdomainLength: host.split('.').length - 2,
      apexName:
        positionalApex !== undefined && positionalApex !== ''
          ? positionalApex
          : undefined,
    };
  });
})();

/** Primary root host (first in list) for backward compatibility and identity. */
export const ARNS_ROOT_HOST = ARNS_ROOT_HOSTS[0]?.host;

/** Sorted by descending host length for longest-suffix matching. */
const ARNS_ROOT_HOSTS_BY_LENGTH = [...ARNS_ROOT_HOSTS].sort(
  (a, b) => b.host.length - a.host.length,
);

/**
 * Find the root host entry matching a request hostname. Uses longest-suffix
 * matching to correctly distinguish hosts like "foo.example.com" from
 * "example.com". Returns the matched entry (including `apexName`) or undefined.
 */
export function matchArnsRootHost(
  hostname: string,
  hosts: {
    host: string;
    subdomainLength: number;
    apexName?: string;
  }[] = ARNS_ROOT_HOSTS_BY_LENGTH,
): { host: string; subdomainLength: number; apexName?: string } | undefined {
  for (const entry of hosts) {
    if (hostname === entry.host || hostname.endsWith('.' + entry.host)) {
      return entry;
    }
  }
  return undefined;
}

// Warn if TRUSTED_GATEWAYS_URLS contains any of this gateway's ArNS root hosts
for (const rootHostEntry of ARNS_ROOT_HOSTS) {
  for (const url of Object.keys(TRUSTED_GATEWAYS_URLS)) {
    try {
      const hostname = new URL(url).hostname;
      if (hostname === rootHostEntry.host) {
        logger.warn(
          `TRUSTED_GATEWAYS_URLS contains this gateway's own ARNS_ROOT_HOST (${rootHostEntry.host}). ` +
            'This creates a self-forwarding loop. Remove it from TRUSTED_GATEWAYS_URLS.',
        );
      }
    } catch {
      /* URL already validated above */
    }
  }
}

// The protocol to use for sandboxing redirects (defaults to https)
export const SANDBOX_PROTOCOL = env.varOrUndefined('SANDBOX_PROTOCOL');

//
// AR.IO network
//

// The wallet for this gateway
export const AR_IO_WALLET = env.varOrUndefined('AR_IO_WALLET');

export { AR_IO_NODE_RELEASE } from './release.js';

//
// Apex domain customization
//

export const APEX_TX_ID = env.varOrUndefined('APEX_TX_ID');

export const APEX_ARNS_NAME = APEX_ARNS_NAMES_RAW;
if (APEX_TX_ID !== undefined && APEX_ARNS_NAME !== undefined) {
  throw new Error(
    'APEX_TX_ID and APEX_ARNS_NAME are mutually exclusive but both are set.',
  );
}
if (APEX_ARNS_NAME !== undefined && ARNS_ROOT_HOST === undefined) {
  throw new Error('ARNS_ROOT_HOST must be defined when APEX_ARNS_NAME is used');
}

//
// ArNS 404 customization
//

export const ARNS_NOT_FOUND_TX_ID = env.varOrUndefined('ARNS_NOT_FOUND_TX_ID');

export const ARNS_NOT_FOUND_ARNS_NAME = env.varOrDefault(
  'ARNS_NOT_FOUND_ARNS_NAME',
  'unregistered_arns',
);

//
// Header caching
//

// Cache type (lmdb, fs, or redis - defaults to redis in docker-compose.yaml)
export const CHAIN_CACHE_TYPE = env.varOrDefault('CHAIN_CACHE_TYPE', 'lmdb');

// Whether or not to cleanup filesystem header cache files
export const ENABLE_FS_HEADER_CACHE_CLEANUP =
  env.varOrDefault('ENABLE_FS_HEADER_CACHE_CLEANUP', 'false') === 'true';

//
// Chunk data caching
//

// Whether or not to cleanup filesystem chunk cache files
export const ENABLE_CHUNK_DATA_CACHE_CLEANUP =
  env.varOrDefault('ENABLE_CHUNK_DATA_CACHE_CLEANUP', 'true') === 'true';

// The threshold in seconds to cleanup the filesystem chunk data cache
export const CHUNK_DATA_CACHE_CLEANUP_THRESHOLD = +env.varOrDefault(
  'CHUNK_DATA_CACHE_CLEANUP_THRESHOLD',
  `${60 * 60 * 4}`, // 4 hours by default
);

// Disk-pressure watermarks for the chunk data cache cleanup walk. The three
// watermarks below are opt-in and 0 by default, which keeps the pure age-based
// behavior: the worker only consults filesystem usage when at least one of them
// is set. CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS is not a watermark but the
// floor they escalate against, and it carries a non-zero default; it only takes
// effect once one of the watermarks turns escalation on.
//
// Without them the walk runs unconditionally, which on a large cache atop
// spinning storage means it never stops: a tree with tens of millions of
// inodes cannot be traversed within FS_CLEANUP_WORKER_RESTART_PAUSE_DURATION,
// so a pass never completes and the device stays saturated even when the
// filesystem has ample free space. Mirrors the equivalent settings on the
// contiguous data cache.

// Skip the cleanup walk entirely while usage is below this percent (0 disables
// skipping, i.e. always walk). This is the setting that lets a healthy disk
// avoid the walk altogether.
export const CHUNK_DATA_CACHE_LOW_WATERMARK_PERCENT = env.percentOrDefault(
  'CHUNK_DATA_CACHE_LOW_WATERMARK_PERCENT',
  0,
);

// Escalate to aggressive cleanup at/above this percent, draining back to the
// low watermark (0 disables).
export const CHUNK_DATA_CACHE_HIGH_WATERMARK_PERCENT = env.percentOrDefault(
  'CHUNK_DATA_CACHE_HIGH_WATERMARK_PERCENT',
  0,
);

// Force aggressive cleanup when free space drops below this many bytes,
// regardless of percent watermarks (0 disables).
export const CHUNK_DATA_CACHE_MIN_FREE_BYTES = env.nonNegativeIntOrDefault(
  'CHUNK_DATA_CACHE_MIN_FREE_BYTES',
  0,
);

// Hard floor under aggressive cleanup: never evict chunk data younger than
// this, however tight disk pressure gets.
export const CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS =
  env.nonNegativeIntOrDefault(
    'CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS',
    60 * 60, // 1 hour
  );

// Fail fast on a watermark pair that can never drain. The worker latches into
// the aggressive regime at the high watermark and only clears below the low one,
// so a low watermark at or above the high one leaves it latched permanently.
// A low watermark of 0 is fine: the latch has an explicit escape for it.
if (
  CHUNK_DATA_CACHE_LOW_WATERMARK_PERCENT > 0 &&
  CHUNK_DATA_CACHE_HIGH_WATERMARK_PERCENT > 0 &&
  CHUNK_DATA_CACHE_LOW_WATERMARK_PERCENT >=
    CHUNK_DATA_CACHE_HIGH_WATERMARK_PERCENT
) {
  throw new Error(
    'CHUNK_DATA_CACHE_LOW_WATERMARK_PERCENT must be below ' +
      'CHUNK_DATA_CACHE_HIGH_WATERMARK_PERCENT when both are enabled, got: ' +
      `${CHUNK_DATA_CACHE_LOW_WATERMARK_PERCENT} >= ${CHUNK_DATA_CACHE_HIGH_WATERMARK_PERCENT}`,
  );
}

// Whether or not to cleanup dead symlinks in chunk cache directories
export const ENABLE_CHUNK_SYMLINK_CLEANUP =
  env.varOrDefault('ENABLE_CHUNK_SYMLINK_CLEANUP', 'true') === 'true';

// The interval in seconds to run dead symlink cleanup (default: 24 hours)
export const CHUNK_SYMLINK_CLEANUP_INTERVAL = +env.varOrDefault(
  'CHUNK_SYMLINK_CLEANUP_INTERVAL',
  `${60 * 60 * 24}`, // 24 hours by default
);

// Chunk data cache cleanup INDEX (ADR 005). When enabled, each cached chunk
// records {data_root, size, last_write, last_access, tier} in a SQLite index at
// write time, and a disk-pressure evictor reclaims by querying the (SSD-backed)
// DB instead of walking the HDD-backed chunk tree. Mirrors the contiguous data
// cache index below, and uses the same LOW/HIGH_WATERMARK_PERCENT +
// MIN_FREE_BYTES thresholds above.
export const ENABLE_CHUNK_DATA_CACHE_INDEX =
  env.varOrDefault('ENABLE_CHUNK_DATA_CACHE_INDEX', 'false') === 'true';

// How often the index-driven evictor checks disk pressure (ms).
export const CHUNK_DATA_CACHE_INDEX_EVICTION_INTERVAL_MS =
  env.positiveIntOrDefault(
    'CHUNK_DATA_CACHE_INDEX_EVICTION_INTERVAL_MS',
    60000,
  );

// Max index rows considered (and chunks unlinked) per batch within a sweep.
// Concurrent data-root directory removals per eviction batch. DERIVED from
// UV_THREADPOOL_SIZE rather than fixed, because every fs.rm(recursive) occupies
// a libuv thread for the whole walk-and-unlink: a hard-coded 50 takes the
// entire pool on a stock node (UV_THREADPOOL_SIZE defaults to 4) and queues
// every chunk read behind it -- on a device that is, by definition, already
// saturated when the evictor is running. Same shape as
// FS_CLEANUP_WORKER_WALK_CONCURRENCY, one eighth of the pool rather than a
// sixteenth because these are removals rather than a sustained walk.
export const CHUNK_DATA_CACHE_INDEX_UNLINK_CONCURRENCY =
  env.positiveIntOrDefault(
    'CHUNK_DATA_CACHE_INDEX_UNLINK_CONCURRENCY',
    Math.max(1, Math.floor(UV_THREADPOOL_SIZE / 8)),
  );

export const CHUNK_DATA_CACHE_INDEX_EVICTION_BATCH_SIZE =
  env.positiveIntOrDefault('CHUNK_DATA_CACHE_INDEX_EVICTION_BATCH_SIZE', 1000);

// Bytes the evictor aims to free per eviction batch. Chunk eviction has to be
// SIZE-AWARE, not purely coldest-first: the median data_root holds ~2 chunks
// (~512 KiB), so a coldest-first batch of N rows can free almost nothing while
// still paying N index reads and N unlinks. Evicting toward a byte target
// instead lets a sweep make real progress against disk pressure.
export const CHUNK_DATA_CACHE_INDEX_EVICTION_TARGET_BYTES =
  env.nonNegativeIntOrDefault(
    'CHUNK_DATA_CACHE_INDEX_EVICTION_TARGET_BYTES',
    1073741824, // 1 GiB
  );

// Whether to refresh a cached chunk's last_access on cache HITS. On => LRU
// eviction; off => FIFO by cache-write time. Operators fronted by an edge cache
// see only a fraction of reads at the core, so the recency signal is weak
// there and turning this off avoids the extra index writes.
export const CHUNK_DATA_CACHE_INDEX_UPDATE_ON_READ =
  env.varOrDefault('CHUNK_DATA_CACHE_INDEX_UPDATE_ON_READ', 'true') === 'true';

// One-time backfill/reconciler: on startup, walk the existing on-disk chunk
// cache once and seed index rows for chunks not already tracked
// (insert-if-absent, so live entries are untouched). Needed to adopt a
// pre-existing cache that predates the index; enable once, then disable. The
// walk is HDD-bound and runs in the background without blocking startup.
export const ENABLE_CHUNK_DATA_CACHE_INDEX_BACKFILL =
  env.varOrDefault('ENABLE_CHUNK_DATA_CACHE_INDEX_BACKFILL', 'false') ===
  'true';

// Rows buffered per backfill insert transaction.
export const CHUNK_DATA_CACHE_INDEX_BACKFILL_BATCH_SIZE =
  env.positiveIntOrDefault('CHUNK_DATA_CACHE_INDEX_BACKFILL_BATCH_SIZE', 2000);

// RESERVED / CURRENTLY INERT -- the "hybrid tail" knobs from ADR 005
// Departure 2. The idea is to leave data roots with only a handful of chunks
// (a long tail that the index would track at a poor bytes-per-row ratio) to the
// filesystem-walk cleanup worker, and index only the large roots. Nothing reads
// these two values yet: the knobs exist so the shape is settled and the
// deployment surface is stable, but ENABLING THE FLAG DOES NOTHING TODAY.
// Wire the behavior before documenting it as functional.
export const ENABLE_CHUNK_DATA_CACHE_INDEX_HYBRID_TAIL =
  env.varOrDefault('ENABLE_CHUNK_DATA_CACHE_INDEX_HYBRID_TAIL', 'false') ===
  'true';

// RESERVED / CURRENTLY INERT (see above): the chunk count at or below which a
// data root would be treated as "tail" and left to the filesystem walk.
export const CHUNK_DATA_CACHE_INDEX_HYBRID_TAIL_CHUNK_THRESHOLD =
  env.positiveIntOrDefault(
    'CHUNK_DATA_CACHE_INDEX_HYBRID_TAIL_CHUNK_THRESHOLD',
    100,
  );

// NOTE: the eviction age floor for this index
// (CHUNK_DATA_CACHE_INDEX_MIN_AGE_SECONDS) is DERIVED, not read from the
// environment, and is declared further down alongside the chunk ingest cache
// settings it depends on. See "Chunk data cache index eviction age floor".

//
// Contiguous data caching
//

// The threshold in seconds to cleanup the filesystem contiguous data cache
export const CONTIGUOUS_DATA_CACHE_CLEANUP_THRESHOLD = env.varOrDefault(
  'CONTIGUOUS_DATA_CACHE_CLEANUP_THRESHOLD',
  '',
);

// Whether to sweep orphaned files out of the download staging directories
// (`data/contiguous/tmp`, `data/tmp/ans-104`, `data/tmp/data-root`).
//
// `FsDataStore` writes every cache entry to a random temp path first, then
// renames it into the content-addressed blob tree on success (or unlinks it on
// failure). A temp file that outlives its request is therefore always garbage:
// it was abandoned by a process crash, a pipeline that never settled, or a
// failed unlink.
//
// Nothing else reclaims those files. The index-driven evictor deletes by
// content hash (`data/<hh>/<hh>/<hash>`), and the backfill reconciler only
// walks the blob tree — neither can see the staging directory. The filesystem
// cleanup worker covers it only incidentally, via its `data/contiguous` parent
// path, and that worker is not constructed when the cache index is enabled. So
// switching to the index evictor silently removes the staging directory's only
// garbage collector, and orphans accumulate without bound.
//
// This sweeper runs regardless of which eviction strategy is in use.
export const ENABLE_CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP =
  env.varOrDefault('ENABLE_CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP', 'true') ===
  'true';

// Age in seconds past which a file in the staging directory is considered
// orphaned. Must comfortably exceed the longest legitimate single cache write:
// a slow, large upstream fetch can hold a temp file open for a long time, and
// deleting one in flight loses that entry (the rename then fails and the
// request falls back to upstream).
export const CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP_THRESHOLD = +env.varOrDefault(
  'CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP_THRESHOLD',
  `${60 * 60 * 6}`, // 6 hours
);

// The delay in seconds before the first contiguous data cache cleanup runs.
// The delay gives the metadata cache time to populate so that eviction
// decisions reflect recent access rather than cold-start defaults. When unset,
// this falls back to CONTIGUOUS_DATA_CACHE_CLEANUP_THRESHOLD (see system.ts).
// Note: this timer is not persisted, so it restarts on every process restart.
export const CONTIGUOUS_DATA_CACHE_CLEANUP_INITIAL_DELAY = env.varOrDefault(
  'CONTIGUOUS_DATA_CACHE_CLEANUP_INITIAL_DELAY',
  '',
);

// The threshold in seconds to cleanup data associated with prefered ArNS from
// the filesystem contiguous data cache
export const PREFERRED_ARNS_CONTIGUOUS_DATA_CACHE_CLEANUP_THRESHOLD =
  +env.varOrDefault(
    'PREFERRED_ARNS_CONTIGUOUS_DATA_CACHE_CLEANUP_THRESHOLD',
    `${60 * 60 * 24 * 30}`, // 30 days
  );

// Disk-pressure watermarks for the contiguous data cache cleanup worker. All are
// opt-in: with the defaults below the worker behaves exactly as before (pure
// age-based TTL). Percentages are of the filesystem holding the cache.
//
// Below the low watermark the worker skips cleanup entirely so the cache can grow
// to fill available disk. Between the watermarks it runs normal age-based cleanup.
// At/above the high watermark (or when free space drops below the min-free floor)
// it progressively tightens the effective TTL until usage falls back below the
// low watermark, never evicting data younger than the aggressive min-age floor.
export const CONTIGUOUS_DATA_CACHE_LOW_WATERMARK_PERCENT = +env.varOrDefault(
  'CONTIGUOUS_DATA_CACHE_LOW_WATERMARK_PERCENT',
  '0',
);

export const CONTIGUOUS_DATA_CACHE_HIGH_WATERMARK_PERCENT = +env.varOrDefault(
  'CONTIGUOUS_DATA_CACHE_HIGH_WATERMARK_PERCENT',
  '0',
);

// Hard guardrail: if free bytes on the cache filesystem fall below this, force
// maximum-pressure cleanup regardless of the watermark percentages. Protects the
// shared volume (SQLite DBs/WAL/logs) from ENOSPC. 0 disables the guardrail.
export const CONTIGUOUS_DATA_CACHE_MIN_FREE_BYTES = +env.varOrDefault(
  'CONTIGUOUS_DATA_CACHE_MIN_FREE_BYTES',
  '0',
);

// Absolute floor (seconds) for aggressive cleanup: never evict data younger than
// this even under maximum disk pressure. Protects freshly written / hot data.
export const CONTIGUOUS_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS =
  +env.varOrDefault(
    'CONTIGUOUS_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS',
    `${60 * 60}`, // 1 hour
  );

// Contiguous data cache cleanup INDEX (PE-9131). When enabled, each cached blob
// records {hash, size, cached_at, tier} in a SQLite index (data.db) at cache
// time, and a disk-pressure evictor reclaims by querying "oldest N in tier T"
// from the (SSD-backed) DB instead of walking the HDD-backed cache tree. Uses
// the same LOW/HIGH_WATERMARK_PERCENT + MIN_FREE_BYTES thresholds above.
// Complements/replaces the filesystem-walk cleanup worker on large HDD caches.
export const ENABLE_CONTIGUOUS_DATA_CACHE_INDEX =
  env.varOrDefault('ENABLE_CONTIGUOUS_DATA_CACHE_INDEX', 'false') === 'true';

// How often the index-driven evictor checks disk pressure (ms).
export const CONTIGUOUS_DATA_CACHE_INDEX_EVICTION_INTERVAL_MS =
  +env.varOrDefault(
    'CONTIGUOUS_DATA_CACHE_INDEX_EVICTION_INTERVAL_MS',
    '60000',
  );

// Max index rows evicted (and blobs unlinked) per batch within a sweep.
export const CONTIGUOUS_DATA_CACHE_INDEX_EVICTION_BATCH_SIZE =
  +env.varOrDefault('CONTIGUOUS_DATA_CACHE_INDEX_EVICTION_BATCH_SIZE', '1000');

// Concurrent blob unlinks per eviction batch. DERIVED from UV_THREADPOOL_SIZE
// for the same reason as CHUNK_DATA_CACHE_INDEX_UNLINK_CONCURRENCY: every
// unlink occupies a libuv thread, so a hard-coded 50 takes the entire pool on a
// stock node (UV_THREADPOOL_SIZE defaults to 4) and queues every other file
// operation behind it -- on a device that is, by definition, already saturated
// when the evictor is running.
export const CONTIGUOUS_DATA_CACHE_INDEX_UNLINK_CONCURRENCY =
  env.positiveIntOrDefault(
    'CONTIGUOUS_DATA_CACHE_INDEX_UNLINK_CONCURRENCY',
    Math.max(1, Math.floor(UV_THREADPOOL_SIZE / 8)),
  );

// Batches per sweep. batchSize * this is the upper bound on unlinks issued by a
// single sweep, so it bounds how long one sweep can hold the disk and the pool.
export const CONTIGUOUS_DATA_CACHE_INDEX_MAX_BATCHES_PER_SWEEP =
  env.positiveIntOrDefault(
    'CONTIGUOUS_DATA_CACHE_INDEX_MAX_BATCHES_PER_SWEEP',
    50,
  );

// The most bytes (index sizes) one sweep evicts; 0 (the default) bounds a sweep
// only by MAX_BATCHES_PER_SWEEP. With EVICTION_INTERVAL_MS it paces eviction by
// bytes: on a copy-on-write filesystem such as btrfs, freeing a few hundred GB
// of large blobs in one sweep is a burst the disk pays for at the next commit.
// Ignored while free space is below CONTIGUOUS_DATA_CACHE_MIN_FREE_BYTES, so an
// emergency still evicts at full speed.
export const CONTIGUOUS_DATA_CACHE_INDEX_MAX_BYTES_PER_SWEEP =
  env.nonNegativeIntOrDefault(
    'CONTIGUOUS_DATA_CACHE_INDEX_MAX_BYTES_PER_SWEEP',
    0,
  );

// Whether to refresh a cache entry's last_access (and promote its tier on a
// preferred-ArNS read) on cache HITS. On => LRU eviction; off => FIFO by
// cache-write time. Operators without an edge cache see every read at the core,
// so they may set this off to avoid the extra index writes and accept FIFO.
export const CONTIGUOUS_DATA_CACHE_INDEX_UPDATE_ON_READ =
  env.varOrDefault('CONTIGUOUS_DATA_CACHE_INDEX_UPDATE_ON_READ', 'true') ===
  'true';

// One-time backfill/reconciler: on startup, walk the existing on-disk cache
// once and seed index rows for blobs not already tracked (insert-if-absent, so
// live entries are untouched). Needed to adopt a pre-existing cache that
// predates the index; enable once, then disable. The walk is HDD-bound and runs
// in the background without blocking startup.
export const ENABLE_CONTIGUOUS_DATA_CACHE_INDEX_BACKFILL =
  env.varOrDefault('ENABLE_CONTIGUOUS_DATA_CACHE_INDEX_BACKFILL', 'false') ===
  'true';

// Rows buffered per backfill insert transaction.
export const CONTIGUOUS_DATA_CACHE_INDEX_BACKFILL_BATCH_SIZE =
  +env.varOrDefault('CONTIGUOUS_DATA_CACHE_INDEX_BACKFILL_BATCH_SIZE', '2000');

// The set of full (not base or undernames) ArNS names to preferentially cache
export const PREFERRED_ARNS_NAMES = new Set(
  env.varOrDefault('PREFERRED_ARNS_NAMES', '').split(','),
);

// The set of base ArNS names to preferentially cache
export const PREFERRED_ARNS_BASE_NAMES = new Set(
  env.varOrDefault('PREFERRED_ARNS_BASE_NAMES', '').split(','),
);

//
// Webhooks
//

// The webhook target servers
export const WEBHOOK_TARGET_SERVERS_VALUE = env.varOrUndefined(
  'WEBHOOK_TARGET_SERVERS',
);
export const WEBHOOK_TARGET_SERVERS =
  WEBHOOK_TARGET_SERVERS_VALUE !== undefined
    ? WEBHOOK_TARGET_SERVERS_VALUE.split(',')
    : [];

// The index filter to use for webhooks
export const WEBHOOK_INDEX_FILTER_STRING = canonicalize(
  JSON.parse(env.varOrDefault('WEBHOOK_INDEX_FILTER', '{"never": true}')),
);
export const WEBHOOK_INDEX_FILTER = createFilter(
  JSON.parse(WEBHOOK_INDEX_FILTER_STRING),
  logger,
);

// Emit DATA_CACHED events via webhook (opt-in for content moderation sidecars)
export const WEBHOOK_EMIT_DATA_CACHED_EVENTS =
  env.varOrDefault('WEBHOOK_EMIT_DATA_CACHED_EVENTS', 'false') === 'true';

// Block filter to use for webhooks
export const WEBHOOK_BLOCK_FILTER_STRING = canonicalize(
  JSON.parse(env.varOrDefault('WEBHOOK_BLOCK_FILTER', '{"never": true}')),
);
export const WEBHOOK_BLOCK_FILTER = createFilter(
  JSON.parse(WEBHOOK_BLOCK_FILTER_STRING),
  logger,
);

//
// ArNS Resolution
//

export const AR_IO_SDK_LOG_LEVEL = env.varOrDefault(
  'AR_IO_SDK_LOG_LEVEL',
  'none',
);

export const ARNS_CACHE_TYPE = env.varOrDefault('ARNS_CACHE_TYPE', 'node');

// Amount of time that entries stay in the cache (ArNS record TTL still applies
// on top of this)
export const ARNS_CACHE_TTL_SECONDS = +env.varOrDefault(
  'ARNS_CACHE_TTL_SECONDS',
  `${60 * 60 * 24}`, // 24 hours
);

// The maximum amount of time to wait for resolution from the network process
// when a cached value can be served. When the timeout occurs, caches will
// still be refreshed in the background.
export const ARNS_CACHED_RESOLUTION_FALLBACK_TIMEOUT_MS = +env.varOrDefault(
  'ARNS_CACHED_RESOLUTION_FALLBACK_TIMEOUT_MS',
  '250',
);

export const ARNS_RESOLVER_OVERRIDE_TTL_SECONDS_STRING = env.varOrUndefined(
  'ARNS_RESOLVER_OVERRIDE_TTL_SECONDS',
);

export const ARNS_RESOLVER_ENFORCE_UNDERNAME_LIMIT =
  env.varOrDefault('ARNS_RESOLVER_ENFORCE_UNDERNAME_LIMIT', 'true') === 'true';

export const ARNS_RESOLVER_OVERRIDE_TTL_SECONDS =
  ARNS_RESOLVER_OVERRIDE_TTL_SECONDS_STRING !== undefined
    ? +ARNS_RESOLVER_OVERRIDE_TTL_SECONDS_STRING
    : undefined;

export const ARNS_CACHE_MAX_KEYS = +env.varOrDefault(
  'ARNS_CACHE_MAX_KEYS',
  '10000',
);

// Resolve ArNS names authoritatively from chain first (on-demand ANT lookups),
// falling back to a trusted-gateway hop only if the on-demand resolver fails.
// This makes each gateway self-sufficient rather than a client of a few trusted
// gateways (more decentralized) and reads the source of truth (the ANT record)
// instead of another gateway's possibly-stale cached answer. Operators can revert
// to the previous behavior with ARNS_RESOLVER_PRIORITY_ORDER=gateway,on-demand.
export const ARNS_RESOLVER_PRIORITY_ORDER = env
  .varOrDefault('ARNS_RESOLVER_PRIORITY_ORDER', 'on-demand,gateway')
  .split(',');

export const ARNS_COMPOSITE_RESOLVER_TIMEOUT_MS = +env.varOrDefault(
  'ARNS_COMPOSITE_RESOLVER_TIMEOUT_MS',
  '3000',
);

// Budget for the LAST resolver in the chain, which is allowed to run longer
// than the others because nothing follows it.
//
// Lowered from 30000 alongside the on-demand-first default above, because that
// flip is what makes this timeout user-visible. The gateway resolver is now
// last, so a name that does not exist costs the full on-demand attempt
// (bounded by ARNS_COMPOSITE_RESOLVER_TIMEOUT_MS, ~3s) and then the whole of
// this budget before 404ing. At 30000 that is a ~33s 404; measured on a
// production gateway running this order since 2026-06-08, and the reason that
// operator has overridden it to 5000 ever since. Real names are unaffected:
// on-demand resolves them first and never reaches this resolver.
export const ARNS_COMPOSITE_LAST_RESOLVER_TIMEOUT_MS = +env.varOrDefault(
  'ARNS_COMPOSITE_LAST_RESOLVER_TIMEOUT_MS',
  '5000',
);

export const ARNS_NAMES_CACHE_TTL_SECONDS = +env.varOrDefault(
  'ARNS_NAMES_CACHE_TTL_SECONDS',
  `${60 * 60}`, // 1 hour
);

export const ARNS_MAX_CONCURRENT_RESOLUTIONS = +env.varOrDefault(
  'ARNS_MAX_CONCURRENT_RESOLUTIONS',
  '1',
);

// Controls the maximum time allowed for requests to the ARIO network process
// (Solana RPC reads through `@ar.io/sdk`). By default, requests should
// resolve in less than 3 seconds, but we set to 60 seconds to account for
// the worst case scenario. If requests exceed this timeout, they are
// considered failed and may trigger the circuit breaker if the error
// threshold is reached.
export const ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_TIMEOUT_MS =
  +env.varOrDefault(
    'ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_TIMEOUT_MS',
    `${60 * 1000}`, // 60 seconds
  );

// Controls the percentage of failed requests to the ARIO network process
// that will trigger the circuit breaker to open. This is set to a relatively
// low threshold (30%) to compensate for the extended timeout configured above.
export const ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_ERROR_THRESHOLD_PERCENTAGE =
  +env.varOrDefault(
    'ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_ERROR_THRESHOLD_PERCENTAGE',
    '30', // 30% failure limit before circuit breaker opens
  );

// Defines the time window for tracking errors when retrieving ARIO network
// process state. The circuit breaker counts failures within this rolling time
// window to determine if the error threshold percentage has been exceeded.
export const ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_ROLLING_COUNT_TIMEOUT_MS =
  +env.varOrDefault(
    'ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_ROLLING_COUNT_TIMEOUT_MS',
    `${10 * 60 * 1000}`, // 10 minutes
  );

// Defines how long the circuit breaker stays in the open state after being
// triggered. During this period, all requests to the ARIO network process
// are rejected immediately. After this timeout expires, the circuit breaker
// transitions to half-open state to test if the upstream is responsive again.
export const ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS =
  +env.varOrDefault(
    'ARIO_PROCESS_DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS',
    `${20 * 60 * 1000}`, // 20 minutes
  );

export const ARNS_NAME_LIST_CACHE_MISS_REFRESH_INTERVAL_SECONDS =
  +env.varOrDefault(
    'ARNS_NAME_LIST_CACHE_MISS_REFRESH_INTERVAL_SECONDS',
    `${2 * 60}`, // 2 minutes
  );

/**
 * Page size used when walking the ArNS registry during name-cache hydration.
 *
 * This is a round-trip control, not a memory control. The Solana-backed
 * `getArNSRecords` has no server-side cursor: every call issues a full
 * `getProgramAccounts` scan of the ArNS program and then slices the result
 * client-side. A page size below the registry size therefore repeats that
 * scan once per page and discards all but one slice.
 *
 * Larger values are safe: a backend that caps the page server-side simply
 * returns fewer items plus a cursor, and the hydration loop continues as
 * before.
 */
export const ARNS_NAME_LIST_PAGE_SIZE = env.positiveIntOrDefault(
  'ARNS_NAME_LIST_PAGE_SIZE',
  10_000,
);

/**
 * Per-page fetch attempts made by the name-cache hydration loop.
 *
 * These sit on top of whatever the `ARIORead` implementation already does:
 * the Solana reader wraps every call in the SDK's `withRetry` (3 attempts),
 * so the effective worst case is `ARNS_NAME_LIST_MAX_RETRIES * 3` requests
 * for a single page -- and on that reader each request is a full
 * `getProgramAccounts` scan of the ArNS program. Lower it where the reader
 * already retries on your behalf.
 */
export const ARNS_NAME_LIST_MAX_RETRIES = env.positiveIntOrDefault(
  'ARNS_NAME_LIST_MAX_RETRIES',
  3,
);

export const ARNS_NAME_LIST_CACHE_HIT_REFRESH_INTERVAL_SECONDS =
  +env.varOrDefault(
    'ARNS_NAME_LIST_CACHE_HIT_REFRESH_INTERVAL_SECONDS',
    `${60 * 60}`, // 1 hour
  );

export const ARNS_ANT_STATE_CACHE_HIT_REFRESH_WINDOW_SECONDS =
  +env.varOrDefault(
    'ARNS_ANT_STATE_CACHE_HIT_REFRESH_WINDOW_SECONDS',
    `${30}`, // 30 seconds
  );

// TODO: support multiple gateway urls
export const TRUSTED_ARNS_GATEWAY_URL = env.varOrDefault(
  'TRUSTED_ARNS_GATEWAY_URL',
  'https://__NAME__.turbo-gateway.com',
);

export const TRUSTED_ARNS_RESOLVER_HOST_HEADER = env.varOrUndefined(
  'TRUSTED_ARNS_RESOLVER_HOST_HEADER',
);

//
// Mempool watcher
//

export const ENABLE_MEMPOOL_WATCHER =
  env.varOrDefault('ENABLE_MEMPOOL_WATCHER', 'false') === 'true';

//
// Datasets endpoint
//

export const ENABLE_DATASETS_ENDPOINT =
  env.varOrDefault('ENABLE_DATASETS_ENDPOINT', 'false') === 'true';

export const MEMPOOL_POLLING_INTERVAL_MS = +env.varOrDefault(
  'MEMPOOL_POLLING_INTERVAL_MS',
  '30000', // 30 seconds
);

//
// AWS settings
//

export const AWS_ACCESS_KEY_ID = env.varOrUndefined('AWS_ACCESS_KEY_ID');
export const AWS_SECRET_ACCESS_KEY = env.varOrUndefined(
  'AWS_SECRET_ACCESS_KEY',
);
// The session token is optional, but if it is set, it must be used
export const AWS_SESSION_TOKEN = env.varOrUndefined('AWS_SESSION_TOKEN');
export const AWS_REGION = env.varOrUndefined('AWS_REGION');
export const AWS_ENDPOINT = env.varOrUndefined('AWS_ENDPOINT');

export const AWS_S3_CONTIGUOUS_DATA_BUCKET = env.varOrUndefined(
  'AWS_S3_CONTIGUOUS_DATA_BUCKET',
);
export const AWS_S3_CONTIGUOUS_DATA_PREFIX = env.varOrUndefined(
  'AWS_S3_CONTIGUOUS_DATA_PREFIX',
);
export const AWS_S3_TURBO_CONTIGUOUS_DATA_BUCKET = env.varOrUndefined(
  'AWS_S3_TURBO_CONTIGUOUS_DATA_BUCKET',
);
export const AWS_S3_TURBO_CONTIGUOUS_DATA_PREFIX = env.varOrUndefined(
  'AWS_S3_TURBO_CONTIGUOUS_DATA_PREFIX',
);
export const AWS_ELASTICACHE_TURBO_HOST = env.varOrUndefined(
  'AWS_ELASTICACHE_TURBO_HOST',
);
export const AWS_ELASTICACHE_TURBO_USE_TLS =
  env.varOrDefault('AWS_ELASTICACHE_TURBO_USE_TLS', 'false') === 'true';

export const AWS_ELASTICACHE_TURBO_PORT = env.varOrUndefined(
  'AWS_ELASTICACHE_TURBO_PORT',
);

export const AWS_DYNAMODB_TURBO_REGION = env.varOrUndefined(
  'AWS_DYNAMODB_TURBO_REGION',
);

export const AWS_DYNAMODB_TURBO_ENDPOINT = env.varOrUndefined(
  'AWS_DYNAMODB_TURBO_ENDPOINT',
);

export const AWS_DYNAMODB_TURBO_ASSUME_ROLE_ARN = env.varOrUndefined(
  'AWS_DYNAMODB_TURBO_ASSUME_ROLE_ARN',
);

// Chunk data source specifically set-up for interoperability with
// the legacy arweave gateways
export const LEGACY_AWS_S3_CHUNK_DATA_BUCKET = env.varOrUndefined(
  'LEGACY_AWS_S3_CHUNK_DATA_BUCKET',
);

// Optional prefix for chunk data in the legacy S3 bucket, if omitted,
// the root of the bucket will be /{dataRoot}/{relativeOffset}
export const LEGACY_AWS_S3_CHUNK_DATA_PREFIX = env.varOrUndefined(
  'LEGACY_AWS_S3_CHUNK_DATA_PREFIX',
);

// Legacy S3 chunk data credentials (optional - falls back to main AWS credentials)
export const LEGACY_AWS_S3_ACCESS_KEY_ID = env.varOrUndefined(
  'LEGACY_AWS_S3_ACCESS_KEY_ID',
);
export const LEGACY_AWS_S3_SECRET_ACCESS_KEY = env.varOrUndefined(
  'LEGACY_AWS_S3_SECRET_ACCESS_KEY',
);
export const LEGACY_AWS_S3_REGION = env.varOrUndefined('LEGACY_AWS_S3_REGION');
export const LEGACY_AWS_S3_ENDPOINT = env.varOrUndefined(
  'LEGACY_AWS_S3_ENDPOINT',
);

//
// Development and testing
//

// Whether or not to bypass the header cache
export const SKIP_CACHE = env.varOrDefault('SKIP_CACHE', 'false') === 'true';

// Whether or not to bypass the data cache (read-through data cache) entirely:
// no reads from it, no writes to it, no background range caching.
//
// Prefer SKIP_DATA_CACHE_WRITES when the goal is to stop a full cache volume
// from growing: this flag also stops *serving* from the existing cache, so
// every request falls through to upstream, and it stops the cache index being
// populated (which is what the evictor needs in order to reclaim anything).
export const SKIP_DATA_CACHE =
  env.varOrDefault('SKIP_DATA_CACHE', 'false') === 'true';

// Whether to stop writing new entries to the contiguous data cache while
// continuing to serve reads from it.
//
// This is the "stop the bleeding" control for a cache volume under disk
// pressure. Unlike SKIP_DATA_CACHE it leaves the read path and the cache index
// intact, so cached data keeps being served and the index-driven evictor can
// keep reclaiming space. SKIP_DATA_CACHE implies this.
export const SKIP_DATA_CACHE_WRITES =
  env.varOrDefault('SKIP_DATA_CACHE_WRITES', 'false') === 'true' ||
  SKIP_DATA_CACHE;

//
// Negative data cache
//

export const NEGATIVE_CACHE_ENABLED =
  env.varOrDefault('NEGATIVE_CACHE_ENABLED', 'false') === 'true';
export const NEGATIVE_CACHE_MAX_SIZE = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_MAX_SIZE',
  100_000,
);
export const NEGATIVE_CACHE_TTL_MS = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_TTL_MS',
  7_200_000, // 2 hours
);
export const NEGATIVE_CACHE_MISS_THRESHOLD_MS = env.nonNegativeIntOrDefault(
  'NEGATIVE_CACHE_MISS_THRESHOLD_MS',
  300_000, // 5 minutes
);
export const NEGATIVE_CACHE_MISS_COUNT_THRESHOLD = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_MISS_COUNT_THRESHOLD',
  10,
);
export const NEGATIVE_CACHE_MISS_TRACKER_TTL_MS = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_MISS_TRACKER_TTL_MS',
  3_600_000, // 1 hour
);
export const NEGATIVE_CACHE_MAX_TTL_MS = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_MAX_TTL_MS',
  172_800_000, // 48 hours
);
export const NEGATIVE_CACHE_PROMOTION_HISTORY_TTL_MS = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_PROMOTION_HISTORY_TTL_MS',
  604_800_000, // 7 days
);
export const NEGATIVE_CACHE_HEALTH_WINDOW_MS = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_HEALTH_WINDOW_MS',
  60_000, // 1 minute
);
export const NEGATIVE_CACHE_UNHEALTHY_THRESHOLD = parseFloat(
  env.varOrDefault('NEGATIVE_CACHE_UNHEALTHY_THRESHOLD', '0.8'),
);
export const NEGATIVE_CACHE_HEALTH_MIN_SAMPLE_SIZE = env.positiveIntOrDefault(
  'NEGATIVE_CACHE_HEALTH_MIN_SAMPLE_SIZE',
  10,
);

// Stochastic re-verification rates for cached data (0-1)
export const UNTRUSTED_CACHE_RETRY_RATE = +env.varOrDefault(
  'UNTRUSTED_CACHE_RETRY_RATE',
  '0.1',
);
export const TRUSTED_CACHE_RETRY_RATE = +env.varOrDefault(
  'TRUSTED_CACHE_RETRY_RATE',
  '0.0',
);

// Background caching for range request cache misses.
//
// A single-range GET of an uncached item fetches only the range (see
// serveUncachedRange in routes/data/handlers.ts), so this background fetch is
// what fills the cache with the whole item. Before that, the data handlers
// fetched the whole item first and kept downloading it into the cache after
// the range was served, for any size, so these defaults keep range-only
// traffic (video, SQLite-over-HTTP) filling the cache: 10 GiB covers nearly
// every item, and 4 fetches at once keep one long download from holding the
// only permit. The foreground write guards (FOREGROUND_CACHE_MAX_SIZE and
// FOREGROUND_CACHE_CONCURRENCY) apply to these fetches too. Signature and
// owner reads from a parent bundle opt out (backgroundCacheOnRangeMiss), so
// they never download a whole bundle. 0 disables.
export const BACKGROUND_CACHE_RANGE_MAX_SIZE = env.nonNegativeIntOrDefault(
  'BACKGROUND_CACHE_RANGE_MAX_SIZE',
  10 * 1024 * 1024 * 1024,
);

export const BACKGROUND_CACHE_RANGE_CONCURRENCY = env.positiveIntOrDefault(
  'BACKGROUND_CACHE_RANGE_CONCURRENCY',
  4,
);

// Guards on the foreground (on-demand) full-item cache write path. Both
// default to unbounded, preserving pre-existing behavior; set them to bound
// how much unfinished data can accumulate in contiguous/tmp during a burst.
//
// 0 disables the cap: any size is eligible for a foreground cache write.
export const FOREGROUND_CACHE_MAX_SIZE = env.nonNegativeIntOrDefault(
  'FOREGROUND_CACHE_MAX_SIZE',
  0,
);

// 0 disables the limit: unlimited concurrent foreground cache writes. When
// set, requests beyond the limit are still served -- they just stream through
// without being written to the cache.
export const FOREGROUND_CACHE_CONCURRENCY = env.nonNegativeIntOrDefault(
  'FOREGROUND_CACHE_CONCURRENCY',
  0,
);

// How long a request will wait to be served by another request's in-flight
// fetch of the same ID before giving up and fetching independently.
//
// This is the safety valve on foreground coalescing. A leader whose stream
// wedges never reaches its pipeline callback, so without a bound its map entry
// would outlive it and park every later request for that ID for the life of
// the process -- turning a transient stall into permanent unavailability for
// one ID. Timing out restores pre-coalescing behavior (each request fetches
// for itself) for exactly the wedged case. Matches the wall-clock convention
// of ANS104_UNBUNDLE_GET_DATA_WALL_CLOCK_TIMEOUT_MS. 0 waits indefinitely.
export const FOREGROUND_CACHE_COALESCE_TIMEOUT_MS = env.nonNegativeIntOrDefault(
  'FOREGROUND_CACHE_COALESCE_TIMEOUT_MS',
  300000,
);

// Smallest known object size, in bytes, that is eligible for foreground
// coalescing. Below it a request fetches for itself exactly as it did before
// coalescing existed.
//
// Coalescing trades time-to-first-byte for deduplication: a waiter is served
// from the blob the leader finalizes, so it receives nothing until the leader
// finishes. That trade is worth making for a large object, where the duplicate
// cost is measured in gigabytes and the caller is going to wait regardless. It
// is a poor trade for a small one, which duplicates cheaply and completes fast.
//
// Measured on a saturated production gateway carrying ~1 TB of staged
// duplicates: objects over 1 GiB accounted for 94.8% of redundant bytes and
// everything under 100 MiB for 0.2%. A 100 MiB floor there would have retained
// 99.83% of the reclaimed bytes while leaving roughly half of all staged
// objects, by count, streaming independently.
//
// The size used is the one already known from the attributes store at the
// point coalescing is decided -- data.size is not available until the upstream
// fetch returns, which is after a leader has claimed the ID. An object whose
// size is unknown is therefore treated as eligible, so the floor can only ever
// narrow coalescing where the object is positively known to be small and can
// never weaken stampede protection relative to leaving it unset.
//
// 0 disables the floor: every eligible full-object fetch coalesces.
export const FOREGROUND_CACHE_COALESCE_MIN_SIZE = env.nonNegativeIntOrDefault(
  'FOREGROUND_CACHE_COALESCE_MIN_SIZE',
  0,
);

// How many times one request may attach to another's in-flight fetch before
// giving up on sharing and fetching for itself. Minimum 1.
//
// This is leader re-election. With a single attempt, a leader that fails
// releases all of its waiters at once and every one of them starts its own
// fetch in the same tick -- the same total work as having no coalescing, but
// delivered as one synchronised burst instead of spread over the arrivals that
// produced it. Allowing a second attempt lets the first waiter back through
// claim the ID and the rest attach to it, so a failure costs one retry rather
// than a fan-out.
//
// Only a genuine failure re-elects. A leader that succeeded without caching
// would be followed by a new leader declined by the same policy, and a leader
// that timed out still owns its map entry, so re-attaching would wait on the
// fetch we just abandoned. Both send the waiter straight to its own fetch.
//
// Each attempt can cost up to FOREGROUND_CACHE_COALESCE_TIMEOUT_MS in the
// worst case, so raising this raises the worst-case wait proportionally. 2 is
// one re-election; 1 restores the un-elected behavior exactly.
export const FOREGROUND_CACHE_COALESCE_MAX_ATTEMPTS = env.positiveIntOrDefault(
  'FOREGROUND_CACHE_COALESCE_MAX_ATTEMPTS',
  2,
);

// The rate (0 - 1) at which to simulate request failures
export const SIMULATED_REQUEST_FAILURE_RATE = +env.varOrDefault(
  'SIMULATED_REQUEST_FAILURE_RATE',
  '0',
);

// Circuit breaker timeout for getDataParentCircuitBreaker and getDataAttributesCircuitBreaker
export const GET_DATA_CIRCUIT_BREAKER_TIMEOUT_MS = +env.varOrDefault(
  'GET_DATA_CIRCUIT_BREAKER_TIMEOUT_MS',
  '500',
);

//
// Solana
//

/**
 * Solana RPC endpoint URL. Public mainnet-beta is rate-limited;
 * production deployments should use a dedicated provider (Helius,
 * QuickNode, Triton). Devnet: `https://api.devnet.solana.com`.
 * Localnet: `http://127.0.0.1:8899`.
 */
export const SOLANA_RPC_URL = env.varOrDefault(
  'SOLANA_RPC_URL',
  'https://api.mainnet-beta.solana.com',
);
/**
 * Optional program-id overrides for devnet / localnet. When unset,
 * `@ar.io/sdk/solana` falls back to its bundled mainnet IDs (which
 * won't resolve against other clusters). See `devnet-config.json` in
 * the `ar-io/solana-ar-io` monorepo for canonical devnet values.
 */
export const ARIO_CORE_PROGRAM_ID = env.varOrUndefined('ARIO_CORE_PROGRAM_ID');
/** See {@link ARIO_CORE_PROGRAM_ID}. */
export const ARIO_GAR_PROGRAM_ID = env.varOrUndefined('ARIO_GAR_PROGRAM_ID');
/** See {@link ARIO_CORE_PROGRAM_ID}. */
export const ARIO_ARNS_PROGRAM_ID = env.varOrUndefined('ARIO_ARNS_PROGRAM_ID');
/** See {@link ARIO_CORE_PROGRAM_ID}. */
export const ARIO_ANT_PROGRAM_ID = env.varOrUndefined('ARIO_ANT_PROGRAM_ID');

//
// Rate Limiter
//

/**
 * Directory the /ar-io/indexes routes serve from: what the index-swarm
 * sidecar publishes. Read only; the gateway never writes here. The routes
 * serve only what the signed publication in this directory lists.
 */
export const INDEXES_PUBLISHED_DIR = env.varOrDefault(
  'INDEXES_PUBLISHED_DIR',
  'data/indexes/published',
);

/**
 * For a node that serves an operator's indexes but does not sign them: the
 * base URL of the gateway that does (e.g. `http://10.0.0.1:4000`). This node
 * then advertises that gateway's publication in /ar-io/info, so every node
 * behind a load balancer answers alike. Unset on the signing node and on a
 * gateway that runs alone.
 */
export const INDEXES_ADVERTISE_FROM_URL = env.varOrUndefined(
  'INDEXES_ADVERTISE_FROM_URL',
);

/**
 * This gateway's public origin (`https://gateway.example`): the base of the
 * absolute URLs in its index feeds (`/ar-io/indexes/feed/<index>.xml`) and of
 * the WebSeed each served `.torrent` names. From configuration, never from a
 * request's Host header, which whoever sends the request controls. Defaults
 * to `https://<ARNS_ROOT_HOST>`; with neither, the feeds answer 404 and
 * torrents are served without a WebSeed. An origin only (scheme, host and
 * port): a value that is not one stops the gateway at startup, as an explicit
 * setting that is wrong would otherwise publish broken links.
 */
export const INDEXES_PUBLIC_URL = (() => {
  const value = env.varOrUndefined('INDEXES_PUBLIC_URL');
  if (value !== undefined && value.trim() !== '') {
    try {
      return parsePublicOrigin(value);
    } catch (error: any) {
      throw new Error(`INDEXES_PUBLIC_URL: ${error.message}`);
    }
  }
  if (ARNS_ROOT_HOST === undefined) return undefined;
  // A default must not stop a gateway that started before: an
  // ARNS_ROOT_HOST that makes no origin just means no feeds.
  try {
    return parsePublicOrigin(`https://${ARNS_ROOT_HOST}`);
  } catch {
    return undefined;
  }
})();

/**
 * Whether each served `.torrent` names this gateway as its WebSeed, so a
 * stock BitTorrent client can finish a band no peer is delivering, while the
 * gateway still offers the band and within its allowance where the byte
 * routes are metered. Such a client draws part
 * of every band from it even while peers could serve it, through the byte
 * routes' meter when that is on; `false` serves torrents as the publisher
 * wrote them, for peers only.
 */
export const INDEXES_TORRENT_WEBSEED =
  env.varOrDefault('INDEXES_TORRENT_WEBSEED', 'true') === 'true';

export const ENABLE_RATE_LIMITER =
  env.varOrDefault('ENABLE_RATE_LIMITER', 'false') === 'true';

export const RATE_LIMITER_TYPE = env.varOrDefault(
  'RATE_LIMITER_TYPE',
  'memory',
) as 'memory' | 'redis';

export const RATE_LIMITER_CACHE_TTL_SECONDS = 60 * 90; // 90 mins

export const RATE_LIMITER_RESOURCE_TOKENS_PER_BUCKET = +env.varOrDefault(
  'RATE_LIMITER_RESOURCE_TOKENS_PER_BUCKET',
  '1000000',
);

export const RATE_LIMITER_RESOURCE_REFILL_PER_SEC = +env.varOrDefault(
  'RATE_LIMITER_RESOURCE_REFILL_PER_SEC',
  '100',
);

export const RATE_LIMITER_IP_TOKENS_PER_BUCKET = +env.varOrDefault(
  'RATE_LIMITER_IP_TOKENS_PER_BUCKET',
  '100000',
);

export const RATE_LIMITER_IP_REFILL_PER_SEC = +env.varOrDefault(
  'RATE_LIMITER_IP_REFILL_PER_SEC',
  '20',
);

/**
 * Proxies (IPs or CIDRs) whose `X-Forwarded-For` and `X-Real-IP` are
 * believed when working out which client a request came from, for rate
 * limits, x402 and allowlists. The default trusts loopback, private,
 * carrier-grade NAT and link-local addresses, where nginx or a load balancer
 * normally sits; add a CDN's or a public load balancer's ranges when one is
 * in front, or every client behind it shares its address. `none` trusts no
 * proxy: only for a core that clients reach directly, with no Envoy in front.
 * Every request that comes through Envoy (the standard path, port 3000) would
 * otherwise carry Envoy's address, and all of them would share one bucket.
 */
const TRUSTED_PROXIES_VALUE = env.varOrDefault(
  'TRUSTED_PROXIES',
  PRIVATE_NETWORK_RANGES.join(','),
);
export const TRUSTED_PROXIES =
  TRUSTED_PROXIES_VALUE.trim() === 'none'
    ? []
    : TRUSTED_PROXIES_VALUE.split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);

// Meter /graphql with the rate limiter (ENABLE_RATE_LIMITER) and x402
// (ENABLE_X_402_USDC_DATA_EGRESS) at a flat cost per operation, charged to the
// client's IP bucket only. Off by default: GraphQL is then free, as before.
export const ENABLE_GRAPHQL_METERING =
  env.varOrDefault('ENABLE_GRAPHQL_METERING', 'false') === 'true';

// What one GraphQL operation costs, in the bytes the limiter and x402 price
// (1 token = 1 KiB). A batch costs this per operation.
export const GRAPHQL_OPERATION_COST_BYTES = env.positiveIntOrDefault(
  'GRAPHQL_OPERATION_COST_BYTES',
  10240,
);

export const RATE_LIMITER_IPS_AND_CIDRS_ALLOWLIST =
  env
    .varOrUndefined('RATE_LIMITER_IPS_AND_CIDRS_ALLOWLIST')
    ?.split(',')
    .map((ip) => ip.trim()) ?? [];

//
// Optimistic chunk ingest cache (POST /chunk)
//

// Master switch. When false (default), POST /chunk only relays to the network
// (current behavior); no chunk is cached locally on ingest.
export const CHUNK_INGEST_CACHE_ENABLED =
  env.varOrDefault('CHUNK_INGEST_CACHE_ENABLED', 'false') === 'true';

// IPs/CIDRs whose posted chunks are eligible for optimistic caching. Empty =
// open ingest (any merkle-valid chunk is cached). When set, only these posters
// earn caching; everyone else is still relayed (the gate is on caching, not
// posting).
export const CHUNK_INGEST_CACHE_ALLOWLIST =
  env
    .varOrUndefined('CHUNK_INGEST_CACHE_ALLOWLIST')
    ?.split(',')
    .map((ip) => ip.trim()) ?? [];

// GC leash (seconds) for open-ingest chunks whose data_root never confirms
// on-chain. Must exceed worst-case mine+index latency.
export const CHUNK_INGEST_CONFIRMATION_TIMEOUT_SECONDS =
  env.positiveIntOrDefault(
    'CHUNK_INGEST_CONFIRMATION_TIMEOUT_SECONDS',
    21600, // 6 hours
  );

// Longer GC leash (seconds) for allowlisted-poster chunks.
export const CHUNK_INGEST_ALLOWLIST_CONFIRMATION_TIMEOUT_SECONDS =
  env.positiveIntOrDefault(
    'CHUNK_INGEST_ALLOWLIST_CONFIRMATION_TIMEOUT_SECONDS',
    86400, // 24 hours
  );

// Runaway-disk backstop: when pending (unconfirmed) ingest-cached bytes exceed
// this, the GC sweep evicts oldest-pending first. The TTL above is the primary
// junk reclamation mechanism; this only catches pathological runaway (e.g. a
// junk-fill flood under open ingest). Defaults to a conservative non-zero so
// enabling caching can't silently fill the disk. Set to 0 to disable.
export const CHUNK_INGEST_MAX_PENDING_BYTES = env.nonNegativeIntOrDefault(
  'CHUNK_INGEST_MAX_PENDING_BYTES',
  26843545600, // 25 GiB
);

// GC sweep interval (ms) and per-sweep batch size.
export const CHUNK_INGEST_GC_INTERVAL_MS = env.positiveIntOrDefault(
  'CHUNK_INGEST_GC_INTERVAL_MS',
  300000, // 5 minutes
);
export const CHUNK_INGEST_GC_BATCH_SIZE = env.positiveIntOrDefault(
  'CHUNK_INGEST_GC_BATCH_SIZE',
  1000,
);
// How long a confirmed-data-root marker is retained before the GC prunes it. A
// marker only needs to bridge the gap between a tx confirming on-chain and its
// chunks being seeded to this gateway (seconds to a couple of minutes); once a
// chunk is ingested it carries its own confirmed_at. One hour is comfortably
// longer than any real confirm->seed gap while keeping the marker table bounded
// to recent confirmations.
export const CHUNK_INGEST_CONFIRMED_ROOT_RETENTION_SECONDS =
  env.positiveIntOrDefault(
    'CHUNK_INGEST_CONFIRMED_ROOT_RETENTION_SECONDS',
    3600, // 1 hour
  );

//
// Chunk data cache index eviction age floor (ADR 005)
//

/**
 * Derive the minimum age a cached chunk must reach before the index-driven
 * evictor may reclaim it.
 *
 * This is a CORRECTNESS control, not a tuning knob, which is why it is derived
 * rather than read from its own environment variable: an operator-settable
 * floor can silently drift out of step with the ingest configuration it has to
 * respect, and the resulting failure is invisible.
 *
 * When the optimistic chunk ingest cache is on, this gateway is the only place
 * a freshly POSTed chunk lives until its data root confirms on chain. Evicting
 * such a chunk before its confirmation window closes breaks upload propagation
 * -- and it breaks it SILENTLY: the poster got its 200, the chunk simply is not
 * there any more when the network comes asking, so the failure surfaces (if at
 * all) as an unrelated "data unavailable" much later.
 *
 * The ingest cache has two confirmation leashes:
 *   - CHUNK_INGEST_CONFIRMATION_TIMEOUT_SECONDS (default 21600 / 6h) for
 *     open-ingest chunks, and
 *   - CHUNK_INGEST_ALLOWLIST_CONFIRMATION_TIMEOUT_SECONDS (default 86400 / 24h)
 *     for allowlisted posters.
 * BOTH are taken into account. The allowlist timeout is the longer only at
 * stock defaults; they are independent settings, so relying on that ordering
 * would leave an open-ingest chunk evictable before its window closes the
 * moment an operator raises the open timeout. Taking
 * CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS alone would leave an allowlisted
 * chunk evictable well before its confirmation window expires -- on the
 * production gw2 configuration (AGGRESSIVE=7200, ALLOWLIST_TIMEOUT=14400) that
 * gap is 2h; at stock defaults (3600 vs 86400) it is 23h.
 *
 * So: with ingest caching ON the floor is max(aggressive min age, allowlist
 * confirmation timeout) -- 86400s / 24h at stock defaults, 14400s / 4h on gw2.
 * With ingest caching OFF (the default) there is no locally-originated chunk to
 * protect and the floor is just CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS,
 * the same floor the filesystem-walk cleanup worker honors.
 *
 * Exported as a pure function so the derivation can be tested independently of
 * the module-load-time environment parsing.
 */
export function deriveChunkDataCacheMinAgeSeconds({
  ingestCacheEnabled,
  aggressiveMinAgeSeconds,
  confirmationTimeoutSeconds,
  allowlistConfirmationTimeoutSeconds,
}: {
  ingestCacheEnabled: boolean;
  aggressiveMinAgeSeconds: number;
  confirmationTimeoutSeconds: number;
  allowlistConfirmationTimeoutSeconds: number;
}): number {
  if (!ingestCacheEnabled) {
    return aggressiveMinAgeSeconds;
  }
  // Take the maximum of BOTH confirmation windows, not just the allowlist one.
  // They are independent environment variables: the allowlist timeout is the
  // longer only at stock defaults, and an operator who raises
  // CHUNK_INGEST_CONFIRMATION_TIMEOUT_SECONDS above it would otherwise get a
  // floor below the open-ingest window -- reintroducing exactly the silent
  // eviction-before-confirmation this derivation exists to prevent. Deriving
  // from the actual configuration rather than from the default ordering is the
  // whole point.
  return Math.max(
    aggressiveMinAgeSeconds,
    confirmationTimeoutSeconds,
    allowlistConfirmationTimeoutSeconds,
  );
}

// Chunks younger than this are never eviction candidates, however tight disk
// pressure gets. ORDERING CONSTRAINT: this must be declared after all three of
// its inputs -- CHUNK_INGEST_CACHE_ENABLED (the master gate, default false),
// CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS (default 3600) and
// CHUNK_INGEST_ALLOWLIST_CONFIRMATION_TIMEOUT_SECONDS (default 86400). Moving
// it up next to the other CHUNK_DATA_CACHE_INDEX_* knobs would read them as
// undefined (TDZ / NaN), which is why it lives down here instead.
export const CHUNK_DATA_CACHE_INDEX_MIN_AGE_SECONDS =
  deriveChunkDataCacheMinAgeSeconds({
    ingestCacheEnabled: CHUNK_INGEST_CACHE_ENABLED,
    aggressiveMinAgeSeconds: CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS,
    confirmationTimeoutSeconds: CHUNK_INGEST_CONFIRMATION_TIMEOUT_SECONDS,
    allowlistConfirmationTimeoutSeconds:
      CHUNK_INGEST_ALLOWLIST_CONFIRMATION_TIMEOUT_SECONDS,
  });

// ArNS names to exclude from rate limiting
export const RATE_LIMITER_ARNS_ALLOWLIST =
  env
    .varOrUndefined('RATE_LIMITER_ARNS_ALLOWLIST')
    ?.split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0) ?? [];

export const RATE_LIMITER_REDIS_ENDPOINT = env.varOrDefault(
  'RATE_LIMITER_REDIS_ENDPOINT',
  'localhost:6379',
);

export const RATE_LIMITER_REDIS_USE_TLS = env.varOrDefault(
  'RATE_LIMITER_REDIS_USE_TLS',
  'false',
);

export const RATE_LIMITER_REDIS_USE_CLUSTER = env.varOrDefault(
  'RATE_LIMITER_REDIS_USE_CLUSTER',
  'false',
);

//
// X402 (USDC)
//
export const ENABLE_X_402_USDC_DATA_EGRESS =
  env.varOrDefault('ENABLE_X_402_USDC_DATA_EGRESS', 'false') === 'true';
export const X_402_USDC_NETWORK = env.varOrDefault(
  'X_402_USDC_NETWORK',
  'base-sepolia', // testnet by default; set 'base' for mainnet
) as 'base' | 'base-sepolia';
export const X_402_USDC_WALLET_ADDRESS = env.varOrUndefined(
  'X_402_USDC_WALLET_ADDRESS',
) as `0x${string}` | undefined;
// Recommended facilitator URLs:
// https://x402.org/facilitator -> official Coinbase facilitator for testnet (base-sepolia)
// https://facilitator.x402.rs -> experimental facilitator, works for both base and base-sepolia without CDP API keys
// https://facilitator.payai.network -> experimental facilitator, works for both base and base-sepolia with CDP API keys
// For mainnet: requires CDP API keys (see @coinbase/x402 package)
export const X_402_USDC_FACILITATOR_URL = env.varOrDefault(
  'X_402_USDC_FACILITATOR_URL',
  'https://x402.org/facilitator',
) as `${string}://${string}`;
export const X_402_USDC_DATA_EGRESS_MIN_PRICE = +env.varOrDefault(
  'X_402_USDC_DATA_EGRESS_MIN_PRICE',
  '0.001', // minimum price of $0.000001, used if we do not know the content length of data
);
export const X_402_USDC_DATA_EGRESS_MAX_PRICE = +env.varOrDefault(
  'X_402_USDC_DATA_EGRESS_MAX_PRICE',
  '1.00', // maximum price of $1.00
);
export const X_402_USDC_PER_BYTE_PRICE = +env.varOrDefault(
  'X_402_USDC_PER_BYTE_PRICE',
  '0.0000000001', // $0.0000000001 per byte = $0.10 per GB
);
export const X_402_RATE_LIMIT_CAPACITY_MULTIPLIER = +env.varOrDefault(
  'X_402_RATE_LIMIT_CAPACITY_MULTIPLIER',
  '10', // 10x capacity for paid tier
);
export const X_402_USDC_SETTLE_TIMEOUT_MS = +env.varOrDefault(
  'X_402_USDC_SETTLE_TIMEOUT_MS',
  '5000', // 5 seconds
);

// Paywall customization (optional). This is the PUBLIC CDP Client API key used
// to brand/serve the paywall UI. It is NOT a facilitator credential — passing it
// where an API key id belongs makes CDP reject every verify with 401.
export const X_402_CDP_CLIENT_KEY = env.varOrUndefined('X_402_CDP_CLIENT_KEY');

// CDP API key ID, paired with CDP_API_KEY_SECRET to authenticate against the
// Coinbase facilitator. Required for mainnet (`base`); without a working pair
// the SDK silently falls back to X_402_USDC_FACILITATOR_URL, which for the
// common `facilitator.x402.rs` value supports testnets ONLY, so payments fail
// either way.
export const X_402_CDP_API_KEY_ID = env.varOrUndefined('CDP_API_KEY_ID');

// CDP Secret API Key for session token generation (optional)
// Load from file if CDP_API_KEY_SECRET_FILE is set, otherwise use CDP_API_KEY_SECRET
const CDP_API_KEY_SECRET_FILE = env.varOrUndefined('CDP_API_KEY_SECRET_FILE');

if (CDP_API_KEY_SECRET_FILE !== undefined) {
  if (!existsSync(CDP_API_KEY_SECRET_FILE)) {
    throw new Error(
      `CDP_API_KEY_SECRET_FILE not found: ${CDP_API_KEY_SECRET_FILE}`,
    );
  }
  // Set as environment variable so x402-express session-token handler can access it
  process.env.CDP_API_KEY_SECRET = readFileSync(CDP_API_KEY_SECRET_FILE)
    .toString()
    .trim();
}

export const X_402_CDP_CLIENT_SECRET = env.varOrUndefined('CDP_API_KEY_SECRET');

/**
 * The credential actually used to authenticate against the Coinbase
 * facilitator.
 *
 * Prefers CDP_API_KEY_ID. Falls back to X_402_CDP_CLIENT_KEY because operators
 * who hit the 401 before this was fixed were told, correctly for the code at
 * the time, to put their API key id in X_402_CDP_CLIENT_KEY. Reading only
 * CDP_API_KEY_ID would turn that working workaround into a silent fallback to
 * X_402_USDC_FACILITATOR_URL — which for the common `facilitator.x402.rs` value
 * cannot settle on mainnet at all. Breaking a working deployment while fixing a
 * broken one is not an acceptable trade, so the fallback stays and is warned
 * about instead.
 */
export const X_402_CDP_FACILITATOR_KEY_ID = resolveFacilitatorKeyId(
  X_402_CDP_API_KEY_ID,
  X_402_CDP_CLIENT_KEY,
);

if (
  ENABLE_X_402_USDC_DATA_EGRESS &&
  X_402_CDP_API_KEY_ID === undefined &&
  X_402_CDP_CLIENT_KEY !== undefined
) {
  console.warn(
    '[x402] Authenticating the CDP facilitator with X_402_CDP_CLIENT_KEY. ' +
      'That variable is the PUBLIC paywall client key; the facilitator wants an ' +
      'API key id. Set CDP_API_KEY_ID instead — this fallback exists only so ' +
      'that pre-existing workarounds keep working, and it also leaks the value ' +
      'into the paywall HTML.',
  );
}

/**
 * Mainnet cannot settle without working CDP credentials. When either is
 * missing the SDK silently falls back to X_402_USDC_FACILITATOR_URL, and the
 * facilitators commonly configured there (facilitator.x402.rs, x402.org)
 * support testnets only — so every payment fails verification while the
 * gateway keeps advertising x402 as enabled.
 *
 * This warns rather than throws: a custom mainnet-capable facilitator URL is a
 * legitimate configuration, and refusing to boot would take down deployments
 * that are merely mis-earning rather than mis-serving.
 */
if (
  ENABLE_X_402_USDC_DATA_EGRESS &&
  X_402_USDC_NETWORK === 'base' &&
  (X_402_CDP_FACILITATOR_KEY_ID === undefined ||
    X_402_CDP_CLIENT_SECRET === undefined)
) {
  console.warn(
    '[x402] MAINNET IS ENABLED WITHOUT COMPLETE CDP CREDENTIALS. ' +
      `Falling back to ${X_402_USDC_FACILITATOR_URL}. Unless that facilitator ` +
      'supports Base mainnet, EVERY payment will fail verification and the ' +
      'gateway will earn nothing while still returning 402s. Set CDP_API_KEY_ID ' +
      'and CDP_API_KEY_SECRET.',
  );
}

// Validate X402 requires rate limiter
if (ENABLE_X_402_USDC_DATA_EGRESS && !ENABLE_RATE_LIMITER) {
  throw new Error(
    'ENABLE_X_402_USDC_DATA_EGRESS requires ENABLE_RATE_LIMITER to be enabled. ' +
      'X402 payments are not a standalone feature - they work as an extension of the rate limiting system. ' +
      'Set ENABLE_RATE_LIMITER=true to enable X402 payments.',
  );
}

// Warn if cache private options are configured without rate limiter
if (
  !ENABLE_RATE_LIMITER &&
  (CACHE_PRIVATE_SIZE_THRESHOLD !== 104857600 ||
    CACHE_PRIVATE_CONTENT_TYPES.length > 0)
) {
  logger.warn(
    'CACHE_PRIVATE_SIZE_THRESHOLD or CACHE_PRIVATE_CONTENT_TYPES configured but rate limiting is disabled (ENABLE_RATE_LIMITER=false). ' +
      'These options have no effect without rate limiting enabled.',
  );
}

export const X_402_APP_NAME = env.varOrDefault(
  'X_402_APP_NAME',
  'AR.IO Gateway',
);
export const X_402_APP_LOGO = env.varOrUndefined('X_402_APP_LOGO');
export const X_402_SESSION_TOKEN_ENDPOINT = env.varOrUndefined(
  'X_402_SESSION_TOKEN_ENDPOINT',
);

// Default bundler URLs
const DEFAULT_BUNDLER_URLS = ['https://turbo.ardrive.io/'];

// Bundler service URLs (comma-separated URLs)
const BUNDLER_URLS_STRING = env.varOrUndefined('BUNDLER_URLS');
export const BUNDLER_URLS =
  BUNDLER_URLS_STRING !== undefined
    ? BUNDLER_URLS_STRING.split(',').map((url) => url.trim())
    : DEFAULT_BUNDLER_URLS;

// Validate bundler URLs
BUNDLER_URLS.forEach((url) => {
  try {
    new URL(url);
  } catch (error) {
    throw new Error(`Invalid URL in BUNDLER_URLS: ${url}`);
  }
});

//
// Sampling data source configuration
//

export const ENABLE_SAMPLING_DATA_SOURCE =
  env.varOrDefault('ENABLE_SAMPLING_DATA_SOURCE', 'false') === 'true';

export const SAMPLING_DATA_SOURCE = env.varOrUndefined('SAMPLING_DATA_SOURCE');

export const SAMPLING_RATE = +env.varOrDefault('SAMPLING_RATE', '0.1');

const VALID_SAMPLING_STRATEGIES = ['random', 'deterministic'] as const;
export type SamplingStrategy = (typeof VALID_SAMPLING_STRATEGIES)[number];
export const SAMPLING_STRATEGY = env.enumOrDefault(
  'SAMPLING_STRATEGY',
  VALID_SAMPLING_STRATEGIES,
  'random',
);

// Validation for sampling configuration
if (ENABLE_SAMPLING_DATA_SOURCE) {
  if (SAMPLING_RATE < 0 || SAMPLING_RATE > 1) {
    throw new Error(
      `SAMPLING_RATE must be between 0 and 1, got: ${SAMPLING_RATE}`,
    );
  }
  if (SAMPLING_DATA_SOURCE === undefined) {
    throw new Error(
      'SAMPLING_DATA_SOURCE must be set when ENABLE_SAMPLING_DATA_SOURCE is true',
    );
  }
}

//
// StandaloneSqlite worker pools
//

// Number of reader worker threads for the core SQLite pool. Reads are
// serialized within a single worker thread, so raising this adds read
// concurrency for the core DB (WAL mode supports concurrent readers). Writers
// stay single because SQLite permits only one writer at a time.
//
// @default 1
export const CORE_SQLITE_READ_WORKER_COUNT = env.positiveIntOrDefault(
  'CORE_SQLITE_READ_WORKER_COUNT',
  1,
);

// Number of reader worker threads for the data SQLite pool.
//
// @default 2
export const DATA_SQLITE_READ_WORKER_COUNT = env.positiveIntOrDefault(
  'DATA_SQLITE_READ_WORKER_COUNT',
  2,
);

// Operations whose total time (queue wait + service) meets or exceeds this
// threshold are logged at `warn` with a queue/service breakdown and a bounded
// argument summary, to pinpoint which method is responsible during a jam.
//
// @default 1000 (1 second)
export const SQLITE_SLOW_QUERY_LOG_THRESHOLD_MS = env.positiveIntOrDefault(
  'SQLITE_SLOW_QUERY_LOG_THRESHOLD_MS',
  1000,
);

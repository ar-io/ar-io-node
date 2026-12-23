/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { PublishedIndexes } from './routes/published-indexes.js';
import { PublishedTorrents } from './routes/published-torrents.js';
import { IndexBandFeedSource } from './feeds/index-bands.js';
import { UpstreamPublishedIndexes } from './routes/upstream-published-indexes.js';
import { default as Arweave } from 'arweave';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import { Logger as ARIOLogger, SolanaARIOReadable } from '@ar.io/sdk';
import {
  createSolanaRpc,
  type Address,
  address,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit';
import pLimit from 'p-limit';
import postgres from 'postgres';

import { ArweaveCompositeClient } from './arweave/composite-client.js';
import { BlockOffsetMapping } from './arweave/block-offset-mapping.js';
import { ArweavePeerManager } from './peers/arweave-peer-manager.js';
import * as config from './config.js';
import { GatewaysDataSource } from './data/gateways-data-source.js';
import { GatewayThrottle } from './data/gateway-throttle.js';
import { FilteredContiguousDataSource } from './data/filtered-contiguous-data-source.js';
import { ReadThroughDataCache } from './data/read-through-data-cache.js';
import { RootArweaveLocationSource } from './data/root-arweave-location-source.js';
import { SamplingContiguousDataSource } from './data/sampling-contiguous-data-source.js';
import { SequentialDataSource } from './data/sequential-data-source.js';
import { TxChunksDataSource } from './data/tx-chunks-data-source.js';
import { RootParentDataSource } from './data/root-parent-data-source.js';
import {
  locateFromRemoteHint,
  RemoteOffsetsLookup,
} from './routes/ar-io-offsets-remote.js';
import { VerifiedItemLocator } from './data/verified-item-locator.js';
import { Ans104OffsetSource } from './data/ans104-offset-source.js';
import { TxMetadataResolver } from './data/tx-metadata-resolver.js';
import { CompositeTxBoundarySource } from './data/composite-tx-boundary-source.js';
import { DatabaseTxBoundarySource } from './data/database-tx-boundary-source.js';
import { ChainTxBoundarySource } from './data/chain-tx-boundary-source.js';
import {
  ChunkMetadataAnchorSource,
  resolveAnchorPeerUrls,
} from './data/chunk-metadata-anchor-source.js';
import { TxPathValidationSource } from './data/tx-path-validation-source.js';
import { DataImporter } from './workers/data-importer.js';
import { CompositeClickHouseDatabase } from './database/composite-clickhouse.js';
import { GatewaysGqlQueryable } from './database/gateways-gql-queryable.js';
import { StandaloneSqliteDatabase } from './database/standalone-sqlite.js';
import * as events from './events.js';
import { MatchTags, TagMatch } from './filters.js';
import { UniformFailureSimulator } from './lib/chaos.js';
import { DnsResolver } from './lib/dns-resolver.js';
import { createMatchedItemBuffer } from './lib/matched-item-buffer.js';
import {
  makeBlockStore,
  makeTxStore,
  makeSignatureStore,
  makeOwnerStore,
  makeDataItemAttributesStore,
  makeTransactionAttributesStore,
} from './init/header-stores.js';
import {
  CompositeRootTxIndex,
  GatewaysRootTxIndex,
  CachedGatewayOffsets,
  PeersRootTxIndex,
  CachedPeerOffsets,
  GraphQLRootTxIndex,
  TurboRootTxIndex,
  CachedTurboOffsets,
  Cdb64RootTxIndex,
  Cdb64LocalRootTxIndex,
  Cdb64RemoteRootTxIndex,
  HyperBeamRootTxIndex,
  CachedHyperBeamOffsets,
} from './discovery/index.js';
import {
  CDB_REMOTE_LOOKUP_SOURCE,
  cdbLookupScope,
} from './lib/root-tx-defaults.js';
import { LRUCache } from 'lru-cache';
import { makeContiguousMetadataStore } from './init/metadata-store.js';
import { currentUnixTimestamp } from './lib/time.js';
import log from './log.js';
import * as metrics from './metrics.js';
import { StreamingManifestPathResolver } from './resolution/streaming-manifest-path-resolver.js';
import { FsDataStore } from './store/fs-data-store.js';
import { FsChunkDataStore } from './store/fs-chunk-data-store.js';
import { FsChunkMetadataStore } from './store/fs-chunk-metadata-store.js';
import {
  DataBlockListValidator,
  NameBlockListValidator,
  BundleIndex,
  DataItemRootIndex,
  ChainIndex,
  ChainOffsetIndex,
  ChunkDataCacheIndex,
  ContiguousDataCacheIndex,
  ContiguousDataIndex,
  ContiguousDataSource,
  DataItemIndexWriter,
  GqlQueryable,
  NestedDataIndexWriter,
  NormalizedDataItem,
  PartialJsonTransaction,
  MatchableTxLike,
  RootTxLookupResult,
} from './types.js';
import { Ans104DataIndexer } from './workers/ans104-data-indexer.js';
import { Ans104Unbundler } from './workers/ans104-unbundler.js';
import { BlockImporter } from './workers/block-importer.js';
import { L1BandImportWorker } from './workers/l1-band-import-worker.js';
import { L2BandImportWorker } from './workers/l2-band-import-worker.js';
import { BundleRepairWorker } from './workers/bundle-repair-worker.js';
import { SymlinkCleanupWorker } from './workers/symlink-cleanup-worker.js';
import { DataItemIndexer } from './workers/data-item-indexer.js';
import {
  FsCleanupWorker,
  scaledThresholdSeconds,
} from './workers/fs-cleanup-worker.js';
import { ChunkDataCacheEvictor } from './workers/chunk-data-cache-evictor.js';
import { ChunkDataCacheReconciler } from './workers/chunk-data-cache-reconciler.js';
import { ContiguousDataCacheEvictor } from './workers/contiguous-data-cache-evictor.js';
import { ContiguousDataCacheReconciler } from './workers/contiguous-data-cache-reconciler.js';
import { TransactionFetcher } from './workers/transaction-fetcher.js';
import { TransactionImporter } from './workers/transaction-importer.js';
import { TransactionRepairWorker } from './workers/transaction-repair-worker.js';
import { TransactionOffsetImporter } from './workers/transaction-offset-importer.js';
import { TransactionOffsetRepairWorker } from './workers/transaction-offset-repair-worker.js';
import { createClient as createClickHouseClient } from '@clickhouse/client';
import { ClickHouseStreamer } from './workers/clickhouse-streamer.js';
import { WebhookEmitter } from './workers/webhook-emitter.js';
import { createArNSKvStore, createArNSResolver } from './init/resolvers.js';
import {
  createChunkDataSource,
  createChunkMetadataSource,
} from './init/chunk-sources.js';
import { EnvoyEndpointHealthWorker } from './workers/envoy-endpoint-health-worker.js';
import { MempoolWatcher } from './workers/mempool-watcher.js';
import { DataVerificationWorker } from './workers/data-verification.js';
import { ArIODataSource } from './data/ar-io-data-source.js';
import { PeerRequestLimiter } from './data/peer-request-limiter.js';
import { ArIOChunkSource } from './data/ar-io-chunk-source.js';
import { ArIOPeerManager } from './peers/ar-io-peer-manager.js';
import { S3DataSource } from './data/s3-data-source.js';
import { DataContentAttributeImporter } from './workers/data-content-attribute-importer.js';
import { SignatureFetcher, OwnerFetcher } from './data/attribute-fetchers.js';
import { SQLiteWalCleanupWorker } from './workers/sqlite-wal-cleanup-worker.js';
import { ChunkIngestGcWorker } from './workers/chunk-ingest-gc.js';
import { KvArNSResolutionStore } from './store/kv-arns-name-resolution-store.js';
import { awsClient, legacyAwsS3Client, turboAwsClient } from './aws-client.js';
import { BlockedNamesCache } from './blocked-names-cache.js';
import { KvArNSRegistryStore } from './store/kv-arns-base-name-store.js';
import { ChunkRetrievalService } from './data/chunk-retrieval-service.js';
import { FullChunkSource } from './data/full-chunk-source.js';
import { RebroadcastingChunkSource } from './data/rebroadcasting-chunk-source.js';
import { TurboRedisDataSource } from './data/turbo-redis-data-source.js';
import { TurboDynamoDbDataSource } from './data/turbo-dynamodb-data-source.js';
import { CompositeDataAttributesSource } from './data/composite-data-attributes-source.js';
import { ContiguousDataAttributesStore } from './types.js';
import { createRateLimiter } from './limiter/factory.js';
import { createPaymentProcessor } from './payments/factory.js';
import { Semaphore } from './lib/semaphore.js';
import { NegativeDataCache } from './data/negative-data-cache.js';

// Shutdown registry for managing cleanup handlers
type CleanupHandler = {
  name: string;
  handler: () => Promise<void>;
};

const cleanupHandlers: CleanupHandler[] = [];

/**
 * Register a cleanup handler to be called during shutdown.
 * Handlers are called in the order they are registered.
 *
 * @param name - Descriptive name for the handler (for logging)
 * @param handler - Async function that performs cleanup
 */
export function registerCleanupHandler(
  name: string,
  handler: () => Promise<void>,
): void {
  cleanupHandlers.push({ name, handler });
  log.debug(`Registered cleanup handler: ${name}`);
}

/**
 * Flipped by {@link markStartupComplete} once the HTTP listener is bound.
 *
 * Until then an uncaught exception means a startup dependency failed, and
 * swallowing it leaves the process in the worst possible state: alive, with
 * workers indexing, but with no HTTP listener, because the top-level `await`
 * in app.ts that threw never resolves and `app.listen()` is never reached.
 * Nothing in the container reports unhealthy on its own account and the
 * gateway serves nothing.
 *
 * That is not hypothetical. A host reboot on 2026-09-27 brought every
 * container back except ClickHouse, whose compose service had no `restart:`
 * policy. Core's `clickhouseStreamer.start()` schema validation threw
 * `getaddrinfo ENOTFOUND clickhouse`, this handler logged it and returned,
 * and the gateway answered nothing for 26 hours while looking up.
 *
 * Exiting instead is safe because the window is tiny: a healthy boot on a
 * production gateway binds the listener 3.5 seconds after the container
 * starts. A transient error inside that window costs one restart; the
 * existing log-and-continue behaviour is unchanged for the whole of the
 * steady-state lifetime after it.
 */
let startupComplete = false;

/**
 * Called from app.ts inside the `app.listen` callback. After this point an
 * uncaught exception is logged and tolerated, as it always has been.
 */
export function markStartupComplete(): void {
  startupComplete = true;
}

process.on('uncaughtException', (error) => {
  metrics.uncaughtExceptionCounter.inc();
  // Extract fields rather than passing the error object. A rejected axios
  // promise carries `request` -- a live ClientRequest whose reachable graph is
  // enormous -- and an AggregateError carries a whole array of them. Logging
  // one whole serialized to 243 MB in production and exhausted the heap.
  log.error('Uncaught exception:', {
    message: error?.message,
    stack: error?.stack,
    name: error?.name,
    ...(Array.isArray((error as AggregateError)?.errors) && {
      errors: (error as AggregateError).errors
        .slice(0, 20)
        .map((e: any) => e?.message ?? String(e)),
      errorCount: (error as AggregateError).errors.length,
    }),
    // Distinguishes "this killed the boot" from "this happened while
    // serving" in one grep, without a second log line.
    duringStartup: !startupComplete,
  });

  if (!startupComplete) {
    // Exit non-zero so the container restart policy retries, rather than
    // leaving a listener-less process behind. The timer is deliberately not
    // unref'd: it must fire, and it gives winston's transports a moment to
    // flush the line above, which is the only record of why the boot died.
    setTimeout(() => process.exit(1), 1000);
  }
});

const arweave = Arweave.init({});

// AR.IO SDK

ARIOLogger.default.setLogLevel(config.AR_IO_SDK_LOG_LEVEL as any);

/**
 * Shared Solana JSON-RPC client. Both the {@link SolanaARIOReadable}
 * network process and the `OnDemandArNSResolver` (via
 * `createArNSResolver`) read from this same client to keep RPC
 * connection management in one place.
 */
if (!config.SOLANA_RPC_URL) {
  throw new Error('SOLANA_RPC_URL is required');
}
export const solanaRpc: Rpc<SolanaRpcApi> = createSolanaRpc(
  config.SOLANA_RPC_URL,
);

const networkProcess = new SolanaARIOReadable({
  rpc: solanaRpc,
  // Optional program-id overrides for devnet / localnet. Undefined keys
  // are dropped via spread so the SDK falls back to its bundled defaults.
  ...(config.ARIO_CORE_PROGRAM_ID !== undefined
    ? { coreProgramId: address(config.ARIO_CORE_PROGRAM_ID) as Address }
    : {}),
  ...(config.ARIO_GAR_PROGRAM_ID !== undefined
    ? { garProgramId: address(config.ARIO_GAR_PROGRAM_ID) as Address }
    : {}),
  ...(config.ARIO_ARNS_PROGRAM_ID !== undefined
    ? { arnsProgramId: address(config.ARIO_ARNS_PROGRAM_ID) as Address }
    : {}),
  ...(config.ARIO_ANT_PROGRAM_ID !== undefined
    ? { antProgramId: address(config.ARIO_ANT_PROGRAM_ID) as Address }
    : {}),
});

// Initialize DNS resolver for preferred chunk GET nodes if configured
const dnsResolver =
  config.PREFERRED_CHUNK_GET_NODE_URLS.length > 0
    ? new DnsResolver({ log })
    : undefined;

// Create Arweave peer manager
export const arweavePeerManager = new ArweavePeerManager({
  log,
  trustedNodeUrl: config.TRUSTED_NODE_URL,
  preferredChunkGetUrls: config.PREFERRED_CHUNK_GET_NODE_URLS,
  preferredChunkPostUrls: config.PREFERRED_CHUNK_POST_NODE_URLS,
  ignoreUrls: config.ARWEAVE_NODE_IGNORE_URLS,
  peerInfoTimeoutMs: 5000,
  refreshIntervalMs: 10 * 60 * 1000, // 10 minutes
  temperatureDelta: config.WEIGHTED_PEERS_TEMPERATURE_DELTA,
  dnsResolver,
});

// Create block offset mapping for optimizing binary search
const blockOffsetMapping = new BlockOffsetMapping({
  log,
  filePath: new URL('./data/offset-block-mapping.json', import.meta.url)
    .pathname,
});

export const txStore = makeTxStore({
  log,
  type: config.CHAIN_CACHE_TYPE,
});

export const arweaveClient = new ArweaveCompositeClient({
  log,
  arweave,
  trustedNodeUrl: config.TRUSTED_NODE_URL,
  skipCache: config.SKIP_CACHE,
  peerManager: arweavePeerManager,
  blockStore: makeBlockStore({
    log,
    type: config.CHAIN_CACHE_TYPE,
  }),
  txStore,
  failureSimulator: new UniformFailureSimulator({
    failureRate: config.SIMULATED_REQUEST_FAILURE_RATE,
  }),
  blockOffsetMapping,
  chunkGetRetryCount: config.ARWEAVE_PEER_CHUNK_GET_MAX_PEER_ATTEMPT_COUNT,
  chunkGetPeerSelectionCount:
    config.ARWEAVE_PEER_CHUNK_GET_PEER_SELECTION_COUNT,
  chunkGeometryTimeoutMs: config.ARWEAVE_CHUNK_GET_GEOMETRY_TIMEOUT_MS,
  chunkGeometryRetryCount: config.ARWEAVE_CHUNK_GET_GEOMETRY_RETRY_COUNT,
});
metrics.registerQueueLengthGauge('arweaveClientRequests', {
  length: () => arweaveClient.queueDepth(),
});

// Rate limiter and payment processor
export const rateLimiter = createRateLimiter();
export const paymentProcessor = createPaymentProcessor();

// Negative data cache
export const negativeDataCache = new NegativeDataCache({
  log,
  enabled: config.NEGATIVE_CACHE_ENABLED,
  maxSize: config.NEGATIVE_CACHE_MAX_SIZE,
  ttlMs: config.NEGATIVE_CACHE_TTL_MS,
  missCountThreshold: config.NEGATIVE_CACHE_MISS_COUNT_THRESHOLD,
  missDurationMs: config.NEGATIVE_CACHE_MISS_THRESHOLD_MS,
  missTrackerTtlMs: config.NEGATIVE_CACHE_MISS_TRACKER_TTL_MS,
  maxTtlMs: config.NEGATIVE_CACHE_MAX_TTL_MS,
  promotionHistoryTtlMs: config.NEGATIVE_CACHE_PROMOTION_HISTORY_TTL_MS,
  healthWindowMs: config.NEGATIVE_CACHE_HEALTH_WINDOW_MS,
  unhealthyThreshold: config.NEGATIVE_CACHE_UNHEALTHY_THRESHOLD,
  minSampleSize: config.NEGATIVE_CACHE_HEALTH_MIN_SAMPLE_SIZE,
});

export const db = new StandaloneSqliteDatabase({
  log,
  coreDbPath: 'data/sqlite/core.db',
  dataDbPath: 'data/sqlite/data.db',
  moderationDbPath: 'data/sqlite/moderation.db',
  bundlesDbPath: 'data/sqlite/bundles.db',
  chunksDbPath: 'data/sqlite/chunks.db',
  tagSelectivity: config.TAG_SELECTIVITY,
});

// Let the Arweave client resolve chunk offset->block lookups against the local
// stable-block index instead of sequential upstream block fetches. Wired here
// (not via the constructor) because the database is constructed after the
// client. See ArweaveCompositeClient.binarySearchBlocks.
arweaveClient.blockByOffsetIndex = db;

export const compositeDataAttributesStore = new CompositeDataAttributesSource({
  log,
  source: db,
});
export const dataAttributesStore: ContiguousDataAttributesStore =
  compositeDataAttributesStore;

// The root transaction's absolute Arweave location, read from this node's own
// index (stable transactions with a recorded offset) and never the network.
// Published, signed, on data responses and by /ar-io/offsets.
export const rootArweaveLocationSource = new RootArweaveLocationSource({
  log,
  txGeometrySource: db,
});

// Create shared cache for root TX lookups
// LRUCache v11 requires values to be objects, not primitives with undefined
type CachedParentBundle = { bundleId?: string };
const rootTxCache = new LRUCache<string, CachedParentBundle>({
  max: config.ROOT_TX_CACHE_MAX_SIZE,
  ttl: config.ROOT_TX_CACHE_TTL_MS,
});

// Create separate cache for Turbo offsets
const turboOffsetsCache = new LRUCache<string, CachedTurboOffsets>({
  max: config.ROOT_TX_CACHE_MAX_SIZE,
  ttl: config.ROOT_TX_CACHE_TTL_MS,
});

// Create separate cache for gateway offsets
const gatewayOffsetsCache = new LRUCache<string, CachedGatewayOffsets>({
  max: config.ROOT_TX_CACHE_MAX_SIZE,
  ttl: config.ROOT_TX_CACHE_TTL_MS,
});

// Create separate cache for peer offsets
const peerOffsetsCache = new LRUCache<string, CachedPeerOffsets>({
  max: config.ROOT_TX_CACHE_MAX_SIZE,
  ttl: config.ROOT_TX_CACHE_TTL_MS,
});

// Create separate cache for HyperBEAM offsets
const hyperbeamOffsetsCache = new LRUCache<string, CachedHyperBeamOffsets>({
  max: config.ROOT_TX_CACHE_MAX_SIZE,
  ttl: config.ROOT_TX_CACHE_TTL_MS,
});

export const chainIndex: ChainIndex = db;
export const chainOffsetIndex: ChainOffsetIndex = db;
export const bundleIndex: BundleIndex = db;
export const contiguousDataIndex: ContiguousDataIndex = db;
export const dataBlockListValidator: DataBlockListValidator = db;
export const nameBlockListValidator: NameBlockListValidator = db;
export const nestedDataIndexWriter: NestedDataIndexWriter = db;
export const dataItemIndexWriter: DataItemIndexWriter = db;
if (
  config.CLICKHOUSE_GQL_SKIP_SQLITE_READS &&
  !config.CLICKHOUSE_STREAMING_ENABLED
) {
  log.warn(
    'CLICKHOUSE_GQL_SKIP_SQLITE_READS is set but ' +
      'CLICKHOUSE_STREAMING_ENABLED is not — ignoring the skip flag. ' +
      'Without streaming, SQLite is the only source for unstable-head ' +
      'rows; skipping it would silently drop recent transactions from ' +
      'GraphQL responses. Enable streaming alongside the skip flag, or ' +
      'unset the skip flag to silence this warning.',
  );
}

export const gqlQueryable: GqlQueryable = (() => {
  const localGql: GqlQueryable =
    config.CLICKHOUSE_URL !== undefined
      ? new CompositeClickHouseDatabase({
          log,
          gqlQueryable: db,
          url: config.CLICKHOUSE_URL,
          username: config.CLICKHOUSE_USER,
          password: config.CLICKHOUSE_PASSWORD,
          sqliteMinHeightEnabled: config.CLICKHOUSE_SQLITE_MIN_HEIGHT_ENABLED,
          sqliteMinHeightBuffer: config.CLICKHOUSE_SQLITE_MIN_HEIGHT_BUFFER,
          maxHeightCacheTtlSeconds:
            config.CLICKHOUSE_MAX_HEIGHT_CACHE_TTL_SECONDS,
          queryTimeoutSeconds: config.CLICKHOUSE_QUERY_TIMEOUT_SECONDS,
          // Streaming mode: when enabled, the composite queries
          // `new_transactions` as a third leg covering the unstable
          // head, and the SQLite leg drops to a tight-timeout fallback
          // (or is skipped entirely if SKIP_SQLITE_READS is set).
          //
          // skipSqliteReads is gated on streaming-enabled because
          // without streaming, SQLite is the *only* source for the
          // unstable head — skipping it would silently drop recent
          // transactions from GraphQL.
          queryUnstableHead: config.CLICKHOUSE_STREAMING_ENABLED,
          skipSqliteReads:
            config.CLICKHOUSE_STREAMING_ENABLED &&
            config.CLICKHOUSE_GQL_SKIP_SQLITE_READS,
          ownerProjectionRoutingEnabled:
            config.CLICKHOUSE_GQL_OWNER_PROJECTION_ROUTING_ENABLED,
          ownerProjectionEntityTypes:
            config.CLICKHOUSE_GQL_OWNER_PROJECTION_ENTITY_TYPES,
          idLookupEnabled: config.CLICKHOUSE_GQL_ID_LOOKUP_ENABLED,
          // L1-only routing: serve filter-entailed base-layer queries from the
          // SQLite L1 index instead of ClickHouse. Disabled unless the filter
          // is set to something other than the default NeverMatch.
          l1OnlyRoutingFilter: config.GQL_L1_ONLY_ROUTING_ENABLED
            ? config.GQL_L1_ONLY_ROUTING_FILTER
            : undefined,
          ...(config.CLICKHOUSE_STREAMING_ENABLED
            ? {
                sqliteCircuitBreakerOptions: {
                  timeout:
                    config.CLICKHOUSE_SQLITE_FALLBACK_CIRCUIT_BREAKER_TIMEOUT_MS,
                  errorThresholdPercentage:
                    config.CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_ERROR_THRESHOLD_PERCENTAGE,
                  rollingCountTimeout:
                    config.CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_ROLLING_COUNT_TIMEOUT_MS,
                  resetTimeout:
                    config.CLICKHOUSE_SQLITE_CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
                },
              }
            : {}),
        })
      : db;

  if (config.GATEWAYS_GQL_URLS.length > 0) {
    const merger = new GatewaysGqlQueryable({
      log,
      urls: config.GATEWAYS_GQL_URLS,
      localGqlQueryable: config.GATEWAYS_GQL_INCLUDE_LOCAL
        ? localGql
        : undefined,
    });
    // Background cursor-format probe. Do not block startup — log on
    // misconfiguration so operators notice before silently corrupted merges.
    void merger.probe().catch((err) => {
      log.warn('GatewaysGqlQueryable probe failed', {
        error: err?.message ?? String(err),
      });
    });
    return merger;
  }

  return localGql;
})();

export type PostgreSQL = postgres.Sql;

export let legacyPsql: PostgreSQL | undefined = undefined;

if (config.CHUNK_METADATA_RETRIEVAL_ORDER.includes('legacy-psql')) {
  if (config.LEGACY_PSQL_CONNECTION_STRING !== undefined) {
    legacyPsql = postgres(config.LEGACY_PSQL_CONNECTION_STRING, {
      // Connection pool settings
      max: config.LEGACY_PSQL_MAX_CONNECTIONS,
      idle_timeout: config.LEGACY_PSQL_IDLE_TIMEOUT_SECONDS,
      connect_timeout: config.LEGACY_PSQL_CONNECT_TIMEOUT_SECONDS,
      max_lifetime: config.LEGACY_PSQL_MAX_LIFETIME_SECONDS,

      // SSL configuration - when true (default), enforces strict certificate validation.
      // When false, disables validation for self-signed certs (common cloud provider workaround)
      ...(!config.LEGACY_PSQL_SSL_REJECT_UNAUTHORIZED && {
        ssl: {
          rejectUnauthorized: false,
        },
      }),

      // Password from file
      ...(config.LEGACY_PSQL_PASSWORD_FILE !== undefined && {
        password: fs
          .readFileSync(config.LEGACY_PSQL_PASSWORD_FILE!, 'utf8')
          .trim(),
      }),

      // Server-level timeouts (sent to PostgreSQL)
      connection: {
        statement_timeout: config.LEGACY_PSQL_STATEMENT_TIMEOUT_MS,
        idle_in_transaction_session_timeout:
          config.LEGACY_PSQL_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      },
    });
  } else {
    // by throwing here we can make assumptions about legacyPsql being defined
    throw new Error(
      'LEGACY_PSQL_CONNECTION_STRING is required for legacy-psql chunk metadata source',
    );
  }
}

// Workers
export const eventEmitter = new EventEmitter();
eventEmitter.setMaxListeners(100);

export const blockImporter = new BlockImporter({
  log,
  chainSource: arweaveClient,
  chainIndex,
  eventEmitter,
  startHeight: config.START_HEIGHT,
  // The history beneath comes from L1 bands, so a new gateway follows the
  // tip from the start instead of walking the chain from 0.
  startAtTip: config.L1_BAND_IMPORT_ENABLED && !config.START_HEIGHT_SET,
  stopHeight: config.STOP_HEIGHT,
});

export const l1BandImportWorker = config.L1_BAND_IMPORT_ENABLED
  ? new L1BandImportWorker({
      log,
      coreDbPath: 'data/sqlite/core.db',
      bandsDir: config.L1_BAND_IMPORT_BANDS_DIR,
      intervalMs: config.L1_BAND_IMPORT_INTERVAL_SECONDS * 1000,
      cacheMib: config.L1_BAND_IMPORT_CACHE_MIB,
      allowUnverified: config.L1_BAND_IMPORT_ALLOW_UNVERIFIED,
      sampleFrom: config.L1_BAND_IMPORT_SAMPLE_FROM,
      allowUnsampled: config.L1_BAND_IMPORT_ALLOW_UNSAMPLED,
    })
  : undefined;

/**
 * The L2 import's worker, when enabled and able to run: it imports into
 * ClickHouse only, and only bands bound to a publication.
 */
function makeL2BandImportWorker(): L2BandImportWorker | undefined {
  if (!config.L2_BAND_IMPORT_ENABLED) return undefined;
  const target = config.L2_BAND_IMPORT_TARGET;
  const reason =
    target !== 'clickhouse' && target !== 'sqlite'
      ? `L2_BAND_IMPORT_TARGET=${target} is not supported (clickhouse or sqlite)`
      : target === 'clickhouse' && config.CLICKHOUSE_URL === undefined
        ? 'L2_BAND_IMPORT_TARGET=clickhouse needs CLICKHOUSE_URL'
        : target === 'sqlite' && config.CLICKHOUSE_URL !== undefined
          ? 'L2_BAND_IMPORT_TARGET=sqlite on a gateway with CLICKHOUSE_URL: its stable data items live in ClickHouse, so import with clickhouse'
          : config.L2_BAND_IMPORT_PUBLICATION === undefined
            ? 'L2_BAND_IMPORT_PUBLICATION is not set'
            : config.L2_BAND_IMPORT_INDEXES.length === 0
              ? 'L2_BAND_IMPORT_INDEXES names no index'
              : undefined;
  if (reason !== undefined) {
    log.warn(`L2 band import is enabled but cannot run: ${reason}`);
    return undefined;
  }
  return new L2BandImportWorker({
    log,
    target: target as 'clickhouse' | 'sqlite',
    indexes: config.L2_BAND_IMPORT_INDEXES,
    publication: config.L2_BAND_IMPORT_PUBLICATION as string,
    // The publication's key, as this gateway sees the registry.
    registryUrl: `http://localhost:${config.PORT}`,
    arweaveNodes: config.L2_BAND_IMPORT_ARWEAVE_NODES,
    maxQueued: config.L2_BAND_IMPORT_MAX_QUEUED,
    maxUnchecked: config.L2_BAND_IMPORT_MAX_UNCHECKED,
    intervalMs: config.L2_BAND_IMPORT_INTERVAL_SECONDS * 1000,
  });
}

export const l2BandImportWorker = makeL2BandImportWorker();

export const envoyEndpointHealthWorker =
  config.ARWEAVE_PEER_DNS_RECORDS.length > 0
    ? new EnvoyEndpointHealthWorker({
        log,
        chainIndex,
        dnsRecords: config.ARWEAVE_PEER_DNS_RECORDS,
        port: config.ARWEAVE_PEER_DNS_PORT,
        maxHeightLag: config.ARWEAVE_NODE_MAX_HEIGHT_LAG,
        maxHeightLead: config.ARWEAVE_NODE_MAX_HEIGHT_LEAD,
        minConsensusCount: config.ARWEAVE_HEIGHT_MIN_CONSENSUS_COUNT,
        fullSyncThreshold: config.ARWEAVE_NODE_FULL_SYNC_THRESHOLD,
        intervalMs: config.ARWEAVE_PEER_HEALTH_CHECK_INTERVAL_MS,
        edsDirectory: config.ENVOY_EDS_DIRECTORY,
      })
    : undefined;

// An item indexed after it was first served may now have a better answer in
// the database than the in-memory attributes hold (its indexed Content-Type
// outranks the per-hash fallback, for one). Both events fire after the index
// write has finished, so the next read sees it.
eventEmitter.on(events.ANS104_DATA_ITEM_INDEXED, (item: { id?: string }) => {
  if (typeof item?.id === 'string') {
    compositeDataAttributesStore.invalidate(item.id);
  }
});
eventEmitter.on(events.TX_INDEXED, (tx: { id?: string }) => {
  if (typeof tx?.id === 'string') {
    compositeDataAttributesStore.invalidate(tx.id);
  }
});

eventEmitter.on(events.BLOCK_TX_INDEXED, (tx) => {
  eventEmitter.emit(events.TX_INDEXED, tx);
});

// Confirm pending optimistic chunk placements whose data_root matches a
// newly-indexed L1 transaction. TX_INDEXED covers both block-imported txs
// (re-emitted just above) and directly-imported txs. Confirmation is pushed
// from indexing, so no data_root->tx index is needed; placements whose
// data_root never confirms ride the GC TTL and are evicted.
if (config.CHUNK_INGEST_CACHE_ENABLED) {
  eventEmitter.on(events.TX_INDEXED, (tx: { data_root?: string }) => {
    const dataRoot = tx?.data_root;
    if (dataRoot !== undefined && dataRoot !== '') {
      const confirmedAt = Math.floor(Date.now() / 1000);
      db.confirmChunkPlacements(dataRoot, confirmedAt)
        .then((cachedAts) => {
          if (cachedAts.length > 0) {
            metrics.chunkIngestConfirmedCounter.inc(cachedAts.length);
            for (const cachedAt of cachedAts) {
              metrics.chunkIngestConfirmationLatencySeconds.observe(
                Math.max(0, confirmedAt - cachedAt),
              );
            }
          }
        })
        .catch((error: unknown) => {
          log.warn('Failed to confirm chunk placements', {
            message: error instanceof Error ? error.message : String(error),
          });
        });
    }
  });

  // Reorg-unconfirm is intentionally deferred (no symmetric CHAIN_REORG
  // handler). db.unconfirmChunkPlacements() is fully plumbed and reserved for
  // it, but there is no clean call site today: the CHAIN_REORG event carries
  // only forkHeight, not the orphaned txs' data_roots, and chunk_placements is
  // not height-indexed — so confirmed placements can't be mapped to a fork
  // without a new confirming-height column (migration) or surfacing orphaned
  // data_roots from the core reset path. A *blanket* un-confirm on reorg would
  // be wrong: it would push legitimately-confirmed chunks (whose tx is still
  // canonical and will NOT re-emit TX_INDEXED) back to pending and let the GC
  // evict them. The leak from skipping it is negligible: cached bytes are
  // merkle-valid, an orphaned tx's data is unaddressable post-reorg (no offset
  // resolves to an unmined tx), and an orphaned Arweave tx with a valid reward
  // typically re-mines and re-confirms. Only a tx that is orphaned AND never
  // re-mines leaves a single valid-but-retained placement — rare and small.
  // Wire unconfirmChunkPlacements() here once placements track their confirming
  // height.
}

export const headerFsCacheCleanupWorker = config.ENABLE_FS_HEADER_CACHE_CLEANUP
  ? new FsCleanupWorker({
      log,
      basePath: 'data/headers',
      dataType: 'headers',
    })
  : undefined;

// Staging directories that hold partially written downloads, keyed by the code
// path that stages into them. Every one of these follows the same
// write-to-temp-then-rename (or write-then-unlink-on-failure) pattern, and none
// of them has a garbage collector of its own — see
// ENABLE_CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP in config.ts.
//
// Note the deliberate precision of these paths. `data/tmp` is NOT swept
// wholesale: it also holds `observer/`, `lost+found/`, and any diagnostic output
// an operator has pointed there (heap snapshots, for instance). Only the
// subdirectories that a download path stages into are listed.
const STAGING_CLEANUP_PATHS: { basePath: string; dataType: string }[] = [
  // ReadThroughDataCache writes -> FsDataStore.createWriteStream()
  { basePath: 'data/contiguous/tmp', dataType: 'contiguous_data_temp' },
  // Ans104Parser bundle downloads (src/lib/ans-104.ts)
  { basePath: 'data/tmp/ans-104', dataType: 'ans104_bundle_temp' },
  // data_root computation downloads (src/lib/data-root.ts)
  { basePath: 'data/tmp/data-root', dataType: 'data_root_temp' },
];

/**
 * Sweepers for the download staging directories listed in
 * {@link STAGING_CLEANUP_PATHS}.
 *
 * Each deletes files whose mtime is older than
 * `CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP_THRESHOLD`. Age is taken from mtime alone
 * rather than `max(atime, mtime)`: a staging file is only ever written, never
 * read back, so mtime is the true "last progress" signal and atime would only be
 * noise from a backup or an audit walk.
 *
 * Empty when `ENABLE_CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP` is off. Started in
 * `app.ts` and stopped by this module's shutdown handler.
 */
export const stagingCleanupWorkers: FsCleanupWorker[] =
  config.ENABLE_CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP
    ? STAGING_CLEANUP_PATHS.map(
        ({ basePath, dataType }) =>
          new FsCleanupWorker({
            log,
            basePath,
            dataType,
            shouldDelete: async (_path, stats) => {
              const ageSeconds = (Date.now() - stats.mtimeMs) / 1000;
              return (
                config.CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP_THRESHOLD > 0 &&
                ageSeconds > config.CONTIGUOUS_DATA_CACHE_TEMP_CLEANUP_THRESHOLD
              );
            },
          }),
      )
    : [];

const contiguousMetadataStore = makeContiguousMetadataStore({
  log,
  type: config.CONTIGUOUS_METADATA_CACHE_TYPE,
});

const contiguousDataCacheCleanupThresholdSeconds = parseInt(
  config.CONTIGUOUS_DATA_CACHE_CLEANUP_THRESHOLD,
);

// Initial delay before the first cleanup. Defaults to the cleanup threshold to
// preserve historical behavior when CONTIGUOUS_DATA_CACHE_CLEANUP_INITIAL_DELAY
// is unset. Setting it explicitly decouples the warm-up delay from the
// retention threshold (e.g. a long threshold no longer means the first cleanup
// is deferred for the full retention window after every restart).
const contiguousDataCacheCleanupInitialDelaySeconds = parseInt(
  config.CONTIGUOUS_DATA_CACHE_CLEANUP_INITIAL_DELAY,
);
const contiguousDataCacheCleanupInitialDelayMs = !isNaN(
  contiguousDataCacheCleanupInitialDelaySeconds,
)
  ? contiguousDataCacheCleanupInitialDelaySeconds * 1000
  : contiguousDataCacheCleanupThresholdSeconds * 1000;

// Only perform cleanup if the cleanup threshold is set
export const contiguousDataFsCacheCleanupWorker = !isNaN(
  contiguousDataCacheCleanupThresholdSeconds,
)
  ? new FsCleanupWorker({
      log,
      basePath: 'data/contiguous',
      dataType: 'contiguous_data',
      initialDelay: contiguousDataCacheCleanupInitialDelayMs,
      // Disk-pressure watermarks (all opt-in; 0 => pure age-based cleanup)
      lowWatermarkPercent: config.CONTIGUOUS_DATA_CACHE_LOW_WATERMARK_PERCENT,
      highWatermarkPercent: config.CONTIGUOUS_DATA_CACHE_HIGH_WATERMARK_PERCENT,
      minFreeBytes: config.CONTIGUOUS_DATA_CACHE_MIN_FREE_BYTES,
      aggressiveMinAgeSeconds:
        config.CONTIGUOUS_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS,
      // Stats are passed by the worker to avoid redundant stat calls
      shouldDelete: async (path, stats, ctx) => {
        try {
          // Age-gate before the (per-file, Redis-backed) metadata lookup.
          // The non-preferred threshold is the shortest retention any tier can
          // have, so a file younger than it cannot be deleted regardless of
          // whether it turns out to be preferred. In that case skip the
          // metadata lookup entirely — this keeps the cleanup walk stat-bound
          // (not one Redis round-trip per file) for the bulk of a live cache,
          // which is what lets it keep pace on very large caches.
          //
          // This only ever short-circuits to "keep", never to "delete", so it
          // cannot cause over-eviction. The single behavioral difference vs.
          // the full check is the rare case where a file's recorded
          // accessTimestampMs predates its filesystem atime/mtime (e.g. a
          // non-cache-serve read bumped atime): there the full check might have
          // deleted it and the gate retains it — the safe direction.
          const nonPreferredThresholdSeconds = Math.max(
            contiguousDataCacheCleanupThresholdSeconds * ctx.thresholdScale,
            ctx.minAgeSeconds,
          );
          const statTimeMs = Math.max(stats.atimeMs, stats.mtimeMs);
          if (statTimeMs > Date.now() - nonPreferredThresholdSeconds * 1000) {
            return false;
          }

          const hash = path.split('/').pop() ?? '';
          const metadata = await contiguousMetadataStore.get(hash);

          // Determine whether data is associated with a preferred name by
          // checking the list of most recently used names in the metadata
          // cache.
          let isPreferredArnsName = false;
          if (
            metadata?.mruArNSNames !== undefined &&
            Array.isArray(metadata.mruArNSNames)
          ) {
            isPreferredArnsName = metadata.mruArNSNames.some((name) =>
              config.PREFERRED_ARNS_NAMES.has(name),
            );
          }

          // If not found in mruArNSNames, check mruArNSBaseNames
          if (
            !isPreferredArnsName &&
            metadata?.mruArNSBaseNames !== undefined &&
            Array.isArray(metadata.mruArNSBaseNames)
          ) {
            isPreferredArnsName = metadata.mruArNSBaseNames.some((baseName) =>
              config.PREFERRED_ARNS_BASE_NAMES.has(baseName),
            );
          }

          // Preferred ArNS names have a different (longer) base threshold.
          const baseThresholdSeconds = isPreferredArnsName
            ? config.PREFERRED_ARNS_CONTIGUOUS_DATA_CACHE_CLEANUP_THRESHOLD
            : contiguousDataCacheCleanupThresholdSeconds;

          // Under disk pressure ctx.thresholdScale (< 1) tightens retention,
          // floored at ctx.minAgeSeconds so hot/fresh data is never evicted.
          // With watermarks disabled ctx is the normal context (scale 1, floor
          // 0), so this is exactly the base threshold.
          const effectiveThresholdSeconds = Math.max(
            baseThresholdSeconds * ctx.thresholdScale,
            ctx.minAgeSeconds,
          );
          const cleanupThresholdMs = effectiveThresholdSeconds * 1000;

          const mostRecentTimeMs =
            metadata?.accessTimestampMs ??
            (stats.atime > stats.mtime ? stats.atime : stats.mtime);

          const cleanupBeforeMs = new Date(Date.now() - cleanupThresholdMs);
          const shouldDeleteFile = mostRecentTimeMs <= cleanupBeforeMs;

          return shouldDeleteFile;
        } catch (err) {
          log.error(`Error during cleanup check for ${path}`, err);
          return false;
        }
      },
    })
  : undefined;

const ans104BundleTagMatch: TagMatch[] = [
  { name: 'Bundle-Format', value: 'binary' },
  { name: 'Bundle-Version', valueStartsWith: '2.' },
];

const ans104TxMatcher = new MatchTags(
  ans104BundleTagMatch,
  log.child({ itemFilter: JSON.stringify({ tags: ans104BundleTagMatch }) }),
);

export const prioritizedTxIds = new Set<string>();

eventEmitter.on(events.TX_INDEXED, async (tx: MatchableTxLike) => {
  if (await ans104TxMatcher.match(tx)) {
    metrics.bundlesCounter.inc({
      bundle_format: 'ans-104',
      contiguous_data_type: 'transaction',
    });
    eventEmitter.emit(events.ANS104_TX_INDEXED, tx);
    eventEmitter.emit(events.ANS104_BUNDLE_INDEXED, tx);
  }
});

eventEmitter.on(
  events.ANS104_DATA_ITEM_DATA_INDEXED,
  async (item: MatchableTxLike) => {
    if (await ans104TxMatcher.match(item)) {
      metrics.bundlesCounter.inc({
        bundle_format: 'ans-104',
        contiguous_data_type: 'data_item',
      });
      eventEmitter.emit(events.ANS104_NESTED_BUNDLE_INDEXED, item);
      eventEmitter.emit(events.ANS104_BUNDLE_INDEXED, item);
    }
  },
);

export const txFetcher = new TransactionFetcher({
  log,
  chainSource: arweaveClient,
  eventEmitter,
});
metrics.registerQueueLengthGauge('txFetcher', {
  length: () => txFetcher.queueDepth(),
});

// Async fetch block TXs that failed sync fetch
eventEmitter.on(events.BLOCK_TX_FETCH_FAILED, ({ id: txId }) => {
  txFetcher.queueTxId({ txId });
});

const txImporter = new TransactionImporter({
  log,
  chainIndex,
  eventEmitter,
});
metrics.registerQueueLengthGauge('txImporter', {
  length: () => txImporter.queueDepth(),
});

// Queue fetched TXs to
eventEmitter.addListener(events.TX_FETCHED, (tx: PartialJsonTransaction) => {
  txImporter.queueTx(tx);
});

export const txRepairWorker = new TransactionRepairWorker({
  log,
  chainIndex,
  txFetcher,
});

const txOffsetImporter = new TransactionOffsetImporter({
  log,
  chainSource: arweaveClient,
  chainOffsetIndex,
});
metrics.registerQueueLengthGauge('txOffsetImporter', {
  length: () => txOffsetImporter.queueDepth(),
});

export const txOffsetRepairWorker = new TransactionOffsetRepairWorker({
  log,
  chainOffsetIndex,
  txOffsetIndexer: txOffsetImporter,
});

// bundleRepairWorker is defined further down — it depends on
// ans104Unbundler which is constructed later in this file.

const peerRequestLimiter = new PeerRequestLimiter(
  config.PEER_MAX_CONCURRENT_OUTBOUND,
);

// One set of 429 cooldowns for both data sources: they ask the same gateways,
// so a gateway throttling one is throttling the other.
const gatewayThrottle = new GatewayThrottle({
  log,
  enabled: config.GATEWAYS_THROTTLE_BACKOFF_ENABLED,
  defaultMs: config.GATEWAYS_THROTTLE_BACKOFF_DEFAULT_MS,
  maxMs: config.GATEWAYS_THROTTLE_BACKOFF_MAX_MS,
});

const baseGatewaysDataSource = new GatewaysDataSource({
  log,
  trustedGatewaysUrls: config.TRUSTED_GATEWAYS_URLS,
  throttle: gatewayThrottle,
});

const rootBundleGatewaysDataSource = new GatewaysDataSource({
  log,
  trustedGatewaysUrls: config.TRUSTED_GATEWAYS_URLS,
  fallbackToBasePath: true,
  throttle: gatewayThrottle,
});

// Wrap with filtering for general gateway forwarding
const gatewaysDataSource = new FilteredContiguousDataSource({
  name: 'gateway',
  log,
  dataSource: baseGatewaysDataSource,
  blockedOrigins: config.TRUSTED_GATEWAYS_BLOCKED_ORIGINS,
  blockedIpsAndCidrs: config.TRUSTED_GATEWAYS_BLOCKED_IPS_AND_CIDRS,
});

/**
 * What the index-swarm sidecar publishes, as the gateway sees it. One instance
 * backs both the /ar-io/indexes routes and the `indexes` block of
 * /ar-io/info, so a band is advertised exactly when it is servable.
 */
export const publishedIndexes = new PublishedIndexes({
  log,
  publishedDir: config.INDEXES_PUBLISHED_DIR,
  // After the first request, rechecked off the request path every 5 s: a
  // stat can wait behind a saturated libuv thread pool (a cache sweep on a
  // slow disk), and requests must not.
  revalidateMs: 5_000,
});

/**
 * The `.torrent` files served for published bands, each with this gateway's
 * WebSeed added when its public origin is known, so a stock BitTorrent
 * client can finish a band no peer is delivering. One instance backs the
 * torrent route and the feeds, so an enclosure's length is the served one.
 */
export const publishedTorrents = new PublishedTorrents({
  log,
  publishedDir: config.INDEXES_PUBLISHED_DIR,
  publicOrigin: config.INDEXES_TORRENT_WEBSEED
    ? config.INDEXES_PUBLIC_URL
    : undefined,
});

/**
 * The RSS feeds of what this gateway publishes, one per index, built from
 * the same view as the routes. No feeds without a public origin.
 */
export const indexFeedSource = new IndexBandFeedSource({
  log,
  published: publishedIndexes,
  baseUrl: config.INDEXES_PUBLIC_URL,
  torrents: publishedTorrents,
});

/**
 * On a node that does not sign, what the signing node publishes, so
 * /ar-io/info advertises it here too. Undefined unless configured.
 */
export const upstreamPublishedIndexes = (() => {
  if (config.INDEXES_ADVERTISE_FROM_URL === undefined) return undefined;
  if (config.AR_IO_WALLET === undefined) {
    log.warn(
      'INDEXES_ADVERTISE_FROM_URL is set but AR_IO_WALLET is not; not advertising indexes',
    );
    return undefined;
  }
  const upstream = new UpstreamPublishedIndexes({
    log,
    url: config.INDEXES_ADVERTISE_FROM_URL,
    wallet: config.AR_IO_WALLET,
  });
  upstream.start();
  return upstream;
})();

export const arIOPeerManager = new ArIOPeerManager({
  log,
  networkProcess,
  nodeWallet: config.AR_IO_WALLET,
  peerListCachePath: config.AR_IO_PEER_LIST_CACHE_PATH,
});

const baseArIODataSource = new ArIODataSource({
  log,
  peerManager: arIOPeerManager,
  dataAttributesStore,
  peerRequestLimiter,
});

// Wrap with filtering for peer forwarding (same blocked lists as gateway forwarding)
export const arIODataSource = new FilteredContiguousDataSource({
  name: 'arIO',
  log,
  dataSource: baseArIODataSource,
  blockedOrigins: config.TRUSTED_GATEWAYS_BLOCKED_ORIGINS,
  blockedIpsAndCidrs: config.TRUSTED_GATEWAYS_BLOCKED_IPS_AND_CIDRS,
});

export const arIOChunkSource = new ArIOChunkSource({
  log,
  peerManager: arIOPeerManager,
});

// Configure chunk sources using comma-separated retrieval orders
export const chunkMetaDataSource = createChunkMetadataSource({
  log,
  arweaveClient,
  legacyPsql,
  arIOChunkSource,
  chunkMetadataRetrievalOrder: config.CHUNK_METADATA_RETRIEVAL_ORDER,
  chunkMetadataSourceParallelism: config.CHUNK_METADATA_SOURCE_PARALLELISM,
});

// Chunk cache eviction index handle (ADR 005). Handed to the store only when
// the feature is enabled, so an absent handle disables the write/read hooks
// entirely. `db` structurally satisfies ChunkDataCacheIndex.
const chunkDataCacheIndex: ChunkDataCacheIndex | undefined =
  config.ENABLE_CHUNK_DATA_CACHE_INDEX ? db : undefined;

// The one chunk data store. Created before the chunk data source so that the
// read-through cache writes through it: chunks cached on the serving path must
// reach the eviction index, or the evictor never sees them and the cache is
// reclaimed only by the filesystem walk (ar-io-node #944). Also the
// ChunkRetrievalService fast path (cache lookup by absoluteOffset).
export const chunkDataStore = new FsChunkDataStore({
  log,
  baseDir: 'data/chunks',
  chunkDataCacheIndex,
});

const chunkDataSource = createChunkDataSource({
  log,
  arweaveClient,
  awsS3Client: awsClient?.S3,
  legacyAwsS3Client: legacyAwsS3Client?.S3,
  arIOChunkSource,
  chunkDataRetrievalOrder: config.CHUNK_DATA_RETRIEVAL_ORDER,
  chunkDataSourceParallelism: config.CHUNK_DATA_SOURCE_PARALLELISM,
  chunkDataStore,
});

const fullChunkSource = new FullChunkSource(
  chunkMetaDataSource,
  chunkDataSource,
);

// Conditionally wrap with rebroadcasting if sources are configured
export const chunkSource =
  config.CHUNK_REBROADCAST_SOURCES.length > 0
    ? new RebroadcastingChunkSource({
        log,
        chunkSource: fullChunkSource,
        chunkBroadcaster: arweaveClient,
        options: {
          sources: config.CHUNK_REBROADCAST_SOURCES,
          rateLimitTokens: config.CHUNK_REBROADCAST_RATE_LIMIT_TOKENS,
          rateLimitInterval: config.CHUNK_REBROADCAST_RATE_LIMIT_INTERVAL,
          maxConcurrent: config.CHUNK_REBROADCAST_MAX_CONCURRENT,
          dedupTtlSeconds: config.CHUNK_REBROADCAST_DEDUP_TTL_SECONDS,
          minSuccessCount: config.CHUNK_REBROADCAST_MIN_SUCCESS_COUNT,
        },
      })
    : fullChunkSource;

export const chunkMetadataStore = new FsChunkMetadataStore({
  log,
  baseDir: 'data/chunks/metadata',
});

// Transaction boundary sources for chunk retrieval.
// Uses DB-first strategy: DB → chunk-metadata anchor → tx_path validation
// → chain (slowest).
const dbBoundarySource = new DatabaseTxBoundarySource({ log, db });

// tx_path validation fetches its chunk from AR.IO peers, so it follows the
// operator's choice of chunk metadata sources: a gateway that takes
// `ar-io-network` out of CHUNK_METADATA_RETRIEVAL_ORDER asks no AR.IO peer
// for an offset at all. (It did regardless, which kept a loop between
// gateways open after the operator had closed the obvious path.)
const txPathBoundarySource = config.CHUNK_METADATA_RETRIEVAL_ORDER.includes(
  'ar-io-network',
)
  ? new TxPathValidationSource({
      log,
      unvalidatedChunkSource: arIOChunkSource,
      arweaveClient,
    })
  : undefined;

const chainBoundarySource = config.CHUNK_OFFSET_CHAIN_FALLBACK_ENABLED
  ? new ChainTxBoundarySource({ log, arweaveClient })
  : undefined;

// Reference peers for chunk-metadata anchoring: its own setting when given,
// else the root-TX pool, else the trusted gateways, all in priority order.
const chunkAnchorPeerUrls = resolveAnchorPeerUrls({
  explicit: config.CHUNK_METADATA_ANCHOR_PEER_URLS,
  rootTx: config.GATEWAYS_ROOT_TX_URLS,
  trusted: config.TRUSTED_GATEWAYS_URLS,
});

const chunkMetadataAnchorSource =
  config.CHUNK_METADATA_ANCHOR_ENABLED && chunkAnchorPeerUrls.length > 0
    ? new ChunkMetadataAnchorSource({
        log,
        peerUrls: chunkAnchorPeerUrls,
        requestTimeoutMs: config.CHUNK_METADATA_ANCHOR_REQUEST_TIMEOUT_MS,
        cacheSize: config.CHUNK_METADATA_ANCHOR_TX_CACHE_SIZE,
        cacheTtlMs: config.CHUNK_METADATA_ANCHOR_TX_CACHE_TTL_SECONDS * 1000,
        missCacheTtlMs:
          config.CHUNK_METADATA_ANCHOR_MISS_CACHE_TTL_SECONDS * 1000,
        // Wrap the chain client to match anchorChunkMetadata's string-typed
        // contract — weave-scale offsets need to round-trip through BigInt
        // without Number.MAX_SAFE_INTEGER loss.
        fetchTxOffset: async (txId, signal) => {
          const r = await arweaveClient.getTxOffset(txId, signal);
          return { size: String(r.size), offset: String(r.offset) };
        },
        fetchTransaction: async (txId, signal) => {
          // arweaveClient.getTx doesn't currently thread signal; the
          // outer composite still aborts via its own throwIfAborted
          // checks, so worst case is one extra in-flight tx fetch on
          // cancel — bounded and harmless.
          signal?.throwIfAborted();
          const tx = await arweaveClient.getTx({ txId });
          return { data_root: tx.data_root };
        },
      })
    : undefined;

if (config.CHUNK_METADATA_ANCHOR_ENABLED && chunkAnchorPeerUrls.length === 0) {
  log.warn(
    'CHUNK_METADATA_ANCHOR_ENABLED=true but no anchor peers (CHUNK_METADATA_ANCHOR_PEER_URLS, GATEWAYS_ROOT_TX_URLS, TRUSTED_GATEWAYS_URLS); anchor source disabled',
  );
}

const txBoundarySource = new CompositeTxBoundarySource({
  log,
  dbSource: dbBoundarySource,
  anchorSource: chunkMetadataAnchorSource,
  txPathSource: txPathBoundarySource,
  chainSource: chainBoundarySource,
  chainFallbackConcurrencyLimit: config.CHUNK_OFFSET_CHAIN_FALLBACK_CONCURRENCY,
});

// ChunkRetrievalService encapsulates the chunk retrieval pipeline with fast path support
export const chunkRetrievalService = new ChunkRetrievalService({
  log,
  chunkSource,
  txBoundarySource,
  chunkDataStore,
  chunkMetadataStore,
  peerOriginMode: config.CHUNK_PEER_ORIGIN_MODE,
});

// Optimistic chunk ingest GC: evicts cached chunks whose data_root never
// confirms on-chain, plus a disk-pressure backstop. Only runs when ingest
// caching is enabled.
export const chunkIngestGcWorker = config.CHUNK_INGEST_CACHE_ENABLED
  ? new ChunkIngestGcWorker({
      log,
      chunkDataStore,
      chunkMetadataStore,
      chunkPlacementIndex: db,
    })
  : undefined;
if (chunkIngestGcWorker !== undefined) {
  chunkIngestGcWorker.start();
  registerCleanupHandler('chunkIngestGcWorker', async () => {
    await chunkIngestGcWorker.stop();
  });
}

// Create the base TX chunks data source
const chunkRequestLimit = pLimit(config.CHUNK_REQUEST_CONCURRENCY);
const baseTxChunksDataSource = new TxChunksDataSource({
  log,
  chainSource: arweaveClient,
  chunkSource,
  concurrencyLimit: chunkRequestLimit,
  firstDataTimeoutMs: config.CHUNK_FIRST_DATA_TIMEOUT_MS,
  txGeometrySource: config.TX_CHUNKS_GEOMETRY_DB_ENABLED ? db : undefined,
  geometryCacheSize: config.TX_CHUNKS_GEOMETRY_CACHE_SIZE,
});

// ANS-104 offset source for parsing bundle headers from chunks
const ans104ChunksOffsetSource = new Ans104OffsetSource({
  log,
  dataSource: baseTxChunksDataSource,
});

// ANS-104 offset source for parsing bundle headers from trusted gateways
const ans104GatewaysOffsetSource = new Ans104OffsetSource({
  log,
  dataSource: rootBundleGatewaysDataSource,
});

// Create base data source for CDB64 remote fetching
// This uses sources that don't require rootTxIndex to avoid circular dependencies.
// CDB files are typically L1 transactions or accessible via gateways.
function getCdb64BaseDataSource(
  sourceName: string,
): ContiguousDataSource | undefined {
  switch (sourceName) {
    case 'gateways':
      return baseGatewaysDataSource;
    case 'chunks':
      return baseTxChunksDataSource;
    case 'tx-data':
      return arweaveClient;
    default:
      log.warn('Unknown CDB64 retrieval source', { source: sourceName });
      return undefined;
  }
}

const cdb64DataSources: ContiguousDataSource[] = [];
for (const sourceName of config.CDB64_REMOTE_RETRIEVAL_ORDER) {
  const dataSource = getCdb64BaseDataSource(sourceName);
  if (dataSource !== undefined) {
    cdb64DataSources.push(dataSource);
  }
}

const cdb64BaseDataSource =
  cdb64DataSources.length > 0
    ? new SequentialDataSource({ log, dataSources: cdb64DataSources })
    : undefined;

// Global semaphore for limiting concurrent CDB64 HTTP requests
const cdb64HttpSemaphore = new Semaphore(
  config.CDB64_REMOTE_MAX_CONCURRENT_REQUESTS,
  {
    onTimeout: () => {
      metrics.rootTxSemaphoreTimeoutTotal.inc({ name: 'cdb64_remote' });
    },
  },
);

metrics.registerSemaphoreMetrics('cdb64_remote', cdb64HttpSemaphore);

// Build root TX indexes based on configuration
//
// One Cdb64RootTxIndex serves both `cdb` and `cdb-remote`, so every CDB64
// file is opened and every directory watched once. Without `cdb-remote` in
// the order, `cdb` is that index itself and asks every source, local and
// remote, as it always has. With it, `cdb` asks only local-disk sources and
// `cdb-remote` the ones read over the network (see cdb64SourceLocality).
let cdb64RootTxIndex: Cdb64RootTxIndex | undefined;
const cdbScope = cdbLookupScope(config.ROOT_TX_LOOKUP_ORDER);

/**
 * The shared CDB64 index, created on first use with its cleanup handler.
 */
function getCdb64RootTxIndex(): Cdb64RootTxIndex {
  if (cdb64RootTxIndex === undefined) {
    const index = new Cdb64RootTxIndex({
      log,
      sources: config.CDB64_ROOT_TX_INDEX_SOURCES,
      watch: config.CDB64_ROOT_TX_INDEX_WATCH,
      contiguousDataSource: cdb64BaseDataSource,
      remoteCacheMaxRegions: config.CDB64_REMOTE_CACHE_MAX_REGIONS,
      remoteCacheTtlMs: config.CDB64_REMOTE_CACHE_TTL_MS,
      remoteRequestTimeoutMs: config.CDB64_REMOTE_REQUEST_TIMEOUT_MS,
      remoteSemaphore: cdb64HttpSemaphore,
      remoteSemaphoreTimeoutMs: config.CDB64_REMOTE_SEMAPHORE_TIMEOUT_MS,
    });
    registerCleanupHandler('cdb64-root-tx-index', async () => {
      await index.close();
    });
    cdb64RootTxIndex = index;
  }
  return cdb64RootTxIndex;
}

/**
 * The CDB64 index the `/ar-io/offsets/:id` route reads, set only when `cdb`
 * is in `ROOT_TX_LOOKUP_ORDER` (a `cdb-remote`-only order leaves it unset).
 */
let offsetsCdb64RootTxIndex: Cdb64RootTxIndex | undefined;

/**
 * Looks an ID up in the CDB64 index's sources on local disk only, with no
 * network request (see {@link Cdb64RootTxIndex.getLocalRootTx}). Undefined
 * when `cdb` is not in `ROOT_TX_LOOKUP_ORDER`.
 */
export const lookupLocalCdb64RootTx = async (
  id: string,
): Promise<RootTxLookupResult | undefined> =>
  offsetsCdb64RootTxIndex?.getLocalRootTx(id);
const rootTxIndexes: DataItemRootIndex[] = [];

for (const sourceName of config.ROOT_TX_LOOKUP_ORDER) {
  switch (sourceName.toLowerCase()) {
    case 'turbo':
      rootTxIndexes.push(
        new TurboRootTxIndex({
          log,
          turboEndpoint: config.TURBO_ENDPOINT,
          requestTimeoutMs: config.TURBO_REQUEST_TIMEOUT_MS,
          requestRetryCount: config.TURBO_REQUEST_RETRY_COUNT,
          cache: turboOffsetsCache,
        }),
      );
      break;

    case 'peers':
      if (Object.keys(config.PEERS_ROOT_TX_URLS).length > 0) {
        rootTxIndexes.push(
          new PeersRootTxIndex({
            log,
            peerUrls: config.PEERS_ROOT_TX_URLS,
            requestTimeoutMs: config.PEERS_ROOT_TX_REQUEST_TIMEOUT_MS,
            rateLimitBurstSize: config.PEERS_ROOT_TX_RATE_LIMIT_BURST_SIZE,
            rateLimitTokensPerInterval:
              config.PEERS_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL,
            rateLimitInterval: config.PEERS_ROOT_TX_RATE_LIMIT_INTERVAL,
            cache: peerOffsetsCache,
          }),
        );
      } else {
        log.warn(
          'Peers root TX source configured but PEERS_ROOT_TX_URLS is empty',
        );
      }
      break;

    case 'gateways':
      if (Object.keys(config.GATEWAYS_ROOT_TX_URLS).length > 0) {
        rootTxIndexes.push(
          new GatewaysRootTxIndex({
            log,
            trustedGatewaysUrls: config.GATEWAYS_ROOT_TX_URLS,
            requestTimeoutMs: config.GATEWAYS_ROOT_TX_REQUEST_TIMEOUT_MS,
            rateLimitBurstSize: config.GATEWAYS_ROOT_TX_RATE_LIMIT_BURST_SIZE,
            rateLimitTokensPerInterval:
              config.GATEWAYS_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL,
            rateLimitInterval: config.GATEWAYS_ROOT_TX_RATE_LIMIT_INTERVAL,
            cache: gatewayOffsetsCache,
          }),
        );
      } else {
        log.warn('Gateways source configured but no gateways defined');
      }
      break;

    case 'graphql':
      if (Object.keys(config.GRAPHQL_ROOT_TX_GATEWAYS_URLS).length > 0) {
        rootTxIndexes.push(
          new GraphQLRootTxIndex({
            log,
            trustedGatewaysUrls: config.GRAPHQL_ROOT_TX_GATEWAYS_URLS,
            cache: rootTxCache,
          }),
        );
      } else {
        log.warn('GraphQL source configured but no GraphQL gateways defined');
      }
      break;

    case 'hyperbeam':
      if (config.HYPERBEAM_ENDPOINT !== undefined) {
        rootTxIndexes.push(
          new HyperBeamRootTxIndex({
            log,
            hyperbeamEndpoint: config.HYPERBEAM_ENDPOINT,
            txBoundarySource: dbBoundarySource,
            ans104OffsetSource: ans104ChunksOffsetSource,
            dataAttributesStore,
            cache: hyperbeamOffsetsCache,
          }),
        );
      } else {
        log.warn('HyperBEAM source configured but no endpoint defined');
      }
      break;

    case 'db':
      rootTxIndexes.push(db as DataItemRootIndex);
      break;

    case 'cdb': {
      const index = getCdb64RootTxIndex();
      offsetsCdb64RootTxIndex = index;
      rootTxIndexes.push(
        cdbScope === 'all' ? index : new Cdb64LocalRootTxIndex(index),
      );
      break;
    }

    case CDB_REMOTE_LOOKUP_SOURCE:
      rootTxIndexes.push(new Cdb64RemoteRootTxIndex(getCdb64RootTxIndex()));
      break;

    default:
      log.warn('Unknown root TX source in configuration', {
        source: sourceName,
      });
  }
}

// Validate that at least one source is configured
if (rootTxIndexes.length === 0) {
  log.warn(
    'No valid root TX sources configured - root resolution will be unavailable',
  );
}

// Create composite root TX index with circuit breakers
export const rootTxIndex = new CompositeRootTxIndex({
  log,
  indexes: rootTxIndexes,
});

// Resolver for data item metadata (used by /tx/:id and tag headers)
// Tries gateways first (faster), then falls back to Arweave nodes via chunks
export const dataItemMetaResolver = new TxMetadataResolver({
  log,
  txStore,
  gqlQueryable,
  rootTxIndex,
  ans104OffsetSources: [ans104GatewaysOffsetSource, ans104ChunksOffsetSource],
  dataItemIndexWriter: db,
  resolveConcurrency: config.TX_METADATA_RESOLVE_CONCURRENCY,
});

// Resolver passed to data handlers for tag response headers. When the feature
// is disabled the handlers receive undefined and skip header resolution.
export const dataItemTagHeaderResolver =
  config.ARWEAVE_TAG_RESPONSE_HEADERS_ENABLED
    ? dataItemMetaResolver
    : undefined;

// Offset-aware version of gateways data source that uses cached upstream offsets
// Uses unfiltered base source to avoid blocking legitimate chunk retrieval
const offsetAwareGatewaysDataSource = new RootParentDataSource({
  log,
  dataSource: rootBundleGatewaysDataSource,
  dataAttributesStore,
  dataItemRootTxIndex: rootTxIndex,
  ans104OffsetSource: ans104GatewaysOffsetSource,
  fallbackToLegacyTraversal: config.ENABLE_DATA_ITEM_ROOT_TX_SEARCH,
  allowPassthroughWithoutOffsets: config.ENABLE_PASSTHROUGH_WITHOUT_OFFSETS,
});

// Regular chunks data source (no data item resolution)
const txChunksDataSource: ContiguousDataSource = baseTxChunksDataSource;

// Chunks data source with offset-aware data item resolution
const txChunksOffsetAwareSource = new RootParentDataSource({
  log,
  dataSource: baseTxChunksDataSource,
  dataAttributesStore,
  dataItemRootTxIndex: rootTxIndex,
  ans104OffsetSource: ans104ChunksOffsetSource,
  fallbackToLegacyTraversal: config.ENABLE_DATA_ITEM_ROOT_TX_SEARCH,
  allowPassthroughWithoutOffsets: config.ENABLE_PASSTHROUGH_WITHOUT_OFFSETS,
});

/**
 * The remote fallback of `GET /ar-io/offsets/:id` (OFFSETS_REMOTE_LOOKUP_*):
 * asks only its own `peers` root TX source for a hint naming the item's root, then finds the item in that root's own bundle index and
 * authenticates it by its signature over the full item, everything read from
 * Arweave chunks (which also proves the root is an L1 transaction holding
 * those bytes). The root's data size bounds the walk: from this node's index
 * for a stable root, else from the chain. Nothing is written to data
 * attributes.
 */
const offsetsRemoteLocator = new VerifiedItemLocator({
  log,
  // Chunk reads for verification never rebroadcast: the chunk source here
  // is the unwrapped one (no CHUNK_REBROADCAST_SOURCES side effect). It still
  // shares the chunk request limit (CHUNK_REQUEST_CONCURRENCY) and the
  // trusted node with ordinary retrievals. Built only when the feature is
  // enabled; never read otherwise.
  dataSource: config.OFFSETS_REMOTE_LOOKUP_ENABLED
    ? new TxChunksDataSource({
        log,
        chainSource: arweaveClient,
        chunkSource: fullChunkSource,
        concurrencyLimit: chunkRequestLimit,
        firstDataTimeoutMs: config.CHUNK_FIRST_DATA_TIMEOUT_MS,
        txGeometrySource: config.TX_CHUNKS_GEOMETRY_DB_ENABLED ? db : undefined,
        geometryCacheSize: config.TX_CHUNKS_GEOMETRY_CACHE_SIZE,
      })
    : baseTxChunksDataSource,
  verifyMaxBytes: config.OFFSETS_REMOTE_VERIFY_MAX_BYTES,
  onDecoySkipped: () =>
    metrics.offsetsRemoteLookupTotal.inc({ outcome: 'decoy_skipped' }),
});

const offsetsRootDataSize = async (
  rootTxId: string,
  signal: AbortSignal,
): Promise<number> => {
  const location =
    await rootArweaveLocationSource.getRootArweaveLocation(rootTxId);
  if (location !== undefined) {
    return location.dataSize;
  }
  return (await arweaveClient.getTxOffset(rootTxId, signal)).size;
};

/**
 * The root TX lookup the offsets route's hints use: `peers` only (the one
 * valid OFFSETS_REMOTE_LOOKUP_SOURCES value), as a PeersRootTxIndex separate
 * from the data path's, with its own per-peer token buckets, cache and
 * circuit breaker (metric label `offsets-hint-peers-root-tx-index`), so hints
 * never spend the data path's peer tokens or flip its breaker state. Peers
 * honour the lookup's abort signal. Built only when the feature is enabled
 * and `peers` is configured, so nothing changes while it is off.
 */
// The hint index's own peer offsets cache; a hint the locator rejects is
// evicted from it, so the next attempt asks the peer again.
const offsetsHintPeerCache = new LRUCache<string, CachedPeerOffsets>({
  max: config.ROOT_TX_CACHE_MAX_SIZE,
  ttl: config.ROOT_TX_CACHE_TTL_MS,
});

const offsetsHintRootTxIndex: CompositeRootTxIndex | undefined =
  config.OFFSETS_REMOTE_LOOKUP_ENABLED &&
  config.ROOT_TX_LOOKUP_ORDER.some((s) => s.toLowerCase() === 'peers') &&
  Object.keys(config.PEERS_ROOT_TX_URLS).length > 0
    ? new CompositeRootTxIndex({
        log,
        breakerNamePrefix: 'offsets-hint-',
        indexes: [
          new PeersRootTxIndex({
            log,
            peerUrls: config.PEERS_ROOT_TX_URLS,
            requestTimeoutMs: config.PEERS_ROOT_TX_REQUEST_TIMEOUT_MS,
            rateLimitBurstSize: config.PEERS_ROOT_TX_RATE_LIMIT_BURST_SIZE,
            rateLimitTokensPerInterval:
              config.PEERS_ROOT_TX_RATE_LIMIT_TOKENS_PER_INTERVAL,
            rateLimitInterval: config.PEERS_ROOT_TX_RATE_LIMIT_INTERVAL,
            cache: offsetsHintPeerCache,
          }),
        ],
      })
    : undefined;
if (
  config.OFFSETS_REMOTE_LOOKUP_ENABLED &&
  offsetsHintRootTxIndex === undefined
) {
  log.warn(
    'OFFSETS_REMOTE_LOOKUP_ENABLED but `peers` is not configured (ROOT_TX_LOOKUP_ORDER, PEERS_ROOT_TX_URLS); the remote offsets lookup finds no hints',
  );
}

export const offsetsRemoteLookup = new RemoteOffsetsLookup({
  enabled: config.OFFSETS_REMOTE_LOOKUP_ENABLED,
  maxConcurrency: config.OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY,
  negativeCacheTtlMs: config.OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS,
  timeoutMs: config.OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS,
  ratePerMinute: config.OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE,
  onOutcome: (outcome) => metrics.offsetsRemoteLookupTotal.inc({ outcome }),
  resolve: (id, signal) =>
    locateFromRemoteHint({
      id,
      signal,
      log,
      lookupHint: async (hintSignal) =>
        offsetsHintRootTxIndex?.getRootTx(id, {
          sources: config.OFFSETS_REMOTE_LOOKUP_SOURCES,
          accept: (result) => result.rootTxId !== id,
          signal: hintSignal,
        }),
      onHintRejected: () => {
        offsetsHintPeerCache.delete(id);
      },
      locate: async ({
        id: itemId,
        rootTxId,
        targetDataOffset,
        targetItemOffset,
        signal: s,
      }) =>
        offsetsRemoteLocator.locate({
          id: itemId,
          rootTxId,
          rootDataSize: await offsetsRootDataSize(rootTxId, s),
          targetDataOffset,
          targetItemOffset,
          signal: s,
        }),
    }),
});

const s3DataSource =
  awsClient !== undefined && config.AWS_S3_CONTIGUOUS_DATA_BUCKET !== undefined
    ? new S3DataSource({
        log,
        s3Client: awsClient.S3,
        s3Bucket: config.AWS_S3_CONTIGUOUS_DATA_BUCKET,
        s3Prefix: config.AWS_S3_CONTIGUOUS_DATA_PREFIX,
        awsClient,
      })
    : undefined;

const turboS3DataSource =
  turboAwsClient !== undefined &&
  config.AWS_S3_TURBO_CONTIGUOUS_DATA_BUCKET !== undefined
    ? new S3DataSource({
        log,
        s3Client: turboAwsClient.S3,
        s3Bucket: config.AWS_S3_TURBO_CONTIGUOUS_DATA_BUCKET,
        s3Prefix: config.AWS_S3_TURBO_CONTIGUOUS_DATA_PREFIX,
        awsClient: turboAwsClient,
      })
    : undefined;

const turboElasticacheDataSource =
  config.AWS_ELASTICACHE_TURBO_HOST !== undefined
    ? new TurboRedisDataSource({
        redisHost: config.AWS_ELASTICACHE_TURBO_HOST,
        redisUseTls: config.AWS_ELASTICACHE_TURBO_USE_TLS,
        redisPort:
          config.AWS_ELASTICACHE_TURBO_PORT !== undefined
            ? +config.AWS_ELASTICACHE_TURBO_PORT
            : undefined,
        log,
      })
    : undefined;

const turboDynamoDBDataSource =
  config.AWS_DYNAMODB_TURBO_REGION !== undefined
    ? new TurboDynamoDbDataSource({
        log,
        region: config.AWS_DYNAMODB_TURBO_REGION,
        endpoint: config.AWS_DYNAMODB_TURBO_ENDPOINT,
        assumeRoleArn: config.AWS_DYNAMODB_TURBO_ASSUME_ROLE_ARN,
        dataAttributesStore,
      })
    : undefined;

// Create chunk data cache cleanup worker
export const chunkDataFsCacheCleanupWorker =
  config.ENABLE_CHUNK_DATA_CACHE_CLEANUP
    ? new FsCleanupWorker({
        log,
        basePath: 'data/chunks',
        dataType: 'chunk_data',
        // Disk-pressure watermarks (all opt-in; 0 => pure age-based cleanup)
        lowWatermarkPercent: config.CHUNK_DATA_CACHE_LOW_WATERMARK_PERCENT,
        highWatermarkPercent: config.CHUNK_DATA_CACHE_HIGH_WATERMARK_PERCENT,
        minFreeBytes: config.CHUNK_DATA_CACHE_MIN_FREE_BYTES,
        aggressiveMinAgeSeconds:
          config.CHUNK_DATA_CACHE_AGGRESSIVE_MIN_AGE_SECONDS,
        // Stats are passed by the worker to avoid redundant stat calls
        shouldDelete: async (_path, stats, ctx) => {
          // Use the more recent of atime or mtime, matching contiguous data cleanup pattern
          const mostRecentTimeMs =
            stats.atime > stats.mtime ? stats.atimeMs : stats.mtimeMs;
          const ageInSeconds = (Date.now() - mostRecentTimeMs) / 1000;

          if (config.CHUNK_DATA_CACHE_CLEANUP_THRESHOLD <= 0) {
            return false;
          }

          // Under disk pressure ctx.thresholdScale (< 1) tightens retention,
          // floored at ctx.minAgeSeconds so hot/fresh chunks are never evicted.
          // With watermarks disabled ctx is the normal context (scale 1, floor
          // 0), so this is exactly the base threshold — unchanged behavior.
          return (
            ageInSeconds >
            scaledThresholdSeconds(
              config.CHUNK_DATA_CACHE_CLEANUP_THRESHOLD,
              ctx,
            )
          );
        },
      })
    : undefined;

// Dead symlink cleanup worker
// Runs periodically to remove symlinks pointing to deleted files
const symlinkCleanupWorker = config.ENABLE_CHUNK_SYMLINK_CLEANUP
  ? new SymlinkCleanupWorker({
      log,
      directories: [
        'data/chunks/data/by-absolute-offset',
        'data/chunks/metadata/by-absolute-offset',
      ],
      intervalMs: config.CHUNK_SYMLINK_CLEANUP_INTERVAL * 1000,
    })
  : undefined;

symlinkCleanupWorker?.start();
envoyEndpointHealthWorker?.start();

function getDataSource(sourceName: string): ContiguousDataSource | undefined {
  switch (sourceName) {
    case 's3':
      return s3DataSource;
    case 'turbo-s3':
      return turboS3DataSource;
    case 'turbo-elasticache':
      return turboElasticacheDataSource;
    case 'turbo-dynamodb':
      return turboDynamoDBDataSource;
    // Legacy names for backwards compatibility
    case 'ario-peer':
    case 'ar-io-peers': // Keep for backwards compatibility
    case 'ar-io-network': // New preferred name
      return arIODataSource;
    case 'trusted-gateways':
      return gatewaysDataSource;
    case 'trusted-gateways-offset-aware':
      return offsetAwareGatewaysDataSource;
    case 'chunks':
      return txChunksDataSource;
    case 'chunks-offset-aware':
      return txChunksOffsetAwareSource;
    case 'chunks-data-item': // Deprecated: use 'chunks-offset-aware' instead
      return txChunksOffsetAwareSource;
    case 'tx-data':
      return arweaveClient;
    default:
      throw new Error(`Unknown data source: ${sourceName}`);
  }
}

// Create sampling data source if enabled
let samplingDataSource: ContiguousDataSource | undefined;
if (config.ENABLE_SAMPLING_DATA_SOURCE) {
  const innerDataSource = getDataSource(config.SAMPLING_DATA_SOURCE!);
  if (innerDataSource === undefined) {
    throw new Error(
      `Sampling data source '${config.SAMPLING_DATA_SOURCE}' is not configured`,
    );
  }
  samplingDataSource = new SamplingContiguousDataSource({
    log,
    dataSource: innerDataSource,
    sourceName: config.SAMPLING_DATA_SOURCE!,
    samplingRate: config.SAMPLING_RATE,
    strategy: config.SAMPLING_STRATEGY,
  });
}

const onDemandDataSources: ContiguousDataSource[] = [];

// Add sampling source first if enabled (tried before normal sources)
if (samplingDataSource !== undefined) {
  onDemandDataSources.push(samplingDataSource);
}

for (const sourceName of config.ON_DEMAND_RETRIEVAL_ORDER) {
  const dataSource = getDataSource(sourceName);
  if (dataSource !== undefined) {
    onDemandDataSources.push(dataSource);
  } else {
    throw new Error(`Data source ${sourceName} not found!`);
  }
}

const backgroundDataSources: ContiguousDataSource[] = [];
for (const sourceName of config.BACKGROUND_RETRIEVAL_ORDER) {
  const dataSource = getDataSource(sourceName);
  if (dataSource !== undefined) {
    backgroundDataSources.push(dataSource);
  } else {
    throw new Error(`Background data source ${sourceName} not found!`);
  }
}

const dataContentAttributeImporter = new DataContentAttributeImporter({
  log,
  contiguousDataIndex: contiguousDataIndex,
});
metrics.registerQueueLengthGauge('dataContentAttributeImporter', {
  length: () => dataContentAttributeImporter.queueDepth(),
});

// TODO: Reinstate an S3 data store here when configuration better supports it
const contiguousDataStore = new FsDataStore({
  log,
  baseDir: 'data/contiguous',
});

// Cleanup index handle (the SQLite db) wired into the caches only when the
// index feature is enabled (PE-9131). db structurally satisfies
// ContiguousDataCacheIndex via the cache-index methods.
const contiguousDataCacheIndex: ContiguousDataCacheIndex | undefined =
  config.ENABLE_CONTIGUOUS_DATA_CACHE_INDEX ? db : undefined;

// Shared across both ReadThroughDataCache instances on purpose. What is being
// bounded is unfinished data in `contiguous/tmp` on a single disk, which both
// instances write to, so the budget has to be process-wide -- a per-instance
// semaphore would silently allow twice the configured concurrency.
const foregroundCacheSemaphore =
  config.FOREGROUND_CACHE_CONCURRENCY > 0
    ? new Semaphore(config.FOREGROUND_CACHE_CONCURRENCY)
    : undefined;

export const onDemandContiguousDataSource = new ReadThroughDataCache({
  log,
  dataSource:
    config.CACHE_ONLY_CLIENT_IPS_AND_CIDRS.length > 0
      ? new FilteredContiguousDataSource({
          name: 'cacheOnly',
          log,
          dataSource: new SequentialDataSource({
            log,
            dataSources: onDemandDataSources,
          }),
          blockedIpsAndCidrs: config.CACHE_ONLY_CLIENT_IPS_AND_CIDRS,
        })
      : new SequentialDataSource({
          log,
          dataSources: onDemandDataSources,
        }),
  metadataStore: contiguousMetadataStore,
  dataStore: contiguousDataStore,
  contiguousDataIndex,
  dataAttributesStore,
  dataContentAttributeImporter,
  contiguousDataCacheIndex,
  skipCache: config.SKIP_DATA_CACHE,
  eventEmitter,
  untrustedCacheRetryRate: config.UNTRUSTED_CACHE_RETRY_RATE,
  trustedCacheRetryRate: config.TRUSTED_CACHE_RETRY_RATE,
  backgroundCacheRangeMaxSize: config.BACKGROUND_CACHE_RANGE_MAX_SIZE,
  backgroundCacheRangeConcurrency: config.BACKGROUND_CACHE_RANGE_CONCURRENCY,
  foregroundCacheMaxSize: config.FOREGROUND_CACHE_MAX_SIZE,
  foregroundCacheSemaphore,
  foregroundCacheCoalesceTimeoutMs: config.FOREGROUND_CACHE_COALESCE_TIMEOUT_MS,
  foregroundCacheCoalesceMinSize: config.FOREGROUND_CACHE_COALESCE_MIN_SIZE,
  foregroundCacheCoalesceMaxAttempts:
    config.FOREGROUND_CACHE_COALESCE_MAX_ATTEMPTS,
});

export const backgroundContiguousDataSource = new ReadThroughDataCache({
  log,
  dataSource: new SequentialDataSource({
    log,
    dataSources: backgroundDataSources,
  }),
  metadataStore: contiguousMetadataStore,
  dataStore: contiguousDataStore,
  contiguousDataIndex,
  dataAttributesStore,
  dataContentAttributeImporter,
  contiguousDataCacheIndex,
  skipCache: config.SKIP_DATA_CACHE,
  eventEmitter,
  untrustedCacheRetryRate: config.UNTRUSTED_CACHE_RETRY_RATE,
  trustedCacheRetryRate: config.TRUSTED_CACHE_RETRY_RATE,
  foregroundCacheMaxSize: config.FOREGROUND_CACHE_MAX_SIZE,
  foregroundCacheSemaphore,
  foregroundCacheCoalesceTimeoutMs: config.FOREGROUND_CACHE_COALESCE_TIMEOUT_MS,
  foregroundCacheCoalesceMinSize: config.FOREGROUND_CACHE_COALESCE_MIN_SIZE,
  foregroundCacheCoalesceMaxAttempts:
    config.FOREGROUND_CACHE_COALESCE_MAX_ATTEMPTS,
});

// Index-driven chunk cache evictor (ADR 005): the chunk cache is reclaimed
// today only by FsCleanupWorker, whose walk was measured spending 99% of each
// batch cycle traversing rather than deleting. This queries the index instead.
//
// Two departures from the contiguous evictor are mandatory, not stylistic:
//  - It honours an AGE FLOOR. The contiguous evictor deliberately has none.
//    Evicting a chunk before its ingest placement confirms breaks upload
//    propagation silently, so CHUNK_DATA_CACHE_INDEX_MIN_AGE_SECONDS (derived
//    from the ingest confirmation timeouts, not configured independently)
//    excludes anything too young.
//  - It is size-aware, accumulating to a byte target, because data-root chunk
//    counts are skewed hard enough (p50 2, max ~11k) that coldest-first would
//    reclaim nothing.
//
// FsCleanupWorker stays available as the reconciler for untracked files.
export const chunkDataCacheEvictor = config.ENABLE_CHUNK_DATA_CACHE_INDEX
  ? new ChunkDataCacheEvictor({
      log,
      chunkDataStore,
      cacheIndex: db,
      usagePath: 'data/chunks',
    })
  : undefined;

// One-time backfill to adopt the pre-existing on-disk chunk cache into the
// index. Walks by-dataroot only; last_write/last_access are seeded from file
// mtime/atime, never from walk time -- seeding from walk time would make the
// whole cache look freshly written and stall eviction behind the age floor.
export const chunkDataCacheReconciler =
  config.ENABLE_CHUNK_DATA_CACHE_INDEX &&
  config.ENABLE_CHUNK_DATA_CACHE_INDEX_BACKFILL
    ? new ChunkDataCacheReconciler({
        log,
        cacheIndex: db,
        baseDir: 'data/chunks/data/by-dataroot',
      })
    : undefined;

// Index-driven contiguous cache evictor (PE-9131): reclaims by querying the
// SQLite cleanup index for the oldest blobs under disk pressure, instead of
// walking the (HDD-backed) cache directory tree. Uses the same watermark
// thresholds as the filesystem cleanup worker.
export const contiguousDataCacheEvictor =
  config.ENABLE_CONTIGUOUS_DATA_CACHE_INDEX
    ? new ContiguousDataCacheEvictor({
        log,
        dataStore: contiguousDataStore,
        cacheIndex: db,
        usagePath: 'data/contiguous',
      })
    : undefined;

// One-time backfill/reconciler to adopt a pre-existing on-disk cache into the
// index. Runs (in the background) only when both the index and backfill flags
// are set. The blob tree lives at data/contiguous/data (FsDataStore shards
// blobs under baseDir/data/<hh>/<hh>/<hash>).
export const contiguousDataCacheReconciler =
  config.ENABLE_CONTIGUOUS_DATA_CACHE_INDEX &&
  config.ENABLE_CONTIGUOUS_DATA_CACHE_INDEX_BACKFILL
    ? new ContiguousDataCacheReconciler({
        log,
        cacheIndex: db,
        baseDir: 'data/contiguous/data',
      })
    : undefined;

export const dataItemIndexer = new DataItemIndexer({
  log,
  eventEmitter,
  indexWriter: dataItemIndexWriter,
  maxQueueSize: config.DATA_ITEM_INDEXER_QUEUE_SIZE,
  workerCount: config.DATA_ITEM_INDEXER_WORKER_COUNT,
});
metrics.registerQueueLengthGauge('dataItemIndexer', {
  length: () => dataItemIndexer.queueDepth(),
});

const ans104DataIndexer = new Ans104DataIndexer({
  log,
  eventEmitter,
  indexWriter: nestedDataIndexWriter,
  contiguousDataIndex,
  maxQueueSize: config.ANS104_DATA_INDEXER_QUEUE_SIZE,
});
metrics.registerQueueLengthGauge('ans104DataIndexer', {
  length: () => ans104DataIndexer.queueDepth(),
});

const shouldUnbundleDataItems = () =>
  ans104DataIndexer.queueDepth() < config.MAX_DATA_ITEM_QUEUE_SIZE &&
  dataItemIndexer.queueDepth() < config.MAX_DATA_ITEM_QUEUE_SIZE;

const ans104Unbundler = new Ans104Unbundler({
  log,
  eventEmitter,
  filter: config.ANS104_UNBUNDLE_FILTER,
  contiguousDataSource: backgroundContiguousDataSource,
  dataItemIndexFilterString: config.ANS104_INDEX_FILTER_STRING,
  workerCount: config.ANS104_UNBUNDLE_WORKERS,
  getDataTimeoutMs: config.ANS104_UNBUNDLE_GET_DATA_TIMEOUT_MS,
  streamTotalTimeoutMs: config.ANS104_UNBUNDLE_STREAM_TOTAL_TIMEOUT_MS,
  parseJobTimeoutMs: config.ANS104_PARSE_JOB_TIMEOUT_MS,
  getDataWallClockTimeoutMs:
    config.ANS104_UNBUNDLE_GET_DATA_WALL_CLOCK_TIMEOUT_MS,
  shouldUnbundle: shouldUnbundleDataItems,
});
metrics.registerQueueLengthGauge('ans104Unbundler', {
  length: () => ans104Unbundler.queueDepth(),
});

// BundleRepairWorker depends on ans104Unbundler so it's constructed
// here, after Ans104Unbundler is available.
export const bundleRepairWorker = new BundleRepairWorker({
  log,
  bundleIndex,
  ans104Unbundler,
  unbundleFilter: config.ANS104_UNBUNDLE_FILTER_STRING,
  indexFilter: config.ANS104_INDEX_FILTER_STRING,
  shouldBackfillBundles: config.BACKFILL_BUNDLE_RECORDS,
  filtersChanged: config.FILTER_CHANGE_REPROCESS,
});

export const verificationDataImporter = new DataImporter({
  log,
  name: 'verificationDataImporter',
  contiguousDataSource: txChunksDataSource,
  workerCount: config.ANS104_DOWNLOAD_WORKERS,
  maxQueueSize: config.VERIFICATION_DATA_IMPORTER_QUEUE_SIZE,
});
metrics.registerQueueLengthGauge('verificationDataImporter', {
  length: () => verificationDataImporter.queueDepth(),
});
export const bundleDataImporter = new DataImporter({
  log,
  name: 'bundleDataImporter',
  contiguousDataSource: backgroundContiguousDataSource,
  ans104Unbundler,
  workerCount: config.ANS104_DOWNLOAD_WORKERS,
  maxQueueSize: config.BUNDLE_DATA_IMPORTER_QUEUE_SIZE,
});
metrics.registerQueueLengthGauge('bundleDataImporter', {
  length: () => bundleDataImporter.queueDepth(),
});
export type QueueBundleResponse = {
  // 'rejected': the importer's queue was full at admission, so the bundle was
  // not queued (it stays not fully indexed; the caller may retry).
  status: 'skipped' | 'queued' | 'rejected' | 'error';
  error?: string;
};
export async function queueBundle(
  item: NormalizedDataItem | PartialJsonTransaction,
  isPrioritized = false,
  bypassFilter = false,
): Promise<QueueBundleResponse> {
  try {
    if ('root_tx_id' in item && item.root_tx_id === null) {
      log.debug('Skipping download of optimistically indexed data item', {
        id: item.id,
        rootTxId: item.root_tx_id,
        parentId: item.parent_id,
      });
      return { status: 'skipped' };
    }

    await db.saveBundle({
      id: item.id,
      rootTransactionId: 'root_tx_id' in item ? item.root_tx_id : item.id,
      format: 'ans-104',
    });

    if (bypassFilter || (await config.ANS104_UNBUNDLE_FILTER.match(item))) {
      metrics.bundlesMatchedCounter.inc({ bundle_format: 'ans-104' });
      const {
        unbundleFilterId,
        indexFilterId,
        previousUnbundleFilterId,
        previousIndexFilterId,
        lastFullyIndexedAt,
      } = await db.saveBundle({
        id: item.id,
        format: 'ans-104',
        unbundleFilter: config.ANS104_UNBUNDLE_FILTER_STRING,
        indexFilter: config.ANS104_INDEX_FILTER_STRING,
        queuedAt: currentUnixTimestamp(),
      });

      if (
        unbundleFilterId !== null &&
        indexFilterId !== null &&
        unbundleFilterId === previousUnbundleFilterId &&
        indexFilterId === previousIndexFilterId &&
        // Only skip bundles that have been fully unbundled
        lastFullyIndexedAt != null
      ) {
        log.info('Skipping fully unbundled bundle', {
          id: item.id,
        });
        return { status: 'skipped' };
      }

      const admitted = await bundleDataImporter.queueItem(
        {
          ...item,
          index:
            'parent_index' in item && item.parent_index !== undefined
              ? item.parent_index
              : -1, // parent indexes are not needed for L1
        },
        isPrioritized,
        bypassFilter,
      );
      if (!admitted) {
        return { status: 'rejected' };
      }
      metrics.bundlesQueuedCounter.inc({ bundle_format: 'ans-104' });
    } else {
      await db.saveBundle({
        id: item.id,
        format: 'ans-104',
        unbundleFilter: config.ANS104_UNBUNDLE_FILTER_STRING,
        skippedAt: currentUnixTimestamp(),
      });
    }

    return { status: 'queued' };
  } catch (error: any) {
    log.error('Error saving or queueing bundle', {
      message: error.message,
      stack: error.stack,
    });

    return { status: 'error', error: 'Error queueing bundle' };
  }
}

// Queue L1 bundles
eventEmitter.on(
  events.ANS104_TX_INDEXED,
  async (item: NormalizedDataItem | PartialJsonTransaction) => {
    const isPrioritized = prioritizedTxIds.has(item.id);
    prioritizedTxIds.delete(item.id);

    await queueBundle(item, isPrioritized);
  },
);

// Queue nested bundles
eventEmitter.on(
  events.ANS104_NESTED_BUNDLE_INDEXED,
  async (item: NormalizedDataItem | PartialJsonTransaction) => {
    await queueBundle(item, true);
  },
);

eventEmitter.on(events.ANS104_UNBUNDLE_COMPLETE, async (bundleEvent: any) => {
  try {
    metrics.bundlesUnbundledCounter.inc({ bundle_format: 'ans-104' });
    metrics.dataItemsUnbundledCounter.inc(
      { bundle_format: 'ans-104' },
      bundleEvent.itemCount,
    );
    metrics.bundleDataItemCountHistogram.observe(
      { bundle_format: 'ans-104' },
      bundleEvent.itemCount,
    );
    db.saveBundle({
      id: bundleEvent.parentId,
      format: 'ans-104',
      dataItemCount: bundleEvent.itemCount,
      matchedDataItemCount: bundleEvent.matchedItemCount,
      duplicatedDataItemCount: bundleEvent.duplicatedItemCount,
      unbundledAt: currentUnixTimestamp(),
    });
  } catch (error: any) {
    log.error('Error saving unbundle completion', {
      parentId: bundleEvent.parentId,
      message: error.message,
      stack: error.stack,
    });
  }
});

// Buffer + scheduled-drainer for `ANS104_DATA_ITEM_MATCHED`.
//
// The ANS-104 unbundler runs on a worker thread and posts a message
// back per matched data item. Large (~15k-item) bundles produce
// thousands of cross-thread messages per second. Doing `queueDataItem`
// work synchronously in this handler monopolizes the JS thread:
// SQLite-worker reply messages, HTTP accept callbacks, and GraphQL
// resolvers can't be serviced, fastq can't drain (its in-flight task
// awaits a reply that never lands), the queue grows unboundedly, and
// the system wedges (PE-9089 incident on 2026-05-08).
//
// `createMatchedItemBuffer` accepts items in O(1) and dispatches them
// to `onDrain` in batches of `BUNDLE_DATA_ITEM_DRAIN_BATCH` between
// `setImmediate` cycles. The setImmediate boundary between batches
// guarantees a full event-loop turn so other I/O gets serviced. The
// drain logic, head-pointer indexing, and compaction live in the
// dedicated module so they can be unit-tested without booting the
// whole gateway.
const matchedItemBufferDrainer = createMatchedItemBuffer<NormalizedDataItem>({
  drainBatch: config.BUNDLE_DATA_ITEM_DRAIN_BATCH,
  onDrain: (dataItem) => {
    metrics.dataItemsQueuedCounter.inc({ bundle_format: 'ans-104' });
    dataItemIndexer.queueDataItem(dataItem);
    ans104DataIndexer.queueDataItem(dataItem);
  },
});

eventEmitter.on(
  events.ANS104_DATA_ITEM_MATCHED,
  (dataItem: NormalizedDataItem) => matchedItemBufferDrainer.push(dataItem),
);

metrics.registerQueueLengthGauge('matchedItemBuffer', {
  length: () => matchedItemBufferDrainer.depth(),
});

export const manifestPathResolver = new StreamingManifestPathResolver({
  log,
  cacheSize: config.MANIFEST_RESOLUTION_CACHE_SIZE,
  store: db,
});

export const arnsResolutionCache = new KvArNSResolutionStore({
  hashKeyPrefix: 'arns', // all arns resolution cache keys start with 'arns'
  kvBufferStore: createArNSKvStore({
    log,
    type: config.ARNS_CACHE_TYPE,
    redisUrl: config.REDIS_CACHE_URL,
    ttlSeconds: config.ARNS_CACHE_TTL_SECONDS,
    maxKeys: config.ARNS_CACHE_MAX_KEYS,
  }),
});

export const arnsRegistryCache = new KvArNSRegistryStore({
  hashKeyPrefix: 'registry', // all arns registry cache keys start with 'registry'
  kvBufferStore: createArNSKvStore({
    log,
    type: config.ARNS_CACHE_TYPE,
    redisUrl: config.REDIS_CACHE_URL,
    ttlSeconds: config.ARNS_CACHE_TTL_SECONDS,
    maxKeys: config.ARNS_CACHE_MAX_KEYS,
  }),
});

export const nameResolver = createArNSResolver({
  log,
  trustedGatewayUrl: config.TRUSTED_ARNS_GATEWAY_URL,
  trustedArnsResolverHostHeader: config.TRUSTED_ARNS_RESOLVER_HOST_HEADER,
  resolutionOrder: config.ARNS_RESOLVER_PRIORITY_ORDER,
  networkProcess,
  resolutionCache: arnsResolutionCache,
  registryCache: arnsRegistryCache,
  solanaRpc,
  overrides: {
    ttlSeconds: config.ARNS_RESOLVER_OVERRIDE_TTL_SECONDS,
    // TODO: other overrides like fallback txId if not found in resolution
  },
});

const webhookEmitter = new WebhookEmitter({
  eventEmitter,
  targetServersUrls: config.WEBHOOK_TARGET_SERVERS,
  indexFilter: config.WEBHOOK_INDEX_FILTER,
  blockFilter: config.WEBHOOK_BLOCK_FILTER,
  emitDataCachedEvents: config.WEBHOOK_EMIT_DATA_CACHED_EVENTS,
  log,
});
metrics.registerQueueLengthGauge('webhookEmitter', {
  length: () => webhookEmitter.queueDepth(),
});

// Streaming pipeline (issue #696): mirror the SQLite unstable head into
// ClickHouse `new_blocks` / `new_transactions` so CH becomes a complete
// read store. Opt-in; the stable Parquet pipeline is unchanged. Started
// from app.ts via `clickhouseStreamer?.start()` so a schema-validation
// failure surfaces at startup rather than silently in the background.
export const clickhouseStreamer = (() => {
  if (!config.CLICKHOUSE_STREAMING_ENABLED) {
    return undefined;
  }
  // Fail fast on an explicit opt-in with missing prerequisites — silently
  // returning undefined would let the gateway start up looking healthy
  // while the streaming pipeline doesn't actually run.
  if (config.CLICKHOUSE_URL === undefined) {
    throw new Error(
      'CLICKHOUSE_STREAMING_ENABLED=true requires CLICKHOUSE_URL to be set.',
    );
  }
  const streamerClient = createClickHouseClient({
    url: config.CLICKHOUSE_URL,
    username: config.CLICKHOUSE_USER,
    password: config.CLICKHOUSE_PASSWORD,
    // Batched INSERTs inline up to BATCH_SIZE rows of tag-bearing
    // transactions; an L1 tx or data item with many large tags can push
    // the rendered SQL past ClickHouse's default `max_query_size` of
    // 256 KiB, which would reject the whole batch (flush errors are
    // swallowed best-effort, so the rejection is silent except for a
    // log line). 1 GiB is generous headroom over any realistic batch.
    clickhouse_settings: {
      max_query_size: '1073741824',
    },
  });
  const streamer = new ClickHouseStreamer({
    log,
    eventEmitter,
    clickhouseClient: streamerClient,
    batchSize: config.CLICKHOUSE_STREAMER_BATCH_SIZE,
    flushIntervalMs: config.CLICKHOUSE_STREAMER_FLUSH_INTERVAL_MS,
    maxQueueSize: config.CLICKHOUSE_STREAMER_QUEUE_MAX_SIZE,
  });
  metrics.registerQueueLengthGauge('clickhouseStreamer', {
    length: () => streamer.queueDepth(),
  });
  registerCleanupHandler('clickhouseStreamer', async () => {
    await streamer.stop();
    await streamerClient.close();
  });
  return streamer;
})();

export const mempoolWatcher = config.ENABLE_MEMPOOL_WATCHER
  ? new MempoolWatcher({
      log,
      chainSource: arweaveClient,
      txFetcher,
      mempoolPollingIntervalMs: config.MEMPOOL_POLLING_INTERVAL_MS,
    })
  : undefined;

const transactionAttributesStore = makeTransactionAttributesStore({
  log,
});
const dataItemAttributesStore = makeDataItemAttributesStore({
  log,
});
export const signatureStore = makeSignatureStore({ log });
export const signatureFetcher = new SignatureFetcher({
  log,
  dataSource: onDemandContiguousDataSource,
  dataIndex: contiguousDataIndex,
  dataItemAttributesStore,
  transactionAttributesStore,
  chainSource: arweaveClient,
  signatureStore,
});

export const ownerStore = makeOwnerStore({ log });
export const ownerFetcher = new OwnerFetcher({
  log,
  dataSource: onDemandContiguousDataSource,
  dataIndex: contiguousDataIndex,
  dataItemAttributesStore,
  transactionAttributesStore,
  chainSource: arweaveClient,
  ownerStore: ownerStore,
});

const dataSqliteWalCleanupWorker = config.ENABLE_DATA_DB_WAL_CLEANUP
  ? new SQLiteWalCleanupWorker({
      log,
      db,
      dbName: 'data',
    })
  : undefined;

if (dataSqliteWalCleanupWorker !== undefined) {
  dataSqliteWalCleanupWorker.start();
}

const dataVerificationWorker = config.ENABLE_BACKGROUND_DATA_VERIFICATION
  ? new DataVerificationWorker({
      log,
      contiguousDataIndex,
      dataItemRootTxIndex: rootTxIndex,
      contiguousDataSource: gatewaysDataSource,
      chunkDataImporter: verificationDataImporter,
      bundleDataImporter,
      queueBundle,
    })
  : undefined;

if (dataVerificationWorker !== undefined) {
  dataVerificationWorker.start();
}

export const blockedNamesCache = new BlockedNamesCache({
  log,
  cacheTTL: 3600,
  fetchInterval: 3600000,
  fetchBlockedNames: () => nameBlockListValidator.getBlockedNames(),
});

let isShuttingDown = false;

export const shutdown = async (exitCode = 0) => {
  if (isShuttingDown) {
    log.info('Shutdown already in progress');
  } else {
    isShuttingDown = true;
    log.info('Shutting down...');

    // Call registered cleanup handlers first (e.g., HTTP server, parquet exporter)
    for (const { name, handler } of cleanupHandlers) {
      try {
        log.debug(`Running cleanup handler: ${name}`);
        await handler();
        log.debug(`Cleanup handler completed: ${name}`);
      } catch (error: any) {
        log.error(`Error in cleanup handler: ${name}`, {
          error: error.message,
          stack: error.stack,
        });
      }
    }

    // Clean up system components
    eventEmitter.removeAllListeners();
    arIOPeerManager.stopUpdatingPeers();
    upstreamPublishedIndexes?.stop();
    dataSqliteWalCleanupWorker?.stop();
    await arnsResolutionCache.close();
    await arnsRegistryCache.close();
    await envoyEndpointHealthWorker?.stop();
    await mempoolWatcher?.stop();
    await blockImporter.stop();
    await l1BandImportWorker?.stop();
    await l2BandImportWorker?.stop();
    await dataItemIndexer.stop();
    await txRepairWorker.stop();
    await txImporter.stop();
    await txFetcher.stop();
    await txOffsetImporter.stop();
    await txOffsetRepairWorker.stop();
    await verificationDataImporter.stop();
    await bundleDataImporter.stop();
    await bundleRepairWorker.stop();
    await ans104DataIndexer.stop();
    await ans104Unbundler.stop();
    await webhookEmitter.stop();
    await headerFsCacheCleanupWorker?.stop();
    await contiguousDataFsCacheCleanupWorker?.stop();
    await Promise.all(stagingCleanupWorkers.map((w) => w.stop()));
    await contiguousDataCacheEvictor?.stop();
    await contiguousDataCacheReconciler?.stop();
    await chunkDataCacheEvictor?.stop();
    await chunkDataCacheReconciler?.stop();
    await chunkDataFsCacheCleanupWorker?.stop();
    symlinkCleanupWorker?.stop();
    await dataVerificationWorker?.stop();

    // Stop DNS periodic re-resolution if running
    arweavePeerManager.stopDnsResolution();
    arweavePeerManager.stopAutoRefresh();
    arweavePeerManager.stopBucketRefresh();

    // Close Postgres connections
    if (legacyPsql !== undefined) {
      try {
        await legacyPsql.end({ timeout: 5 });
        log.debug('Postgres connections closed');
      } catch (error: any) {
        log.error('Error closing Postgres connections', {
          error: error.message,
        });
      }
    }

    await db.stop();

    log.info('Shutdown complete');
    process.exit(exitCode);
  }
};

// Handle shutdown signals
process.on('SIGINT', async () => {
  await shutdown();
});

process.on('SIGTERM', async () => {
  await shutdown();
});

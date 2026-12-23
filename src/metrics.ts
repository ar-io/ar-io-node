/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { performance } from 'node:perf_hooks';

import * as promClient from 'prom-client';
import { Gauge } from 'prom-client';

/* eslint-disable */
// @ts-ignore
import PrometheusMetrics from 'opossum-prometheus';
import CircuitBreaker from 'opossum';
import winston from 'winston';

import { AR_IO_NODE_RELEASE } from './release.js';
import { Semaphore } from './lib/semaphore.js';

// Set default labels for all metrics
promClient.register.setDefaultLabels({
  release: AR_IO_NODE_RELEASE,
});

// prom-client default Node.js process metrics:
//   process_resident_memory_bytes, process_cpu_*, nodejs_heap_size_*,
//   nodejs_eventloop_lag_seconds (and quantiles), nodejs_gc_duration_seconds,
//   nodejs_active_handles_total, nodejs_active_requests_total, etc.
// These are essential for diagnosing event-loop saturation / GC pressure.
promClient.collectDefaultMetrics();

// Single-number summary of how busy the main thread is (0..1). Far more
// diagnostic than lag percentiles for catching saturation: lag alone can sit
// near zero until the loop is fully pegged. Sampled at scrape time.
let lastELU = performance.eventLoopUtilization();
new Gauge({
  name: 'nodejs_event_loop_utilization',
  help: 'Fraction of wallclock the event loop has been busy since the last scrape (0..1)',
  collect() {
    const next = performance.eventLoopUtilization();
    const delta = performance.eventLoopUtilization(next, lastELU);
    lastELU = next;
    this.set(delta.utilization);
  },
});

/**
 * @deprecated Use setUpCircuitBreakerListenerMetrics instead.
 */
export const circuitBreakerMetrics = new PrometheusMetrics({
  registry: promClient.register,
});

//
// Global error metrics
//

export const errorsCounter = new promClient.Counter({
  name: 'errors_total',
  help: 'Total error count',
});

export const uncaughtExceptionCounter = new promClient.Counter({
  name: 'uncaught_exceptions_total',
  help: 'Count of uncaught exceptions',
});

// Errors that escape route handlers / earlier middleware and reach the
// terminal Express error handler. Before this existed such errors fell to
// Express's default finalhandler as unlogged, generic 500s — this counter
// (plus the handler's logging) makes that previously-invisible path visible.
export const unhandledRequestErrorsCounter = new promClient.Counter({
  name: 'unhandled_request_errors_total',
  help: 'Count of errors reaching the terminal Express error handler',
  labelNames: ['method', 'status'],
});

/**
 * Chunk serves cut short by the peer-origin deadline
 * (CHUNK_PEER_ORIGIN_DEADLINE_MS) rather than the general one. Separated from
 * chunk_serve_deadline_exceeded_total so an operator can see what the shorter
 * deadline actually costs before lowering it further -- these are requests a
 * peer would otherwise have waited on, though its own timeout is 1s.
 */
export const chunkPeerOriginDeadlineExceededCounter = new promClient.Counter({
  name: 'chunk_peer_origin_deadline_exceeded_total',
  help: 'Chunk serves aborted by the peer-origin deadline',
  labelNames: ['method'],
});

// Chunk serves cut short by the handler's wall-clock deadline
// (CHUNK_SERVE_DEADLINE_MS). A rising rate means the retrieval cascade is
// routinely exceeding the deadline — tune the deadline or the upstream load,
// not a bug on its own. Use to size CHUNK_SERVE_DEADLINE_MS vs the proxy cap.
export const chunkServeDeadlineExceededCounter = new promClient.Counter({
  name: 'chunk_serve_deadline_exceeded_total',
  help: 'Count of chunk serves aborted by the handler wall-clock deadline',
  labelNames: ['method'],
});

// Chunk serves answered from local caches only because the request arrived
// from another AR.IO gateway (X-AR-IO-Hops >= 1) and CHUNK_PEER_ORIGIN_MODE
// is `audit` or `enforce`. `result` is `cache_hit` when the local cache
// satisfied the peer, `not_found` when `enforce` refused the request rather
// than escalating it to the remote cascade.
export const chunkServeLocalOnlyCounter = new promClient.Counter({
  name: 'chunk_serve_local_only_total',
  help: 'Count of peer-origin chunk serves restricted to local sources',
  labelNames: ['result'],
});

// What enforcing CHUNK_PEER_ORIGIN_MODE would have done to a peer-origin
// chunk request, recorded while `audit` leaves behavior unchanged.
// `boundary` is how the offset was resolved: a forwarded request is resolved
// from the local database only, in every mode, so it is `local` or `none`
// (no row). `bytes` is whether the chunk came off local disk or a remote
// source.
//
// **`bytes="remote"` is the cost of enforcing**: those are the requests
// `enforce` would refuse, because the chunk data was only reachable from an
// Arweave node. `bytes` reflects the data source only: a chunk whose data was
// cached but whose metadata was not counts as `local`, yet `enforce` would
// still 404 it, so treat `bytes="remote"` as a lower bound.
//
// `cancelled` means the retrieval was aborted, either by the caller
// disconnecting or by an internal timeout. The service sees a merged signal
// and cannot separate them; the 499 and 502 counts on the route do.
export const chunkPeerOriginAuditCounter = new promClient.Counter({
  name: 'chunk_peer_origin_audit_total',
  help: 'Outcomes of peer-origin chunk serves that enforcing would have refused',
  labelNames: ['boundary', 'bytes'],
});

// Outcome of resolving an absolute weave offset to its containing block in
// ArweaveCompositeClient.binarySearchBlocks. The `local_index_hit*` outcomes
// mean the local index (stable_blocks ∪ new_blocks) resolved and verified the
// block with no chain walk; every other `outcome` value falls through to the
// chain binary search. During soak, hit_rate = (local_index_hit +
// local_index_hit_unstable) / (sum of all outcomes except cache_hit); the
// fallback_* labels explain why the fast path was not taken.
//   - cache_hit: returned from the in-memory block cache before either path
//   - local_index_hit: stable-zone index bracketed + fetched block re-verified
//   - local_index_hit_unstable: as above, candidate from the not-yet-stable tip
//     (new_blocks) — absorbs offsets that previously fell to fallback_miss
//   - fallback_miss: no block reaches the offset (beyond the current chain tip)
//   - fallback_untight: candidate found but predecessor missing/not below offset
//   - fallback_stale: fetched block no longer covers the offset (e.g. reorg)
//   - fallback_error: index lookup failed (non-abort)
//   - fallback_no_index: no local index wired (should not occur in production)
export const blockOffsetResolutionCounter = new promClient.Counter({
  name: 'block_offset_resolution_total',
  help: 'Count of offset->block resolutions by outcome of the local block-offset fast path',
  labelNames: ['outcome'],
});

//
// GraphQL root TX lookup batching metrics
//

export const graphqlRootTxBatchesTotal = new promClient.Counter({
  name: 'graphql_root_tx_batches_total',
  help: 'Count of batched GraphQL root-tx queries issued, by endpoint',
  labelNames: ['endpoint'],
});

export const graphqlRootTxBatchSize = new promClient.Histogram({
  name: 'graphql_root_tx_batch_size',
  help: 'Number of IDs per batched GraphQL root-tx query, by endpoint',
  labelNames: ['endpoint'],
  buckets: [1, 2, 5, 10, 25, 50, 100],
});

export const graphqlRootTxBatchShedTotal = new promClient.Counter({
  name: 'graphql_root_tx_batch_shed_total',
  help: 'Count of root-tx lookups shed because the batch queue was at max depth',
});

export const graphqlRootTxBatchTokenWaitTimeoutTotal = new promClient.Counter({
  name: 'graphql_root_tx_batch_token_wait_timeout_total',
  help: 'Count of batches that gave up waiting for a rate-limit token, by endpoint',
  labelNames: ['endpoint'],
});

export const gatewaysGqlSoftDeadlineSourceCutTotal = new promClient.Counter({
  name: 'gateways_gql_soft_deadline_source_cut_total',
  help: 'Count of fan-out GraphQL upstreams dropped from a list-query merge because they had not responded by the soft deadline, by source',
  labelNames: ['source'],
});

//
// GraphQL L1-only routing metrics
//

// Incremented each time a GraphQL `transactions` query is provably confined to
// L1 by GQL_L1_ONLY_ROUTING_FILTER and served from the L1-only SQLite index
// instead of ClickHouse. Tracks feature usage over time; stays flat at 0 when
// routing is disabled (the default).
export const graphqlL1OnlyRoutingCounter = new promClient.Counter({
  name: 'graphql_l1_only_routing_total',
  help: 'Count of GraphQL transactions queries routed to the L1-only SQLite index (bypassing ClickHouse)',
});

//
// Optimistic chunk ingest cache metrics
//

export const chunkIngestCacheCounter = new promClient.Counter({
  name: 'chunk_ingest_cache_total',
  help: 'Count of POST /chunk optimistic-cache outcomes',
  labelNames: ['result'] as const,
});

export const chunkIngestConfirmedCounter = new promClient.Counter({
  name: 'chunk_ingest_confirmed_total',
  help: 'Count of tx-indexed events that confirmed pending chunk placements',
});

// The instrument that turns the confirmation-timeout defaults from "reasoned"
// into "measured": observe the real cached_at -> confirmed_at distribution on
// the live gateway, then tune CHUNK_INGEST_*_CONFIRMATION_TIMEOUT_SECONDS.
export const chunkIngestConfirmationLatencySeconds = new promClient.Histogram({
  name: 'chunk_ingest_confirmation_latency_seconds',
  help: 'Seconds between an optimistic chunk being cached and its data_root confirming on-chain',
  buckets: [10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21600, 86400],
});

export const chunkIngestEvictedCounter = new promClient.Counter({
  name: 'chunk_ingest_evicted_total',
  help: 'Count of optimistically-cached chunks evicted by the GC sweep',
  labelNames: ['reason'] as const,
});

export const chunkIngestPendingBytesGauge = new promClient.Gauge({
  name: 'chunk_ingest_pending_bytes',
  help: 'Estimated bytes held by pending (unconfirmed) ingest-cached chunks',
});

export const chunkIngestConfirmedRootsGauge = new promClient.Gauge({
  name: 'chunk_ingest_confirmed_roots',
  help: 'Rows in the confirmed_data_roots sticky-confirmation marker table (should stay bounded by the age-based prune)',
});

export const chunkIngestConfirmedRootsPrunedTotal = new promClient.Counter({
  name: 'chunk_ingest_confirmed_roots_pruned_total',
  help: 'Count of confirmed_data_roots markers pruned by the GC sweep',
});

//
// Index publication routes
//

export const indexesRequestsTotal = new promClient.Counter({
  name: 'indexes_requests_total',
  help: 'Requests to the /ar-io/indexes routes, by route and response status.',
  labelNames: ['route', 'status'] as const,
});

export const indexesBytesServedTotal = new promClient.Counter({
  name: 'indexes_bytes_served_total',
  help: 'Index bytes served over HTTP, by route. The swarm is meant to carry most of this load; a steady climb here means subscribers are leaning on the HTTP fallback.',
  labelNames: ['route'] as const,
});

//
// CDB64 root transaction index
//

export const cdb64RootTxIndexReadersGauge = new promClient.Gauge({
  name: 'cdb64_root_tx_index_readers',
  help: 'Open CDB64 root-tx index readers, by configured source. For a collection source this is the number of index bands currently installed, so it falls when a band is retired and rises when one arrives.',
  labelNames: ['source'] as const,
});

//
// Global bundle metrics
//

export const bundlesCounter = new promClient.Counter({
  name: 'bundles_total',
  help: 'Count of all bundles seen',
  labelNames: ['bundle_format', 'contiguous_data_type'],
});

export const bundlesMatchedCounter = new promClient.Counter({
  name: 'bundles_matched_total',
  help: 'Count of bundles matched for unbundling',
  labelNames: ['bundle_format'],
});

export const bundlesQueuedCounter = new promClient.Counter({
  name: 'bundles_queued_total',
  help: 'Count of bundles queued for unbundling',
  labelNames: ['bundle_format'],
});

export const bundlesUnbundledCounter = new promClient.Counter({
  name: 'bundles_unbundled_total',
  help: 'Count of bundles unbundled',
  labelNames: ['bundle_format'],
});

export const dataItemsUnbundledCounter = new promClient.Counter({
  name: 'data_items_unbundled_total',
  help: 'Count of data items unbundled for potential indexing',
  labelNames: ['bundle_format'],
});

// Distribution of data-item counts per unbundled bundle. Use for correlating
// queue/heap spikes with the *trigger* bundle's size — without this, we only
// see data_items_unbundled_total rising and can't tell if it's a single
// monster bundle or a steady stream of small ones.
export const bundleDataItemCountHistogram = new promClient.Histogram({
  name: 'bundle_data_item_count',
  help: 'Distribution of data item counts per unbundled bundle',
  labelNames: ['bundle_format'],
  buckets: [1, 10, 100, 1000, 10_000, 100_000, 500_000, 1_000_000, 5_000_000],
});

// Wall-clock seconds spent in a single bundle download attempt
// (from contiguousDataSource.getData → stream end / error). Labelled by
// `outcome` so we can separately observe success vs error tails. Wide
// buckets because turbo bundles can legitimately take many minutes.
export const bundleDownloadDurationSeconds = new promClient.Histogram({
  name: 'bundle_download_duration_seconds',
  help: 'Wall-clock duration of a bundle download attempt',
  labelNames: ['outcome'],
  buckets: [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600],
});

// Reported size (in bytes) of the contiguous data backing each bundle
// download attempt. Useful for correlating size with download duration —
// answers "are slow downloads big, or are big downloads also slow when
// they finish?"
export const bundleDownloadSizeBytes = new promClient.Histogram({
  name: 'bundle_download_size_bytes',
  help: 'Bundle download size in bytes (as reported by contiguousDataSource)',
  labelNames: ['outcome'],
  buckets: [
    1_024, 10_240, 102_400, 1_048_576, 10_485_760, 104_857_600, 1_073_741_824,
    10_737_418_240,
  ],
});

// Count of items dropped by DataImporter because its queue was at
// maxQueueSize. Critical for diagnosing retry-lane effectiveness: if this
// is high while BundleRepairWorker.retryLargeBundles is running, retries
// are being silently absorbed.
export const dataImporterQueueFullSkipsCounter = new promClient.Counter({
  name: 'data_importer_queue_full_skips_total',
  help: 'Items dropped by DataImporter due to full queue',
  labelNames: ['importer'],
});

export const dataItemsQueuedCounter = new promClient.Counter({
  name: 'data_items_queued_total',
  help: 'Count of data items queued for indexing',
  labelNames: ['bundle_format'],
});

// Per-phase counters for DataImporter.download(). Exposes where a worker
// is when the bundle pipeline wedges (queue pegged at cap, no completions).
//   started:        function entry, before any await
//   got_data:       contiguousDataSource.getData() returned successfully
//   getData_errored: getData() rejected (peer exhaustion, network error, etc.)
//   stream_ended:   response stream emitted 'end' (full read)
//   stream_errored: response stream emitted 'error' (stall, abort, peer cut)
// Read as deltas:
//   (started - got_data - getData_errored)            = workers stuck in source chain
//   (got_data - stream_ended - stream_errored)        = workers waiting on stream events
export const dataImporterPhaseCounter = new promClient.Counter({
  name: 'data_importer_worker_phase_total',
  help: 'DataImporter worker progression through download() phases. Subtract pairs to find stuck workers.',
  labelNames: ['phase'],
});

export const dataItemsIndexedCounter = new promClient.Counter({
  name: 'data_items_indexed_total',
  help: 'Count of data items indexed',
  labelNames: ['parent_type'],
});

export const dataItemsDroppedCounter = new promClient.Counter({
  name: 'data_items_dropped_total',
  help: 'Count of data items dropped because the indexer queue was at its cap',
  labelNames: ['queue_name'],
});

export const dataItemQueueRejectedCounter = new promClient.Counter({
  name: 'data_item_queue_rejected_total',
  help: 'Count of queue-data-item admin requests rejected before enqueue, by reason (batch_too_large, backpressure)',
  labelNames: ['reason'],
});

// `Ans104Unbundler.queueItem` may decide not to enqueue a bundle for
// unbundling. Every such skip is a bundle whose data items will not enter
// the indexer pipeline through this call (the same bundle may still be
// re-queued later via `bundle-repair-worker`). Tracked separately from
// `data_items_dropped_total` because the unit is bundles not items, and
// because the upstream cause differs from indexer-queue cap pressure.
//
//   reason="no_workers"        — ANS104_UNBUNDLE_WORKERS is 0; the
//                                unbundler is intentionally disabled.
//   reason="high_queue_depth"  — `shouldUnbundle()` returned false
//                                (downstream backpressure from the
//                                data-item indexer queue).
//   reason="queue_full"        — the unbundler's own fastq queue is at
//                                `maxQueueSize` and the item wasn't
//                                prioritized.
export const bundlesUnbundleSkippedCounter = new promClient.Counter({
  name: 'bundles_unbundle_skipped_total',
  help: 'Count of bundles skipped by Ans104Unbundler.queueItem and never enqueued for unbundling',
  labelNames: ['reason'],
});

// Liveness instrumentation for the unbundle pipeline. The Ans104Unbundler
// fastq worker (`unbundle`) has no timeout: if a parse hangs, its slot is
// held forever, and once all slots are held the queue stops draining. These
// metrics make a stall provable and localizable:
//
//   bundles_unbundle_in_flight pinned at the worker count, while
//   bundles_unbundle_started_total is flat and queue_length is non-empty,
//   means the unbundler is hung — not merely slow.
//
//   started_total advancing while ans104_parser_jobs_started_total is flat
//   => the hang is before the parse stage (download/pipeline).
//   jobs_started advancing but no completions => the hang is in a parse
//   worker.
//   ans104_parser_worker_pool_size declining toward 0 => workers are
//   exiting without respawn (only non-zero exit codes trigger a respawn).
export const bundlesUnbundleStartedCounter = new promClient.Counter({
  name: 'bundles_unbundle_started_total',
  help: 'Count of Ans104Unbundler.unbundle invocations (fastq job starts).',
});

export const bundlesUnbundleUnknownParentOffsetTotal = new promClient.Counter(
  {
    name: 'bundles_unbundle_unknown_parent_offset_total',
    help: 'Nested bundles unbundled without a known offset in their root, so their items were recorded with root_parent_offset 0, which is wrong for them (#907)',
  },
);

export const bundlesUnbundleInFlightGauge = new promClient.Gauge({
  name: 'bundles_unbundle_in_flight',
  help: 'Ans104Unbundler.unbundle invocations currently in progress. Pinned at the worker count with no completions indicates the unbundler is hung.',
});

export const ans104ParserWorkerPoolSizeGauge = new promClient.Gauge({
  name: 'ans104_parser_worker_pool_size',
  help: 'Live Ans104Parser worker threads. A monotonic decline toward 0 means workers are exiting without being respawned.',
});

export const ans104ParserWorkerExitsCounter = new promClient.Counter({
  name: 'ans104_parser_worker_exits_total',
  help: 'Ans104Parser worker thread exits, labelled by exit code.',
  labelNames: ['exit_code'],
});

export const ans104ParserJobsStartedCounter = new promClient.Counter({
  name: 'ans104_parser_jobs_started_total',
  help: 'Parse jobs dispatched to the Ans104Parser worker pool (reached the post-download parse stage).',
});

export const ans104ParserJobTimeoutsCounter = new promClient.Counter({
  name: 'ans104_parser_job_timeouts_total',
  help: 'Parse jobs killed by ANS104_PARSE_JOB_TIMEOUT_MS — worker thread hung inside parseBundle without exiting or posting a terminal message. Always paired with an ans104_parser_worker_exits_total increment.',
});

export const ans104ParserGetDataWallClockFiresCounter = new promClient.Counter({
  name: 'ans104_parser_get_data_wall_clock_fires_total',
  help: 'Ans104Parser.parseBundle getData wall-clock cap fires — the AbortSignal-based getDataTimeoutMs did not propagate through the data-source cascade, and the Promise.race fallback rejected the await. Each increment marks one previously-permanent worker stall recovered.',
});

// Observability for `BundleRepairWorker`. The worker has no direct view of
// "successful repair" (whether a re-queued bundle eventually transitions to
// fully indexed happens downstream of this worker), but the combination of
// these signals lets operators answer it indirectly:
//
//   sent-for-repair rate   = rate(bundle_repair_retries_total{kind="retry"}[5m])
//   current backlog        = bundle_repair_pending_bundles
//   throughput             = -derivative(bundle_repair_pending_bundles[15m])
//                            (negative slope of backlog == net repair throughput)
//   cycle health           = rate(bundle_repair_errors_total[15m]),
//                            histogram_quantile(0.95, ... cycle_duration ...)
//
// `kind` label cardinality is bounded at the four cycle methods:
// retry | timestamp_update | backfill | filter_reprocess.
export const bundleRepairRetriesCounter = new promClient.Counter({
  name: 'bundle_repair_retries_total',
  help: 'Bundles re-queued by bundle-repair-worker (per cycle kind)',
  labelNames: ['kind'],
});

export const bundleRepairCycleDurationHistogram = new promClient.Histogram({
  name: 'bundle_repair_cycle_duration_seconds',
  help: 'Wall-clock duration of each bundle-repair-worker cycle, by kind',
  labelNames: ['kind'],
  buckets: [0.05, 0.5, 1, 5, 30, 60, 300, 600],
});

export const bundleRepairErrorsCounter = new promClient.Counter({
  name: 'bundle_repair_errors_total',
  help: 'Bundle-repair-worker cycle errors, by kind',
  labelNames: ['kind'],
});

export const bundleRepairPendingBundlesGauge = new promClient.Gauge({
  name: 'bundle_repair_pending_bundles',
  help: 'Bundles awaiting full indexing (matched_data_item_count > 0 AND last_fully_indexed_at IS NULL AND last_skipped_at IS NULL). Refreshed once per `updateBundleTimestamps` cycle.',
});

// Full unbundling backlog. Deliberately not named with "repair": most of
// this count is bundles awaiting their first unbundling, not repairs.
// bundle_repair_pending_bundles only counts the matched_data_item_count > 0
// subset — bundles that already unbundled once — so it under-reports total
// outstanding work by orders of magnitude when most of the backlog has
// never been successfully unbundled. This gauge is the complete picture.
export const bundlesUnbundlingBacklogGauge = new promClient.Gauge({
  name: 'bundles_unbundling_backlog',
  help: 'Full unbundling backlog: all bundles still awaiting unbundling work (last_fully_indexed_at IS NULL AND last_skipped_at IS NULL AND matched_data_item_count IS NULL or > 0). Includes bundles never successfully unbundled, unlike bundle_repair_pending_bundles. Refreshed once per `updateBundleTimestamps` cycle.',
});

export const dataItemDataIndexedCounter = new promClient.Counter({
  name: 'data_item_data_indexed_total',
  help: 'Count of data item data indexed',
  labelNames: ['parent_type'],
});

export const dataItemLastIndexedTimestampSeconds = new promClient.Gauge({
  name: 'data_item_last_indexed_timestamp_seconds',
  help: 'Timestamp of the last indexed data item',
});
dataItemLastIndexedTimestampSeconds.setToCurrentTime();

//
// GraphQL resolver metrics
//

export const graphqlHttpBatchSize = new promClient.Histogram({
  name: 'graphql_http_batch_size',
  help:
    'Operations per inbound GraphQL POST whose body parsed. 1 for an ordinary ' +
    'request; greater than 1 when a client posts a JSON array and Apollo ' +
    'executes the whole array in parallel. Measured before Apollo, so `_count` ' +
    'is those POSTs and `_sum` the operations they produced. Excludes GETs ' +
    '(which cannot batch, and would fold in Sandbox landing-page views) and ' +
    'bodies that failed to parse (diverted to the Express error flow before ' +
    'this middleware). Apollo offers no cap on batch size, and the rate limiter ' +
    'counts HTTP requests rather than operations, so the gap between _sum and ' +
    '_count is the amplification available to a caller. Exists to answer ' +
    'whether any client batches at all: if this stays flat at 1, batching can ' +
    'be turned off outright rather than bounded.',
  buckets: [1, 2, 5, 10, 25, 50, 100, 500],
});

export const graphqlRequestsCounter = new promClient.Counter({
  name: 'graphql_requests_total',
  help:
    'Count of GraphQL requests received by the Apollo server. ' +
    'Incremented once per request at `requestDidStart`, so it covers every ' +
    'shape that hits the GraphQL endpoint — Query, Mutation, Subscription, ' +
    'introspection, and even malformed/validation-failing requests. The ' +
    'right denominator for the disconnect rate ' +
    '(`graphql_resolver_cancellations_total / graphql_requests_total`) ' +
    'because every cancelled request is, by definition, a request first.',
});

export const graphqlQueriesCounter = new promClient.Counter({
  name: 'graphql_queries_total',
  help:
    'Count of top-level Query resolver invocations, labeled by resolver name. ' +
    'Increments per resolver hit, so a request with multiple top-level Query ' +
    'fields increments multiple times. Captures resolver-level fan-out ' +
    'volume, NOT request volume — use `graphql_requests_total` for the ' +
    'denominator of any per-request rate (e.g. disconnect rate).',
  labelNames: ['resolver'],
});

export const graphqlRequestDurationHistogram = new promClient.Histogram({
  name: 'graphql_request_duration_seconds',
  help: 'Duration of top-level GraphQL resolver execution',
  labelNames: ['resolver'],
  buckets: [0.001, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
});

export const graphqlResolverCancellationsCounter = new promClient.Counter({
  name: 'graphql_resolver_cancellations_total',
  help:
    'Count of GraphQL resolver signal aborts. `client_disconnect` fires when ' +
    'the express request socket closes; `deadline_exceeded` fires when the ' +
    'server-side `GRAPHQL_RESOLVER_DEADLINE_MS` timer elapses first.',
  labelNames: ['reason'],
});

//
// Attribute fetcher metrics (signature/owner pipeline)
//

export const attributeFetchCounter = new promClient.Counter({
  name: 'attribute_fetch_total',
  help:
    'Count of owner/signature attribute fetch attempts by source and outcome. ' +
    '`source` records where the value came from (or where we gave up): ' +
    '`store` (signatureStore/ownerStore KV), `attributes` (inline value in ' +
    'data_item/transaction attributes), `parent_data` (bytes via ' +
    'fetchDataFromParent — data items only), `chain` (chainSource — ' +
    'transactions only), `derived` (secp256k1 owner-from-tx recovery), ' +
    '`incomplete_root` (PE-9073 guard fired). `outcome` is one of `hit`, ' +
    '`aborted`, `error`, `not_found`, `invalid` (a signature that does not ' +
    'hash to its id, or an owner key that does not hash to its address: ' +
    'neither served nor cached).',
  labelNames: ['kind', 'subject', 'source', 'outcome'],
});

export const attributeFetchDurationHistogram = new promClient.Histogram({
  name: 'attribute_fetch_duration_seconds',
  help: 'Duration of owner/signature attribute fetch operations',
  labelNames: ['kind', 'subject', 'source'],
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
});

// Owner-key cache observability (PE-9120). Hit/miss and timing by cache key
// reuse attribute_fetch_total / attribute_fetch_duration_seconds via the
// `store_address` (shared owner_address key — cross-item reuse) and `store_id`
// (per-item / admin key) sources. This counter additionally tracks concurrent
// fetches collapsed by the address-keyed in-flight coalescer.
export const ownerFetchCoalescedCounter = new promClient.Counter({
  name: 'owner_fetch_coalesced_total',
  help:
    'Count of owner-key fetches served by joining an in-flight fetch for the ' +
    'same owner address instead of issuing a new one (PE-9120 coalescer). ' +
    'High relative to owner `parent_data`/`chain` fetches means intra-page ' +
    'dedup is working.',
  labelNames: ['subject'],
});

//
// Arweave client metrics
//

export const arweavePeerInfoErrorCounter = new promClient.Counter({
  name: 'arweave_peer_info_errors_total',
  help: 'Count of failed Arweave peer info requests',
});

export const arweavePeerRefreshErrorCounter = new promClient.Counter({
  name: 'arweave_peer_referesh_errors_total',
  help: 'Count of errors refreshing the Arweave peers list',
});

export const arweavePeerSyncBucketErrorCounter = new promClient.Counter({
  name: 'arweave_peer_sync_bucket_errors_total',
  help: 'Count of failed sync bucket fetch requests from Arweave peers',
});

export const arweavePeerSyncBucketUpdateCounter = new promClient.Counter({
  name: 'arweave_peer_sync_bucket_updates_total',
  help: 'Count of successful sync bucket updates from Arweave peers',
});

export const arweavePoaCounter = new promClient.Counter({
  name: 'arweave_poa_total',
  help: 'Count of fetched blocks with PoA attached',
});

export const arweavePoa2Counter = new promClient.Counter({
  name: 'arweave_poa2_total',
  help: 'Count of fetched blocks with PoA2 attached',
});

export const arweaveTxFetchCounter = new promClient.Counter({
  name: 'arweave_tx_fetch_total',
  help: 'Count of fetched transactions',
  labelNames: ['node_type'],
});

/**
 * `reason` carries the outcome behind `status`:
 *
 * - success: the accepted HTTP status, "200" (peer will store it long-term) or
 *   "303" (peer parked it in its disk pool), or "dry_run" when posting is
 *   simulated. The 303 subset is also counted by
 *   `arweave_chunk_post_temporary_total`.
 * - fail: the peer's HTTP status as a string when it answered ("400", "429",
 *   "503"); otherwise "timeout" (our response or abort deadline), "canceled"
 *   (the caller aborted), "network" (unreachable), or "invalid_chunk" /
 *   "invalid_proof" for dry-run validation failures.
 *
 * Without it, a peer rejecting chunks is indistinguishable from one
 * rate-limiting us or one we cannot reach, and telling them apart otherwise
 * takes the peer operator's own logs.
 */
export const arweaveChunkPostCounter = new promClient.Counter({
  name: 'arweave_chunk_post_total',
  help: 'Counts individual POST request to endpoint',
  labelNames: ['endpoint', 'status', 'role', 'reason'],
});

/**
 * A 303 ("temporary") response means the peer validated and persisted the chunk
 * into its disk pool but is not the long-term home for that offset. These are
 * counted as status="success" in arweave_chunk_post_total (the chunk was stored
 * and propagated); this counter tracks the temporary subset so the split between
 * long-term (200) and temporary (303) acceptances stays observable.
 */
export const arweaveChunkPostTemporaryCounter = new promClient.Counter({
  name: 'arweave_chunk_post_temporary_total',
  help: 'Counts chunk POSTs accepted with HTTP 303 (stored temporarily in the peer disk pool); a subset of arweave_chunk_post_total{status="success"}',
  labelNames: ['endpoint'],
});

export const arweaveChunkBroadcastCounter = new promClient.Counter({
  name: 'arweave_chunk_broadcast_total',
  help: 'Counts successful broadcast accounting for min threshold count etc',
  labelNames: ['status'],
});

export const arweavePeerChunkQueuesGauge = new promClient.Gauge({
  name: 'arweave_peer_chunk_queues_size',
  help: 'Number of peer chunk queues in memory',
});

//
// SQLite metrics
//

export const sqliteMethodDurationSummary = new promClient.Summary({
  name: 'standalone_sqlite_method_duration_seconds',
  help: 'StandaloneSqlite method call durations',
  labelNames: ['worker', 'role', 'method'],
});

export const sqliteMethodDuplicateCallsCounter = new promClient.Counter({
  name: 'standalone_sqlite_method_duplicate_calls_total',
  help: 'StandaloneSqlite method call duplicate count',
  labelNames: ['method'],
});

export const sqliteWalCheckpointPages = new promClient.Gauge({
  name: 'sqlite_wal_checkpoint_pages',
  help: 'Number of pages in the WAL',
  labelNames: ['db', 'type'],
});

export const sqliteInFlightOps = new promClient.Gauge({
  name: 'sqlite_in_flight_ops',
  help: 'Number of in-flight SQLite operations',
  labelNames: ['worker', 'role'],
});

// Number of ops enqueued but not yet dispatched to a worker thread. A rising
// value indicates the worker pool for that (worker, role) is saturated.
export const sqliteQueuedOps = new promClient.Gauge({
  name: 'sqlite_queued_ops',
  help: 'Number of SQLite operations enqueued but not yet dispatched to a worker',
  labelNames: ['worker', 'role'],
});

// The existing `standalone_sqlite_method_duration_seconds` summary measures
// enqueue -> completion, which conflates queue wait, worker execution, and
// main-thread reply scheduling. These two histograms split that:
//   queue_wait: enqueue -> dispatch (time spent waiting for a free worker)
//   service:    dispatch -> reply received (worker execution + reply
//               scheduling on the main event loop)
// A jam dominated by queue_wait points at worker-pool serialization (raise the
// read pool size); one dominated by service with fast underlying queries points
// at main-event-loop saturation.
const SQLITE_LATENCY_BUCKETS = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60,
];

export const sqliteMethodQueueWaitSeconds = new promClient.Histogram({
  name: 'standalone_sqlite_method_queue_wait_seconds',
  help: 'Time a StandaloneSqlite op waited in the queue before dispatch to a worker',
  labelNames: ['worker', 'role', 'method'],
  buckets: SQLITE_LATENCY_BUCKETS,
});

export const sqliteMethodServiceSeconds = new promClient.Histogram({
  name: 'standalone_sqlite_method_service_seconds',
  help: 'Time from worker dispatch to reply received (worker execution + reply scheduling)',
  labelNames: ['worker', 'role', 'method'],
  buckets: SQLITE_LATENCY_BUCKETS,
});

//
// Block importer metrics
//

export const blockImporterRunningGauge = new promClient.Gauge({
  name: 'block_importer_running',
  help: 'Depth of the last observed chain fork',
});

export const forksCounter = new promClient.Counter({
  name: 'forks_total',
  help: 'Count of chain forks observed',
});

export const lastForkDepthGauge = new promClient.Gauge({
  name: 'last_fork_depth',
  help: 'Depth of the last observed chain fork',
});

export const blocksImportedCounter = new promClient.Counter({
  name: 'blocks_imported_total',
  help: 'Count of blocks imported',
});

export const transactionsImportedCounter = new promClient.Counter({
  name: 'block_transactions_imported_total',
  help: 'Count of transactions imported',
});

export const missingTransactionsCounter = new promClient.Counter({
  name: 'missing_block_transactions_total',
  help: 'Count of block transactions that could not be immediately fetched',
});

export const blockImportErrorsCounter = new promClient.Counter({
  name: 'block_import_errors_total',
  help: 'Count of block import errors',
});

export const lastHeightImported = new promClient.Gauge({
  name: 'last_height_imported',
  help: 'Height of the last block imported',
});

//
// ClickHouse Export Visibility Metrics
//

// Lowest height still present in stable_data_items. Flat over multiple
// auto-import cycles indicates the prune step is no-op-ing — usually
// because backfill writes at low heights keep landing with an indexed_at
// newer than the prune threshold, so SQLite never shrinks and every
// cycle restarts from the same low bucket.
export const minStableDataItemHeight = new promClient.Gauge({
  name: 'min_stable_data_item_height',
  help: 'Lowest height present in stable_data_items (MIN(height)).',
});

// Cached value of `SELECT max(height) FROM transactions` on ClickHouse.
// Gap from `last_height_imported` is the ClickHouse sync lag — historical
// GQL queries route to ClickHouse below this height, so a wide gap means
// stable_data_items in the gap are invisible to GQL when
// CLICKHOUSE_SQLITE_MIN_HEIGHT_ENABLED is true.
export const clickhouseMaxImportedHeight = new promClient.Gauge({
  name: 'clickhouse_max_imported_height',
  help: 'Max height present in the ClickHouse `transactions` table (refreshed lazily).',
});

/**
 * Pages whose ClickHouse inner window filled with duplicate
 * ReplacingMergeTree versions, leaving fewer unique rows than the page needs.
 *
 * Labels:
 * - `leg`: `stable`, `unstable` or `window` (owner-window fallback)
 * - `outcome`:
 *   - `continued`: ran a follow-up query from the last unique row's cursor
 *   - `grown`: re-ran an id lookup (no order to continue from) with 4x the
 *     dedupe headroom
 *   - `exhausted`: still short after the last round; the page was returned
 *     as a prefix with `hasNextPage: true`
 *   - `too_many_rows`: a follow-up query tripped `max_rows_to_read`; the
 *     page was returned as a prefix with `hasNextPage: true`
 *
 * A steady non-zero rate means the table carries many unmerged versions
 * per PK (check `count()` against `uniqExact(id)` per partition).
 */
export const clickhouseGqlDedupeHeadroomTotal = new promClient.Counter({
  name: 'clickhouse_gql_dedupe_headroom_total',
  help: 'Count of GQL ClickHouse pages left short by duplicate versions, by leg and outcome.',
  labelNames: ['leg', 'outcome'] as const,
});

/**
 * Count of GQL stable-leg queries that tripped ClickHouse `max_rows_to_read`
 * (Code 158 TOO_MANY_ROWS). `filter` is a low-cardinality descriptor of which
 * filter families the query used (e.g. `owners+tags`, `ids`, `none`),
 * `recovery` is `windowed` when the owner-projection height-windowing fallback
 * re-ran it, `resolved_parents` when a `bundledIn` query with parents missing
 * from `transaction_ids` was re-run narrowed to the parents found (or skipped
 * when none were), or `none` when the 158 surfaced to the caller, and `id_count` is a
 * coarse bucket of the id-list size (`0`,`1`,`2`,`3-5`,`6-20`,`21+`) — the
 * dominant 158 source is multi-id `transactions(ids:[...])` lookups whose
 * id_bloom scatter scales with id count. The paired per-query warn log carries
 * the full query shape for post-hoc audits.
 */
export const clickhouseGqlTooManyRowsTotal = new promClient.Counter({
  name: 'clickhouse_gql_too_many_rows_total',
  help: 'Count of GQL stable queries that tripped ClickHouse max_rows_to_read (Code 158).',
  labelNames: ['filter', 'recovery', 'id_count'] as const,
});

/**
 * Outcomes of resolving GQL `ids` or `bundledIn` parent ids through the
 * ClickHouse `transaction_ids` lookup table before the stable-leg query
 * (only when CLICKHOUSE_GQL_ID_LOOKUP_ENABLED is true).
 *
 * Labels:
 * - `filter`: `ids` or `bundledIn`
 * - `outcome`:
 *   - `resolved`: the stable query was narrowed to the resolved primary keys
 *   - `resolved_partial` (`ids` only): narrowed to the ids found; some
 *     requested ids are not in ClickHouse (not yet stable, or nonexistent). A
 *     high share right after enabling can mean the backfill is incomplete
 *   - `none_found`: no requested id is in ClickHouse, so the stable query was
 *     skipped
 *   - `partial`: some `bundledIn` parents were not found, so the query ran
 *     unnarrowed, as before (if that trips `max_rows_to_read`, it is re-run
 *     narrowed to the parents found: `clickhouse_gql_too_many_rows_total`
 *     `recovery="resolved_parents"`)
 *   - `error`: the lookup failed, so the query ran unnarrowed, as before
 */
export const clickhouseGqlIdLookupTotal = new promClient.Counter({
  name: 'clickhouse_gql_id_lookup_total',
  help: 'Outcomes of resolving GQL ids / bundledIn parents through the ClickHouse transaction_ids table.',
  labelNames: ['filter', 'outcome'] as const,
});

//
// Redis Cache Metrics
//

export const redisConnectionErrorsCounter = new promClient.Counter({
  name: 'redis_connection_errors_total',
  help: 'Number of errors connecting to redis',
});

export const redisErrorCounter = new promClient.Counter({
  name: 'redis_errors_total',
  help: 'Number of errors redis cache has received',
});

export const arnsCacheHitCounter = new promClient.Counter({
  name: 'arns_cache_hit_total',
  help: 'Number of hits in the arns cache',
});

export const arnsCacheMissCounter = new promClient.Counter({
  name: 'arns_cache_miss_total',
  help: 'Number of misses in the arns cache',
});

/**
 * Incremented when {@link CompositeArNSResolver} returns a cached resolution
 * because a fresh resolution attempt resolved with no resolved id — distinct
 * from the timeout-triggered cached fallback. Tracks how often the gateway
 * is serving stale data due to upstream (names cache / Solana RPC) returning
 * `undefined` faster than the cached-resolution fallback timeout.
 */
export const arnsCachedResolutionFallbackOnEmptyCounter =
  new promClient.Counter({
    name: 'arns_cached_resolution_fallback_on_empty_total',
    help: 'Count of times CompositeArNSResolver returned a cached resolution because fresh resolution had no resolved id (no error/timeout)',
  });

/**
 * Counts the *other* stale-serve path: fresh resolution was still running when
 * `ARNS_CACHED_RESOLUTION_FALLBACK_TIMEOUT_MS` (default 250ms) elapsed, so the
 * previously cached resolution was returned instead.
 *
 * This is the more likely of the two paths to fire in practice, because 250ms
 * is a tight budget for an on-chain lookup, and it was previously visible only
 * as an OTEL span event. An operator reading metrics alone could not tell that
 * a name was being answered from a stale cache rather than resolved, which
 * makes "my target change hasn't propagated" effectively undiagnosable without
 * a trace collector.
 *
 * Read alongside `arns_cache_miss_total`: the ratio is how often a miss
 * degraded into a stale answer rather than a fresh one.
 */
export const arnsCachedResolutionFallbackOnTimeoutCounter =
  new promClient.Counter({
    name: 'arns_cached_resolution_fallback_on_timeout_total',
    help: 'Count of times CompositeArNSResolver returned a cached (possibly stale) resolution because fresh resolution exceeded ARNS_CACHED_RESOLUTION_FALLBACK_TIMEOUT_MS',
  });

export const arnsNameCacheDurationSummary = new promClient.Summary({
  name: 'arns_name_cache_duration_ms',
  help: 'Time in ms it takes to fetch and cache arns base names',
});

export const arnsNameCacheHitCounter = new promClient.Counter({
  name: 'arns_name_cache_hit_total',
  help: 'Number of hits in the arns name cache',
});

export const arnsNameCacheMissCounter = new promClient.Counter({
  name: 'arns_name_cache_miss_total',
  help: 'Number of misses in the arns name cache',
});

export const arnsNameCacheHydrationPagesCounter = new promClient.Counter({
  name: 'arns_name_cache_hydration_pages_total',
  help: 'Total number of pages fetched during ArNS cache hydration',
});

export const arnsNameCacheHydrationRetriesCounter = new promClient.Counter({
  name: 'arns_name_cache_hydration_retries_total',
  help: 'Total number of retry attempts during ArNS cache hydration',
});

export const arnsNameCacheHydrationFailuresCounter = new promClient.Counter({
  name: 'arns_name_cache_hydration_failures_total',
  help: 'Number of failed hydration attempts for ArNS cache',
});

/**
 * Registry writes that failed during hydration.
 *
 * Hydration tolerates a failed write so one bad key does not discard the rest
 * of the registry, which means the only other trace is a log line. Without
 * this counter a partially hydrated cache is invisible to monitoring: the
 * gateway stays healthy and simply 404s the names it never managed to write.
 */
export const arnsNameCacheHydrationWriteFailuresCounter =
  new promClient.Counter({
    name: 'arns_name_cache_hydration_write_failures_total',
    help: 'Total number of registry cache writes that failed during ArNS cache hydration',
  });

export const arnsBaseNameCacheEntriesGauge = new promClient.Gauge({
  name: 'arns_base_name_cache_entries',
  help: 'Current number of base name entries in the ArNS name cache',
});

export const arnsNameCacheDebounceTriggeredCounter = new promClient.Counter({
  name: 'arns_name_cache_debounce_triggered_total',
  help: 'Number of debounce triggers for ArNS cache refresh',
  labelNames: ['type'],
});

/**
 * @deprecated Misnamed: prom-client's `startTimer()` observes **seconds**, so
 * despite the `_ms` suffix the recorded values are seconds. A p99 that reads
 * `0.12` is 120ms, not 0.12ms. Kept so existing dashboards don't break;
 * prefer `arnsResolutionDurationSeconds` below, which is named for what it
 * actually records.
 */
export const arnsResolutionTime = new promClient.Summary({
  name: 'arns_resolution_time_ms',
  help: 'DEPRECATED (values are SECONDS despite the _ms name; use arns_resolution_duration_seconds). Time to resolve an arns name',
});

/**
 * Correctly-named replacement for `arns_resolution_time_ms`, following the
 * Prometheus convention of base units with a `_seconds` suffix. Observes the
 * same measurement.
 */
export const arnsResolutionDurationSeconds = new promClient.Summary({
  name: 'arns_resolution_duration_seconds',
  help: 'Seconds taken to resolve an ArNS name, measured in the ArNS middleware (includes cache hits)',
});

export const arnsResolutionResolverCount = new promClient.Counter({
  name: 'arns_resolution_resolver_count',
  help: 'Number of resolution made by the resolver',
  labelNames: ['resolver'],
});

//
// Stream metrics
//

export const clientDisconnectsTotal = new promClient.Counter({
  name: 'client_disconnects_total',
  help: 'Count of client disconnects during data streaming',
});

//
// Data source metrics
//

export const getDataErrorsTotal = new promClient.Counter({
  name: 'get_data_errors_total',
  help: 'Count of requests errors',
  labelNames: ['class', 'source'] as const,
});

export const getDataStreamErrorsTotal = new promClient.Counter({
  name: 'get_data_stream_errors_total',
  help: 'Count of data stream errors',
  labelNames: ['class', 'source', 'request_type'] as const,
});

export const getDataStreamSuccessesTotal = new promClient.Counter({
  name: 'get_data_stream_successes_total',
  help: 'Count of data stream successes',
  labelNames: ['class', 'source', 'request_type'] as const,
});

export const getDataStreamBytesTotal = new promClient.Counter({
  name: 'get_data_stream_bytes_total',
  help: 'Total bytes streamed successfully',
  labelNames: ['class', 'source', 'request_type'] as const,
});

export const getDataStreamSizeHistogram = new promClient.Histogram({
  name: 'get_data_stream_size_bytes',
  help: 'Distribution of data stream sizes in bytes',
  labelNames: ['class', 'source', 'request_type'] as const,
  buckets: [102400, 1048576, 10485760, 104857600], // 100KB, 1MB, 10MB, 100MB
});

// A gateway answering 429 is skipped until its Retry-After has passed (see
// GatewayThrottle). Cooldowns counts each time a gateway enters one; skips
// counts the requests that went straight to the next gateway or tier instead
// of queueing for a throttled one.
export const gatewayThrottleCooldownsTotal = new promClient.Counter({
  name: 'gateway_throttle_cooldowns_total',
  help: 'Count of times an upstream gateway answered 429 and was put in a cooldown',
  labelNames: ['gateway_url'] as const,
});

export const gatewayThrottleSkipsTotal = new promClient.Counter({
  name: 'gateway_throttle_skips_total',
  help: 'Count of requests that skipped an upstream gateway because it was in a 429 cooldown',
  labelNames: ['gateway_url'] as const,
});

// Incremented when GatewaysDataSource sent a Range request but the upstream
// answered with a full 200 body instead of a 206 partial-content response.
// `outcome` distinguishes the cases:
//   - 'sliced':                    we accepted the 200 and sliced locally
//                                  (region.offset <= the configured cap)
//   - 'rejected_offset_too_high':  region.offset exceeded the cap, so we
//                                  rejected the response and let the data
//                                  source chain fall through to the next
//                                  priority tier instead of burning
//                                  region.offset bytes of bandwidth
// The metric surfaces which gateways are doing this and the per-gateway
// rate of each outcome, so operators can tune
// GATEWAYS_RANGE_ACCEPT_200_MAX_OFFSET.
export const gatewayRangeIgnoredTotal = new promClient.Counter({
  name: 'gateway_range_ignored_total',
  help: 'Count of Range requests where the upstream returned a full 200 body, with outcome label for accepted (sliced locally) vs rejected (offset above threshold)',
  labelNames: ['gateway_url', 'priority', 'outcome'] as const,
});

// PE-9099: count of upstream responses rejected because the caller-supplied
// `acceptContentType` predicate refused the response's content-type. The
// known case is `text/html` parking pages cached in the legacy gateway's
// S3 layer from a Sept-2024 outage of `gateway.bundlr.network`. Operators
// can correlate the per-gateway rate to know which upstream caches are
// still serving poison.
export const gatewayContentTypeRejectedTotal = new promClient.Counter({
  name: 'gateway_content_type_rejected_total',
  help: 'Count of upstream responses rejected by the caller-supplied content-type predicate (e.g., text/html when expecting bundle bytes).',
  labelNames: ['gateway_url', 'priority', 'content_type'] as const,
});

export const upstreamDecodedBodyRejectedTotal = new promClient.Counter({
  name: 'upstream_decoded_body_rejected_total',
  help: 'Count of upstream data responses rejected as decoded upstream (pre-#964 gateways): reason="undeclared" when a Content-Encoding tag header names a coding the response does not declare, reason="mislabelled" when the body does not start with the declared coding\'s magic bytes.',
  labelNames: ['class', 'source', 'encoding', 'reason'] as const,
});

export const servedContentEncodingDroppedTotal = new promClient.Counter({
  name: 'served_content_encoding_dropped_total',
  help: 'Count of data responses served without the Content-Encoding their item names, because the body does not start with that coding\'s magic bytes: an item tagged with a coding it does not use, or (verified="false") possibly a copy decoded upstream that should be purged. source="recorded" is a coding the index or upstream recorded; source="tag" is the item\'s own tag, consulted when nothing recorded one.',
  labelNames: ['encoding', 'verified', 'source'] as const,
});

// Time from an outbound gateway request needing a socket (Agent.addRequest) to a
// socket being assigned (the request's 'socket' event). This is the phase BEFORE
// bytes hit the wire, so it surfaces keep-alive pool waits and socket-reuse
// stalls (e.g. reusing a socket the peer is idle-closing) that are invisible in
// request/response timing. `reused` distinguishes a pooled keep-alive socket
// from a freshly opened one.
export const gatewaySocketAcquisitionSeconds = new promClient.Histogram({
  name: 'gateway_socket_acquisition_seconds',
  help: 'Time from an outbound gateway request needing a socket to a socket being assigned',
  labelNames: ['gateway_url', 'reused'] as const,
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
});

// TCP/TLS connect time for newly opened outbound gateway sockets (socket
// assigned -> 'connect'). Reused keep-alive sockets do not contribute.
export const gatewaySocketConnectSeconds = new promClient.Histogram({
  name: 'gateway_socket_connect_seconds',
  help: 'TCP/TLS connect time for newly opened outbound gateway sockets',
  labelNames: ['gateway_url'] as const,
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5],
});

// Socket lifecycle for the non-data outbound clients (root TX discovery
// sources, GraphQL fan-out). Deliberately labelled by CLIENT rather than
// destination host: these clients each talk to a handful of upstreams and a
// per-host label would be unbounded for anything reading a configurable peer
// list. `reused=false` rising is the signal that pooling has stopped working —
// every un-reused socket is a fresh `getaddrinfo` back on the libuv threadpool.
export const outboundSocketAcquisitionSeconds = new promClient.Histogram({
  name: 'outbound_socket_acquisition_seconds',
  help: 'Time from an outbound client request needing a socket to a socket being assigned',
  labelNames: ['client', 'reused'] as const,
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
});

export const outboundSocketConnectSeconds = new promClient.Histogram({
  name: 'outbound_socket_connect_seconds',
  help: 'TCP/TLS connect time for newly opened outbound client sockets',
  labelNames: ['client'] as const,
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5],
});

// PE-9099: count of local on-disk cache entries evicted by the lazy
// poison-detection in ReadThroughDataCache when a caller's
// `acceptContentType` predicate refuses the stored content-type. The
// blob is deleted and the request falls through to upstream; the next
// successful cache write replaces the entry with clean bytes.
export const poisonedCacheEvictionsTotal = new promClient.Counter({
  name: 'poisoned_cache_evictions_total',
  help: 'Count of on-disk cache blobs evicted because their stored content-type was rejected by the caller predicate (lazy heal of poisoned cache entries).',
  labelNames: ['content_type'] as const,
});

export const dataRequestChunksHistogram = new promClient.Histogram({
  name: 'data_request_chunks',
  help: 'Number of chunks fetched per data request',
  labelNames: ['class', 'source', 'request_type'] as const,
  buckets: [1, 5, 20, 100, 500],
});

export const dataRequestFirstChunkLatency = new promClient.Histogram({
  name: 'data_request_first_chunk_latency_ms',
  help: 'Time to first chunk in milliseconds',
  labelNames: ['class', 'source', 'request_type'] as const,
  buckets: [50, 200, 1000, 5000],
});

export const chunkFirstDataTimeoutsTotal = new promClient.Counter({
  name: 'chunk_first_data_timeouts_total',
  help: 'Count of first-data timeouts in TxChunksDataSource',
  labelNames: ['request_type'] as const,
});

/**
 * Counts chunk-streaming requests aborted by a `TxChunksDataSource`
 * forward-progress guard, preventing a non-terminating chunk loop.
 *
 * @remarks Label `reason` is one of:
 * - `zero_length_chunk` — a chunk returned no bytes, so the stream could not
 *   advance and would otherwise re-request the same offset forever.
 * - `chunk_count_exceeded` — more chunks were read than the tx size can hold
 *   (`> ceil(size / MAX_CHUNK_SIZE) + 1`), a backstop against bad geometry.
 */
export const chunkStreamAbortsTotal = new promClient.Counter({
  name: 'chunk_stream_aborts_total',
  help:
    'Count of chunk data streams aborted by a forward-progress guard ' +
    '(zero-length chunk or chunk-count overrun)',
  labelNames: ['reason'] as const,
});

/**
 * Where TxChunksDataSource resolved a transaction's chunk-read geometry
 * (data_root, offset, size): a chain override recorded after a local/chain
 * mismatch, its in-memory cache, the local stable transactions index, or the
 * trusted-node chain lookups.
 */
export const txChunksGeometryLookupTotal = new promClient.Counter({
  name: 'tx_chunks_geometry_lookup_total',
  help: 'Count of TxChunksDataSource geometry resolutions by source and outcome',
  labelNames: ['source', 'outcome'] as const,
});

/**
 * Chain re-checks of locally resolved geometry after a read using it failed
 * before its first byte (match, mismatch, chain_error, or skipped when the
 * transaction was already verified).
 */
export const txChunksGeometryVerifyTotal = new promClient.Counter({
  name: 'tx_chunks_geometry_verify_total',
  help: 'Count of chain re-checks of local TxChunksDataSource geometry by result',
  labelNames: ['result'] as const,
});

/**
 * Counts invalid zero-length chunks rejected before they can poison the chunk
 * cache (a persisted empty chunk is served as a hit and stalls consumers).
 *
 * @remarks Label `stage` is one of:
 * - `source_fetch` — a chunk source returned an empty chunk; rejected and not
 *   cached so the retrieval cascade can fall through.
 * - `cache_read` — an existing zero-length cache entry was read and treated as
 *   a miss so it self-heals on the next refetch.
 * - `cache_write` — a zero-length chunk write was refused, preventing poisoning.
 */
export const chunkZeroLengthTotal = new promClient.Counter({
  name: 'chunk_zero_length_total',
  help:
    'Count of invalid zero-length chunks rejected, by pipeline stage ' +
    '(source_fetch, cache_read, cache_write)',
  labelNames: ['stage'] as const,
});

//
// Negative data cache metrics
//

export const negativeCacheHitsTotal = new promClient.Counter({
  name: 'negative_cache_hits_total',
  help: 'Count of negative cache hits (requests short-circuited)',
});

export const negativeCacheMissesTotal = new promClient.Counter({
  name: 'negative_cache_misses_total',
  help: 'Count of negative cache misses (requests not in negative cache)',
});

export const negativeCachePromotionsTotal = new promClient.Counter({
  name: 'negative_cache_promotions_total',
  help: 'Count of IDs promoted from miss tracker to negative cache',
});

export const negativeCacheEvictionsTotal = new promClient.Counter({
  name: 'negative_cache_evictions_total',
  help: 'Count of IDs evicted from negative cache (successful retrieval)',
});

export const negativeCacheSize = new promClient.Gauge({
  name: 'negative_cache_size',
  help: 'Current number of entries in the negative cache',
});

export const missTrackerSize = new promClient.Gauge({
  name: 'miss_tracker_size',
  help: 'Current number of entries in the miss tracker',
});

export const negativeCacheRePromotionsTotal = new promClient.Counter({
  name: 'negative_cache_repromotions_total',
  help: 'Count of IDs re-promoted to negative cache',
});

export const promotionHistorySize = new promClient.Gauge({
  name: 'promotion_history_size',
  help: 'Current number of entries in promotion history tracker',
});

export const negativeCachePromotionsSuppressedTotal = new promClient.Counter({
  name: 'negative_cache_promotions_suppressed_total',
  help: 'Count of promotions suppressed due to unhealthy system state',
});

//
// Chunk source metrics
//

export const requestChunkTotal = new promClient.Counter({
  name: 'request_chunk_total',
  help: 'Count of each individual chunk http request, status can be "error" or "success", source_type can be "trusted", "preferred", or "peer", peer_type can be "bucket" or "general".',
  labelNames: [
    'status',
    'class',
    'method',
    'source',
    'source_type',
    'peer_type',
  ] as const,
});

export const chunkFetchOrphanedTotal = new promClient.Counter({
  name: 'arweave_chunk_fetch_orphaned_total',
  help: 'Shared Arweave peer chunk fetches that finished after every caller waiting on them had gone, by outcome. A success serves a later caller only if it lands within the chunk promise cache TTL and is not evicted first; compare with get_chunk_total to see how much fetch work outlives its callers',
  labelNames: ['result'] as const,
});

export const getChunkTotal = new promClient.Counter({
  name: 'get_chunk_total',
  help: 'Higher level count of chunk discovery, counts when the caller request for chunk ends, stores the status of the request',
  labelNames: ['status', 'class', 'method'] as const,
});

export const chunkPeerTransitionTotal = new promClient.Counter({
  name: 'chunk_peer_transition_total',
  help: 'Count of chunk retrieval attempts that required fallback from bucket to general peers',
  labelNames: ['method'] as const,
});

//
// Chunk rebroadcasting metrics
//

export const chunkRebroadcastAttemptsTotal = new promClient.Counter({
  name: 'chunk_rebroadcast_attempts_total',
  help: 'Count of chunk rebroadcast attempts',
});

export const chunkRebroadcastSuccessesTotal = new promClient.Counter({
  name: 'chunk_rebroadcast_successes_total',
  help: 'Count of successful chunk rebroadcasts',
});

export const chunkRebroadcastFailuresTotal = new promClient.Counter({
  name: 'chunk_rebroadcast_failures_total',
  help: 'Count of failed chunk rebroadcasts',
});

export const chunkRebroadcastSkippedTotal = new promClient.Counter({
  name: 'chunk_rebroadcast_skipped_total',
  help: 'Count of skipped chunk rebroadcasts',
  labelNames: ['reason'] as const,
});

//
// Queue length metrics
//

const queues: { [key: string]: { length: () => number } } = {};
export function registerQueueLengthGauge(
  name: string,
  queue: { length: () => number },
) {
  queues[name] = queue;
}

export const queueLengthGauge = new Gauge({
  name: 'queue_length',
  help: 'Current length of queues',
  labelNames: ['queue_name'],
  collect() {
    Object.entries(queues).forEach(([queueName, queue]) => {
      this.set({ queue_name: queueName }, queue.length());
    });
  },
});

//
// Filesystem cleanup metrics
//

export const filesCleanedTotal = new promClient.Counter({
  name: 'files_cleaned_total',
  help: 'Count of files deleted by the filesystem cleanup worker',
  labelNames: ['data_type'] as const,
});

//
// Contiguous data cache metrics
//

export const contiguousDataCacheHitTotal = new promClient.Counter({
  name: 'contiguous_data_cache_hit_total',
  help: 'Count of contiguous data cache hits in ReadThroughDataCache',
  labelNames: ['request_type'] as const,
});

export const contiguousDataCacheMissTotal = new promClient.Counter({
  name: 'contiguous_data_cache_miss_total',
  help: 'Count of contiguous data cache misses where data was found upstream',
  labelNames: ['request_type'] as const,
});

export const contiguousDataCacheNotFoundTotal = new promClient.Counter({
  name: 'contiguous_data_cache_not_found_total',
  help: 'Count of contiguous data cache misses where data was not found in any source',
  labelNames: ['request_type'] as const,
});

//
// Cache storage metrics
//

export const cacheObjectsTotal = new promClient.Gauge({
  name: 'cache_objects_total',
  help: 'Current number of objects in cache',
  labelNames: ['store_type', 'data_type'] as const,
});

export const cacheSizeBytes = new promClient.Gauge({
  name: 'cache_size_bytes',
  help: 'Current cache size in bytes',
  labelNames: ['store_type', 'data_type'] as const,
});

export const cacheCleanupDiskUsedPercent = new promClient.Gauge({
  name: 'cache_cleanup_disk_used_percent',
  help: 'Filesystem used percent observed by the cache cleanup worker',
  labelNames: ['data_type'] as const,
});

export const cacheCleanupRegime = new promClient.Gauge({
  name: 'cache_cleanup_regime',
  help: 'Active cache cleanup regime (0=skip, 1=normal, 2=aggressive)',
  labelNames: ['data_type'] as const,
});

export const cacheIndexEvictedTotal = new promClient.Counter({
  name: 'cache_index_evicted_total',
  help: 'Blobs evicted by the index-driven contiguous cache evictor',
  labelNames: ['reason'] as const,
});

export const cacheIndexEvictedBytesTotal = new promClient.Counter({
  name: 'cache_index_evicted_bytes_total',
  help: 'Bytes reclaimed by the index-driven contiguous cache evictor',
});

export const cacheIndexEntriesGauge = new promClient.Gauge({
  name: 'cache_index_entries',
  help: 'Current row count of the contiguous data cache cleanup index',
});

export const cacheIndexBytesGauge = new promClient.Gauge({
  name: 'cache_index_bytes',
  help: 'Sum of blob sizes tracked by the contiguous data cache cleanup index',
});

export const cacheIndexBackfilledTotal = new promClient.Counter({
  name: 'cache_index_backfilled_total',
  help: 'On-disk blobs seeded into the cache cleanup index by the reconciler',
});

// Chunk data cache cleanup index (ADR 005). A parallel family rather than a
// data_type label on the cache_index_* metrics above: those are unlabelled by
// data type, so a chunk evictor emitting into them would collide with the
// contiguous evictor's series.

export const chunkCacheIndexEvictedTotal = new promClient.Counter({
  name: 'chunk_cache_index_evicted_total',
  help: 'Chunks evicted by the index-driven chunk data cache evictor',
  labelNames: ['reason'] as const,
});

export const chunkCacheIndexEvictedBytesTotal = new promClient.Counter({
  name: 'chunk_cache_index_evicted_bytes_total',
  help: 'Bytes reclaimed by the index-driven chunk data cache evictor',
});

export const chunkCacheIndexEntriesGauge = new promClient.Gauge({
  name: 'chunk_cache_index_entries',
  help: 'Current row count of the chunk data cache cleanup index',
});

export const chunkCacheIndexBytesGauge = new promClient.Gauge({
  name: 'chunk_cache_index_bytes',
  help: 'Sum of chunk sizes tracked by the chunk data cache cleanup index',
});

export const chunkCacheIndexBackfilledTotal = new promClient.Counter({
  name: 'chunk_cache_index_backfilled_total',
  help: 'On-disk chunks seeded into the chunk cache cleanup index by the reconciler',
});

// Eviction candidates held back by CHUNK_DATA_CACHE_INDEX_MIN_AGE_SECONDS. The
// age floor protects chunks whose ingest confirmation window is still open;
// this counter is what makes that protection visible in production instead of
// silent (a rising value under disk pressure means the floor, not the evictor,
// is what is limiting reclamation).
// Index rows whose files were already gone when the evictor reached them.
// Every other reclaimer on a gateway (the ingest GC, the filesystem-walk
// worker, manual sweeps) unlinks chunks without touching this index, so its
// rows outlive their bytes. Those rows are the COLDEST -- last_access froze
// when the files vanished -- so they sort to the front of every eviction batch.
// A high rate here means the evictor is spending its batches reclaiming
// nothing, which is otherwise indistinguishable from healthy operation:
// compare it against chunk_cache_index_evicted_total.
export const chunkCacheIndexEvictedMissingTotal = new promClient.Counter({
  name: 'chunk_cache_index_evicted_missing_total',
  help: 'Chunk cache index rows evicted whose on-disk data root was already absent',
});

// Files kept during an eviction because they were newer than the age floor,
// even though their index row had already been authorised for removal. Every
// increment means the index and the disk disagreed about how cold a data root
// was -- a chunk landed after selection, or its index write did not land at
// all. Harmless individually (the chunk is preserved, which is the point) but
// a sustained rate says the write hook is dropping updates.
//
// Deliberately separate from chunk_cache_index_skipped_floor_total, which
// counts candidates the floor rejected at SELECT time. Different condition,
// different remedy.
export const chunkCacheIndexUnlinkRefusedTotal = new promClient.Counter({
  name: 'chunk_cache_index_unlink_refused_total',
  help: 'Chunk files kept during eviction because they were inside the age floor',
  labelNames: ['reason'],
});

export const chunkCacheIndexSkippedFloorTotal = new promClient.Counter({
  name: 'chunk_cache_index_skipped_floor_total',
  help: 'Chunk cache index eviction candidates excluded by the minimum age floor',
});

// Chunk cache index hooks that failed. The hooks are fire-and-forget (a failed
// index write must never fail the chunk write), so without this counter a
// failing hook looks the same as a healthy one: the index simply stops growing.
// It cannot see a store that was never given the index at all (ar-io-node
// #944) -- no hook runs, so nothing fails; the evictor's index-coverage warning
// is what catches that. Both labels start at 0 so an alert on the first
// failure has a series to compare against.
export const chunkCacheIndexHookErrorsTotal = createCounter({
  name: 'chunk_cache_index_hook_errors_total',
  help: 'Chunk cache index write/read hook calls that failed',
  labelNames: ['hook'],
  expectedLabelNames: {
    hook: ['write', 'read'],
  },
});

//
// Circuit breaker metrics
//
const breakerSourceNames = [
  // Keep this list alphabetized
  'ar-io-data-source',
  'ar-io-peer-manager',
  'composite-sqlite-gql',
  'get-data-attributes',
  'get-data-item-attributes',
  'get-data-parent',
  'get-transaction-attributes',
  'graphql-root-tx-index',
  'hyperbeam-root-tx-index',
  // The offsets route's hint lookup (OFFSETS_REMOTE_LOOKUP_ENABLED), kept
  // apart from the data path's peers-root-tx-index.
  'offsets-hint-peers-root-tx-index',
  'peers-root-tx-index',
  'turbo-root-tx-index',
  'turbo_dynamodb',
  'turbo_elasticache',
] as const;
export type BreakerSource = (typeof breakerSourceNames)[number];
const breakerSources: BreakerSource[] = [...breakerSourceNames];

// Breakers where cardinality is dimensioned by an endpoint URL as well as
// the breaker name. Kept separate from BreakerSource so the zero-init logic
// for label-only breaker metrics doesn't create empty always-zero series.
const endpointBreakerSourceNames = ['gateways-gql'] as const;
export type EndpointBreakerSource = (typeof endpointBreakerSourceNames)[number];

export const circuitBreakerOpenCount = createCounter({
  name: 'circuit_breaker_open_count',
  help: 'Count of occasions when a circuit breaker has opened',
  labelNames: ['breaker'],
  expectedLabelNames: {
    breaker: breakerSources,
  },
});

export const circuitBreakerState = createGauge({
  name: 'circuit_breaker_state',
  help: 'State of the circuit breaker (1 is open, 0 is closed, 0.5 is half open)',
  labelNames: ['breaker'],
  expectedLabelNames: {
    breaker: breakerSources,
  },
});

export const circuitBreakerEndpointOpenCount = new promClient.Counter({
  name: 'circuit_breaker_endpoint_open_count',
  help: 'Count of occasions when a per-endpoint circuit breaker has opened',
  labelNames: ['breaker', 'endpoint'],
});

export const circuitBreakerEndpointState = new Gauge({
  name: 'circuit_breaker_endpoint_state',
  help: 'State of the per-endpoint circuit breaker (1 is open, 0 is closed, 0.5 is half open)',
  labelNames: ['breaker', 'endpoint'],
});

//
// Helper functions
//

type CounterCfgPlusLabelValues = promClient.CounterConfiguration<string> & {
  expectedLabelNames?: Record<string, string[]>;
};

function createCounter(
  config: CounterCfgPlusLabelValues,
): promClient.Counter<string> {
  const counter = new promClient.Counter(config);
  // Initialize the counter to zero so it will print right away
  if (config.expectedLabelNames) {
    for (const [labelName, labelValues] of Object.entries(
      config.expectedLabelNames,
    )) {
      for (const labelValue of labelValues) {
        counter.inc({ [labelName]: labelValue }, 0);
      }
    }
  } else {
    counter.inc(0);
  }
  return counter;
}

type GaugeCfgPlusLabelValues = promClient.GaugeConfiguration<string> & {
  expectedLabelNames?: Record<string, string[]>;
};

function createGauge(config: GaugeCfgPlusLabelValues): Gauge<string> {
  const gauge = new Gauge(config);
  // Initialize the gauge to zero so it will print right away
  if (config.expectedLabelNames) {
    for (const [labelName, labelValues] of Object.entries(
      config.expectedLabelNames,
    )) {
      for (const labelValue of labelValues) {
        gauge.set({ [labelName]: labelValue }, 0);
      }
    }
  } else {
    gauge.set(0);
  }
  return gauge;
}

export function setUpCircuitBreakerListenerMetrics(
  breakerName: BreakerSource,
  breaker: CircuitBreaker,
  logger?: winston.Logger | undefined,
) {
  breaker.on('open', () => {
    circuitBreakerOpenCount.inc({
      breaker: breakerName,
    });
    circuitBreakerState.set(
      {
        breaker: breakerName,
      },
      1,
    );
    logger?.error(`${breakerName} circuit breaker opened`);
  });
  breaker.on('close', () => {
    circuitBreakerState.set(
      {
        breaker: breakerName,
      },
      0,
    );
    logger?.info(`${breakerName} circuit breaker closed`);
  });
  breaker.on('halfOpen', () => {
    circuitBreakerState.set(
      {
        breaker: breakerName,
      },
      0.5,
    );
    logger?.info(`${breakerName} circuit breaker half-open`);
  });
}

export function setUpEndpointCircuitBreakerListenerMetrics(
  breakerName: EndpointBreakerSource,
  endpoint: string,
  breaker: CircuitBreaker,
  logger?: winston.Logger | undefined,
) {
  const labels = { breaker: breakerName, endpoint };
  circuitBreakerEndpointState.set(labels, 0);
  circuitBreakerEndpointOpenCount.inc(labels, 0);

  breaker.on('open', () => {
    circuitBreakerEndpointOpenCount.inc(labels);
    circuitBreakerEndpointState.set(labels, 1);
    logger?.error(`${breakerName} circuit breaker opened`, { endpoint });
  });
  breaker.on('close', () => {
    circuitBreakerEndpointState.set(labels, 0);
    logger?.info(`${breakerName} circuit breaker closed`, { endpoint });
  });
  breaker.on('halfOpen', () => {
    circuitBreakerEndpointState.set(labels, 0.5);
    logger?.info(`${breakerName} circuit breaker half-open`, { endpoint });
  });
}

//
// Rate Limiter metrics
//

export const rateLimitExceededTotal = new promClient.Counter({
  name: 'rate_limit_exceeded_total',
  help: 'Total number of requests that exceeded rate limits',
  labelNames: ['limit_type', 'domain'],
});

export const rateLimitRequestsTotal = new promClient.Counter({
  name: 'rate_limit_requests_total',
  help: 'Total number of requests processed by rate limiter',
  labelNames: ['domain'],
});

export const rateLimitBytesBlockedTotal = new promClient.Counter({
  name: 'rate_limit_bytes_blocked_total',
  help: 'Total number of bytes that would have been served if not rate limited',
  labelNames: ['domain'],
});

export const rateLimitTokensConsumedTotal = new promClient.Counter({
  name: 'rate_limit_tokens_consumed_total',
  help: 'Total tokens consumed by rate limiter with breakdown by bucket and token type',
  labelNames: ['bucket_type', 'token_type', 'domain'],
});

/**
 * x402 payment funnel. 402 responses are already countable via
 * http_request_duration_seconds_count{status_code="402"}; what was missing is
 * everything after one: whether a payment verified, settled, and topped up a
 * bucket. Without it an operator cannot tell a paywall nobody pays from one
 * whose settlements are failing — which matters because a mainnet deployment
 * with incomplete CDP credentials silently falls back to a facilitator that
 * cannot settle, and keeps serving 402s while earning nothing.
 *
 * `outcome` is the stage that ended the attempt: `no_payment_header`,
 * `invalid_target`, `missing_host`, `verify_failed`, `unsupported_processor`,
 * `unsupported_payload`, `settle_failed`, `topup_failed`, `error` (an
 * unexpected throw with no more specific stage), or `settled`.
 *
 * Note that `x402_payment_settled_usdc_total` is recorded at settlement, which
 * is when the funds actually move, while `outcome="settled"` requires the
 * access top-up to have succeeded as well. Revenue therefore counts every
 * payment collected even when a later step failed, and
 * `sum(x402_payment_total{outcome="topup_failed"})` is the count of payments
 * taken without access granted — an amount owed back, and worth alerting on.
 */
export const x402PaymentCounter = new promClient.Counter({
  name: 'x402_payment_total',
  help: 'x402 payment attempts by outcome and top-up target',
  labelNames: ['outcome', 'target'],
});

export const x402PaymentSettledUsdcCounter = new promClient.Counter({
  name: 'x402_payment_settled_usdc_total',
  help: 'Total USDC settled through x402 (converted from atomic units; USDC has 6 decimals)',
  labelNames: ['target'],
});

//
// Root TX Index metrics
//

// Answers from `GET /ar-io/offsets/:id`, by what produced them: `db` for the
// local index, `cdb64` for installed CDB64 indexes on local disk, `none` for
// a 404. Kept apart from root_tx_lookup_total, which counts the composite
// lookup's probes.
export const offsetsLookupTotal = new promClient.Counter({
  name: 'offsets_lookup_total',
  help: 'GET /ar-io/offsets/:id answers by source (db, cdb64, l1 for a stable L1 transaction, peer-verified for a location computed from the bundle index of a root a remote source named, or none for a 404)',
  labelNames: ['source'] as const,
});

export const offsetsRemoteLookupTotal = new promClient.Counter({
  name: 'offsets_remote_lookup_total',
  help: 'Remote lookups by GET /ar-io/offsets/:id for an ID nothing local placed (OFFSETS_REMOTE_LOOKUP_ENABLED), by outcome: found (found in the named root\'s bundle index and authenticated by its signature), cache_hit, no_hint, invalid_hint, not_found (no entry in the root\'s index authenticates), decoy_skipped (an index entry naming the ID that failed authentication; counted per entry), too_large (OFFSETS_REMOTE_VERIFY_MAX_BYTES), unverifiable (unsupported signature type), invalid_index (a bundle table out of bounds), walk_limit, conflict (another root than the local one), mismatch (the hint\'s offsets or sizes disagree with the index; a red flag, logged at warn), error, timeout (OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS), aborted (every client went away), negative_cached, coalesced (joined an in-flight lookup), saturated (OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY) or rate_limited (OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE)',
  labelNames: ['outcome'] as const,
});

export const rootTxLookupTotal = new promClient.Counter({
  name: 'root_tx_lookup_total',
  help: 'Total root TX index lookups by source and status. On a hit, has_offsets is whether both root offsets came back and has_size whether the item size did',
  labelNames: ['source', 'status', 'has_offsets', 'has_size'] as const,
});

export const rootTxLookupDurationSummary = new promClient.Summary({
  name: 'root_tx_lookup_duration_ms',
  help: 'Duration of root TX lookups in milliseconds by source',
  labelNames: ['source'] as const,
});

export const rootTxCacheHitTotal = new promClient.Counter({
  name: 'root_tx_cache_hit_total',
  help: 'Cache hits in root TX index LRU caches',
  labelNames: ['source'] as const,
});

export const rootTxCacheMissTotal = new promClient.Counter({
  name: 'root_tx_cache_miss_total',
  help: 'Cache misses in root TX index LRU caches',
  labelNames: ['source'] as const,
});

export const compositeRootTxLookupTotal = new promClient.Counter({
  name: 'composite_root_tx_lookup_total',
  help: 'Total composite root TX lookups with final outcome',
  labelNames: ['status', 'winning_source', 'has_complete_offsets'] as const,
});

export const compositeRootTxLookupDurationSummary = new promClient.Summary({
  name: 'composite_root_tx_lookup_duration_ms',
  help: 'Total duration of composite root TX lookups',
});

// Records why the composite stopped probing: which condition let it return
// early ('complete_offsets', 'l1_root', 'offsets', 'path') vs. exhausting the
// chain ('fallback' = returned a saved incomplete result, 'not_found' = no
// source resolved). Proves the short-circuit gate is firing and by what reason.
export const compositeRootTxExitReasonTotal = new promClient.Counter({
  name: 'composite_root_tx_exit_reason_total',
  help: 'Composite root TX lookups by termination reason',
  labelNames: ['reason', 'winning_source'] as const,
});

// Number of sources actually queried (circuit fired) before the composite
// returned. Lower is better: a short-circuit avoids probing the remaining
// (often expensive, e.g. GraphQL) sources in the chain.
export const compositeRootTxSourcesProbedSummary = new promClient.Summary({
  name: 'composite_root_tx_sources_probed',
  help: 'Number of sources queried per composite root TX lookup before returning',
});

export const rootTxLocalResolveTotal = new promClient.Counter({
  name: 'root_tx_local_resolve_total',
  help: 'Outcome of RootParentDataSource local-first offset resolution for root TX index results without directly usable offsets: index_offsets (the index supplied the item offset and size, located with one item-header read and served through signature verification), local (resolved by a local bundle-header scan, remote lookup avoided), remote_fallback (local scan missed and a full lookup recovered a path or direct offsets), or unresolved (neither found the item)',
  labelNames: ['outcome'] as const,
});

export const rootTxStoredRootRebasedTotal = new promClient.Counter({
  name: 'root_tx_stored_root_rebased_total',
  help: "Data items whose stored root transaction ID was shown to be an intermediate bundle rather than an L1 transaction: resolved (walked to an L1 transaction and served from it), incomplete (bundling confirmed but the chain could not be fully resolved — no payload offset on an ancestor, nesting depth exhausted, or a cycle), lookup_failed (the validating attribute read threw, so nothing could be determined). Correctly rooted items do not increment this counter. A 'resolved' rebase is normally written back to the row: ReadThroughDataCache re-reads attributes after retrieval and queues them for persistence, so an item repairs itself on a cold fetch. The write is skipped when another saveDataContentAttributes for the same ID landed in the previous 7 minutes (the StandaloneSqlite dedupe window), in which case the correction applies to this request only and the row is repaired on a later fetch. Rows never requested are never repaired.",
  labelNames: ['outcome'] as const,
});

//
// Root TX Semaphore metrics
//

const semaphores: { [key: string]: Semaphore } = {};
export function registerSemaphoreMetrics(name: string, semaphore: Semaphore) {
  semaphores[name] = semaphore;
}

export const rootTxSemaphoreAvailablePermits = new Gauge({
  name: 'root_tx_semaphore_available_permits',
  help: 'Available permits in root TX semaphores',
  labelNames: ['name'],
  collect() {
    Object.entries(semaphores).forEach(([name, semaphore]) => {
      this.set({ name }, semaphore.availablePermits());
    });
  },
});

export const rootTxSemaphoreQueueLength = new Gauge({
  name: 'root_tx_semaphore_queue_length',
  help: 'Number of waiters queued for root TX semaphore permits',
  labelNames: ['name'],
  collect() {
    Object.entries(semaphores).forEach(([name, semaphore]) => {
      this.set({ name }, semaphore.queueLength());
    });
  },
});

export const rootTxSemaphoreTimeoutTotal = new promClient.Counter({
  name: 'root_tx_semaphore_timeout_total',
  help: 'Total semaphore acquire timeouts in root TX lookups',
  labelNames: ['name'] as const,
});

//
// ANS-104 Offset Source metrics
//

export const ans104OffsetLookupTotal = new promClient.Counter({
  name: 'ans104_offset_lookup_total',
  help: 'Total ANS-104 offset lookups by method and result',
  labelNames: ['method', 'status'] as const,
});

export const ans104OffsetLookupDurationSummary = new promClient.Summary({
  name: 'ans104_offset_lookup_duration_ms',
  help: 'Duration of ANS-104 offset lookups in milliseconds',
  labelNames: ['method'] as const,
});

export const ans104OffsetPathDepthHistogram = new promClient.Histogram({
  name: 'ans104_offset_path_depth',
  help: 'Depth of bundle path in path-guided offset lookups',
  buckets: [2, 3, 4],
});

//
// Cache re-verification metrics
//

export const cacheRetryAttemptsTotal = new promClient.Counter({
  name: 'cache_retry_attempts_total',
  help: 'Stochastic cache re-verification attempts',
  labelNames: ['trust_status'] as const,
});

export const cacheRetryMatchesTotal = new promClient.Counter({
  name: 'cache_retry_matches_total',
  help: 'Cache re-verification hash matches',
});

export const cacheRetryMismatchesTotal = new promClient.Counter({
  name: 'cache_retry_mismatches_total',
  help: 'Cache re-verification hash mismatches',
});

export const cacheEvictionsTotal = new promClient.Counter({
  name: 'cache_evictions_total',
  help: 'Cache evictions due to hash mismatch',
});

//
// Background range cache metrics
//

export const backgroundRangeCacheTriggeredTotal = new promClient.Counter({
  name: 'background_range_cache_triggered_total',
  help: 'Background full-item cache fetches triggered after range cache misses',
});

export const backgroundRangeCacheCompletedTotal = new promClient.Counter({
  name: 'background_range_cache_completed_total',
  help: 'Background full-item cache fetches completed successfully',
});

export const backgroundRangeCacheFailedTotal = new promClient.Counter({
  name: 'background_range_cache_failed_total',
  help: 'Background full-item cache fetches that failed',
});

export const backgroundRangeCacheSkippedTotal = new promClient.Counter({
  name: 'background_range_cache_skipped_total',
  help: 'Background full-item cache fetches skipped',
  labelNames: ['reason'] as const,
});

/**
 * Single-range GETs of uncached items answered with one ranged fetch, by
 * outcome: `served`, `refused` (rate limit or payment), or
 * `fallback_<reason>` when the ranged fetch showed the full-object path was
 * needed (`size_mismatch`: the source returned a different length than
 * requested, or reported a different item size than indexed; `cached`:
 * the bytes came from the local cache, which the full-object path serves
 * fast and checks the item's Content-Encoding on).
 */
export const uncachedRangeFastPathTotal = new promClient.Counter({
  name: 'uncached_range_fast_path_total',
  help: 'Single-range GETs of uncached items answered with one ranged fetch, by outcome',
  labelNames: ['outcome'] as const,
});

//
// Foreground (on-demand) cache write metrics
//

export const foregroundCacheSkippedTotal = new promClient.Counter({
  name: 'foreground_cache_skipped_total',
  help: 'Foreground full-item cache writes that did not start their own staging write',
  labelNames: ['reason'] as const,
});

export const foregroundCacheCoalescedOutcomeTotal = new promClient.Counter({
  name: 'foreground_cache_coalesced_outcome_total',
  help: 'Outcome for requests that attached to an in-flight foreground fetch',
  labelNames: ['outcome'] as const,
});

export const shortReadsRejectedTotal = new promClient.Counter({
  name: 'short_reads_rejected_total',
  help: 'Completed full-body retrievals refused by the cache because the payload was implausibly small for the indexed ANS-104 item size. The upstream Content-Length agreed with the bytes actually sent, so the existing size check alone would have stored the fragment and bound the ID to its hash — the mechanism by which a truncated body becomes durable and spreads to the next gateway',
});

export const arIOPeersSkippedLeavingTotal = new promClient.Counter({
  name: 'ar_io_peers_skipped_leaving_total',
  help: 'Gateways excluded from the AR.IO peer pool because the registry reports them as leaving the network',
});

export const foregroundCacheReElectionsTotal = new promClient.Counter({
  name: 'foreground_cache_re_elections_total',
  help: 'Requests that were released by a failed leader and went back in with an attempt remaining, promoting one of them to leader instead of every waiter refetching',
});

export const foregroundCacheStalledWritesTotal = new promClient.Counter({
  name: 'foreground_cache_stalled_writes_total',
  help: 'Foreground cache writes whose concurrency permit was reclaimed after the write stopped making progress',
});

//
// Sampling data source metrics
//

export const samplingDecisionTotal = new promClient.Counter({
  name: 'sampling_decision_total',
  help: 'Count of sampling decisions by source and outcome',
  labelNames: ['source', 'decision'] as const,
});

export const samplingRequestTotal = new promClient.Counter({
  name: 'sampling_request_total',
  help: 'Count of sampled requests by source and status',
  labelNames: ['source', 'status'] as const,
});

export const samplingLatencyMs = new promClient.Histogram({
  name: 'sampling_latency_ms',
  help: 'Latency of sampled requests in milliseconds',
  labelNames: ['source', 'status'] as const,
  buckets: [50, 100, 250, 500, 1000, 2500, 5000, 10000],
});

//
// Envoy EDS peer discovery metrics
//

export const envoyEdsPeersDiscovered = new promClient.Gauge({
  name: 'envoy_eds_peers_discovered',
  help: 'Number of IPs found via DNS resolution',
});

export const envoyEdsPeersHealthy = new promClient.Gauge({
  name: 'envoy_eds_peers_healthy',
  help: 'Number of peers responding to /info',
});

export const envoyEdsPeersFull = new promClient.Gauge({
  name: 'envoy_eds_peers_full',
  help: 'Number of peers classified as full nodes',
});

export const envoyEdsPeersPartial = new promClient.Gauge({
  name: 'envoy_eds_peers_partial',
  help: 'Number of peers classified as partial nodes',
});

export const envoyEdsPeersExcluded = new promClient.Gauge({
  name: 'envoy_eds_peers_excluded',
  help: 'Number of peers excluded due to height outliers',
});

export const envoyEdsReferenceHeight = new promClient.Gauge({
  name: 'envoy_eds_reference_height',
  help: 'Computed reference height for peer classification',
});

export const envoyEdsHealthCheckCyclesTotal = new promClient.Counter({
  name: 'envoy_eds_health_check_cycles_total',
  help: 'Total number of completed health check cycles',
});

export const envoyEdsHealthCheckErrorsTotal = new promClient.Counter({
  name: 'envoy_eds_health_check_errors_total',
  help: 'Total number of failed /info requests',
});

export const envoyEdsFileWritesTotal = new promClient.Counter({
  name: 'envoy_eds_file_writes_total',
  help: 'Total number of EDS file writes',
  labelNames: ['cluster'] as const,
});

//
// HTTPSIG response signing
//

export const httpSigResponsesSignedTotal = new promClient.Counter({
  name: 'httpsig_responses_signed_total',
  help: 'Total HTTP responses signed with HTTPSIG',
});

export const httpSigSigningDuration = new promClient.Histogram({
  name: 'httpsig_signing_duration_seconds',
  help: 'Time to sign HTTP responses',
  buckets: [0.00001, 0.00005, 0.0001, 0.0005, 0.001],
});

export const httpSigErrorsTotal = new promClient.Counter({
  name: 'httpsig_errors_total',
  help: 'Total HTTPSIG signing errors',
});

//
// Chunk metadata anchor (offset → tx + data_root via reference peer
// `/chunk/{offset}/data` headers, cross-checked against the chain).
// See src/data/chunk-metadata-anchor-source.ts and ar-io/ar-io-node#681.
//

/**
 * Counter of chunk-metadata-anchor lookup outcomes. The `result` label
 * mirrors the observer's `observer_chunk_metadata_anchor_total` so
 * dashboards stay consistent across the two services.
 *
 * Labels (`result`):
 * - `hit`              — peer headers parsed AND chain cross-check passed
 * - `cache_hit`        — same tx already anchored; offset confirmed in range
 * - `metadata_missing` — peer didn't return required headers
 * - `mismatch`         — chain disagreed with peer; falls through to next source
 * - `error`            — HTTP/network failure; falls through
 */
export const chunkMetadataAnchorTotal = new promClient.Counter({
  name: 'ario_chunk_metadata_anchor_total',
  help: 'Outcomes of chunk-metadata-anchor TxBoundary lookups',
  labelNames: ['result'],
});

/**
 * Counter of retrieval-hint headers emitted on outbound proxy forwards.
 * Together with the inbound hint parsing already in place, this measures
 * how often the network is self-warming — every emit is a chance for the
 * receiving gateway to skip the `bundledIn` traversal it would otherwise
 * perform.
 *
 * Labels (`kind`):
 * - `root_id`     — `X-AR-IO-Root-Transaction-Id` was sent
 * - `path`        — `X-AR-IO-Root-Path` was sent (comma-separated parent chain)
 * - `byte_offset` — no longer emitted: item offset/size hints are not forwarded
 */
export const hintEmittedTotal = new promClient.Counter({
  name: 'ario_hint_emitted_total',
  help: 'Retrieval-hint headers emitted on outbound forwards',
  labelNames: ['kind'],
});

/**
 * Header checks on a data item location (root, item offset and payload offset)
 * taken from stored attributes or a root TX index before bytes are read from
 * it. The payload size is not checked; a header does not record it.
 *
 * Labels:
 * - `source`: `stored_attributes`, `attributes_traversal`, `root_tx_index`,
 *   `root_tx_index_fallback`
 * - `result`:
 *   - `confirmed`: the header at the offset is the requested item and ends at
 *     the recorded payload offset
 *   - `rejected`: not confirmed, so the location was not used. Usually a root
 *     and an offset from different copies of an item that exists in several
 *     bundles (ar-io/ar-io-node#937), but also a header that could not be read
 */
export const dataItemLocationCheckTotal = new promClient.Counter({
  name: 'data_item_location_check_total',
  help: 'Header checks on stored or indexed data item locations before serving from them. On result="rejected", reason says why: header_unreadable (no header could be parsed there: the read failed, e.g. an upstream failure or a root that is a bundled data item rather than an L1 transaction, or the bytes are not a header), id_mismatch (the header belongs to another item) or offset_mismatch (the header does not end at the recorded payload offset, or the location is malformed). id_mismatch and offset_mismatch are locations that would have served wrong bytes. Sources ending in _rebased are locations recovered by adding the payload offset of a recorded root that turned out to be a bundled data item.',
  labelNames: ['source', 'result', 'reason'] as const,
});

/**
 * Outcomes of verifying a data item's signature over a payload located from an
 * offset and size nothing else vouches for.
 *
 * Labels:
 * - `source`: where the offset and size came from (`direct_offset_hint`,
 *   `root_tx_index`)
 * - `result`:
 *   - `verified`: the payload matched the signature and was released in full
 *   - `invalid_signature`, `size_mismatch`: the payload was rejected before its
 *     final bytes were released and nothing was cached or persisted
 *   - `unsupported_signature_type`: no verifier for the item's signature type,
 *     so the offset was not used
 *   - `skipped_range`: a range request, which cannot be verified end to end
 *   - `skipped_rejected`: the same offset and size were rejected recently
 */
export const dataItemSignatureVerificationTotal = new promClient.Counter({
  name: 'data_item_signature_verification_total',
  help: 'Outcomes of verifying data item signatures over payloads located from unverified offsets and sizes',
  labelNames: ['source', 'result'] as const,
});

/**
 * Time to finalize a payload's deep hash and check its signature, once the
 * payload has streamed. The incremental hashing done while bytes stream is not
 * included.
 */
export const dataItemSignatureVerificationDurationSeconds =
  new promClient.Histogram({
    name: 'data_item_signature_verification_duration_seconds',
    help: 'Time to finalize the deep hash and check a data item signature after its payload has streamed',
    labelNames: ['source', 'signature_type'] as const,
    buckets: [0.0001, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1],
  });

/**
 * Counter of Content-Digest emission outcomes on data and chunk
 * responses. Helps tune `HTTPSIG_BODY_DIGEST_BUFFER_MAX_BYTES` from
 * real traffic.
 *
 * Labels:
 * - `source`: `cache_hit` | `computed_buffered` | `skipped_size_unknown`
 *   | `skipped_too_large` | `skipped_disabled` | `overran_threshold`
 *   | `short_read`
 * - `path`: `data` | `chunk` — separates the two routes so chunks
 *   (always small, always hashable) can be observed independently of
 *   data responses.
 */
export const httpSigContentDigestTotal = new promClient.Counter({
  name: 'httpsig_content_digest_total',
  help: 'Content-Digest emission outcomes on data and chunk responses',
  labelNames: ['source', 'path'],
});

// String-union types for the `httpSigContentDigestTotal` labels. The
// underlying prom-client Counter accepts arbitrary strings, so use the
// `incHttpSigContentDigest` wrapper below for compile-time typo safety
// — direct `.inc({ source: 'whatever' })` calls bypass the check.
export type HttpSigDigestSource =
  | 'cache_hit'
  | 'computed_buffered'
  | 'skipped_disabled'
  | 'skipped_size_unknown'
  | 'skipped_too_large'
  | 'overran_threshold'
  | 'short_read';
export type HttpSigDigestPath = 'data' | 'chunk';

export function incHttpSigContentDigest(labels: {
  source: HttpSigDigestSource;
  path: HttpSigDigestPath;
}): void {
  httpSigContentDigestTotal.inc(labels);
}

/**
 * Gauge of aggregate bytes currently held in memory by buffered-digest
 * in-flight computations. Each in-flight buffered request contributes
 * up to `HTTPSIG_BODY_DIGEST_BUFFER_MAX_BYTES`. Watch this to detect
 * concurrency-driven memory pressure on the digest path.
 */
export const httpSigBufferedBytesInflight = new promClient.Gauge({
  name: 'httpsig_buffered_bytes_inflight',
  help: 'Aggregate bytes held in memory by buffered-digest in-flight reads',
});

export const httpSigInitFailedTotal = new promClient.Counter({
  name: 'httpsig_init_failed_total',
  help: 'HTTPSIG signing initialization failed at startup; signing is disabled',
});

//
// Optimistic L1 transaction indexing (corner C)
//

/**
 * Count of L1 transactions submitted to the optimistic-tx admin ingest
 * endpoint (`POST /ar-io/admin/queue-optimistic-tx`). `result`:
 *   - `indexed`  — authenticated and inserted into `new_transactions`
 *                  (height NULL = pending until mined)
 *   - `invalid`  — rejected; the tx signature/id did not verify
 *   - `disabled` — rejected; `OPTIMISTIC_TX_INDEXING_ENABLED` is false
 */
export const optimisticTxIngestedCounter = new promClient.Counter({
  name: 'optimistic_tx_ingested_total',
  help: 'Count of L1 txs submitted to the optimistic-tx ingest endpoint by result',
  labelNames: ['result'],
});

/**
 * Count of times the data-verification worker WITHHELD a verified=1 stamp
 * because the root transaction is not yet mined (`height IS NULL`) — i.e. an
 * optimistically-indexed tx with no on-chain block yet. This is the serving
 * guard firing: proof the gateway never marks data `verified` for a tx with no
 * block. Scoped to unmined data, so normal mined data is unaffected. A
 * steadily-draining value is healthy (optimistic txs awaiting their block); a
 * persistently high / non-draining value indicates optimistic txs that never
 * mined. Also the magnitude signal for the LIMIT-1000 batch-occupancy residual
 * (see data-verification.ts): measure this on a busy gateway before gating the
 * verification SELECT on mined-status.
 */
export const optimisticTxVerificationBlockedCounter = new promClient.Counter({
  name: 'optimistic_tx_verification_blocked_total',
  help: 'Count of verification attempts withheld because the root tx is not yet mined (optimistic / NULL height)',
});

//
// Manifest path resolution
//

/**
 * Count of manifest path resolutions, split by `source` — `index` (served from
 * the persistent/cached index without parsing the body) vs `data` (on-demand
 * body parse) — and by how the path resolved (`resolution_type`:
 * path / index / fallback / unresolved). The index-vs-data ratio is the
 * effectiveness signal for the resolution index and cache.
 */
export const manifestResolutionsTotal = new promClient.Counter({
  name: 'manifest_resolutions_total',
  help: 'Manifest path resolutions, by source (index vs on-demand data parse) and resolution type',
  labelNames: ['source', 'resolution_type'] as const,
});

/**
 * Count of manifest root/index requests that resolved to nothing. A rising
 * value points at malformed manifests (e.g. an `index.path` with no matching
 * `paths` entry and no fallback) being served from the gateway.
 */
export const manifestUnresolvedRootTotal = new promClient.Counter({
  name: 'manifest_unresolved_root_total',
  help: 'Manifest root/index requests that resolved to nothing (likely a malformed manifest)',
});

/**
 * Manifest path resolution latency, by `source`. `data` resolutions parse the
 * (potentially large) manifest body; `index` resolutions are a bounded lookup.
 */
export const manifestResolutionDurationSeconds = new promClient.Histogram({
  name: 'manifest_resolution_duration_seconds',
  help: 'Manifest path resolution latency, by source',
  labelNames: ['source'] as const,
  buckets: [0.0005, 0.001, 0.005, 0.025, 0.1, 0.5, 2],
});

/**
 * Runs of the L1 band import worker (`L1_BAND_IMPORT_ENABLED`), which fills
 * the history beneath this gateway from installed `parquet-l1` bands, by
 * result: `filled` wrote at least one range, `idle` found nothing to write,
 * `failed` stopped on an error (the next run carries on from the ledger).
 */
export const l1BandImportRunsTotal = new promClient.Counter({
  name: 'l1_band_import_runs_total',
  help: 'L1 band import worker runs, by result (filled, idle, failed, deferred: a refused fill waiting for its bands to change, unreadable: the sample could not be read, tried again next interval)',
  labelNames: ['result'] as const,
});

/** Rows the L1 band import worker has written into core.db. */
export const l1BandImportRowsTotal = new promClient.Counter({
  name: 'l1_band_import_rows_total',
  help: 'Rows the L1 band import worker has written into core.db',
});

/**
 * Heights beneath what this gateway indexes itself that it lacks and no
 * installed band holds yet, as of the last run. Falls to 0 once the bands
 * are installed and filled; a band still downloading, or the heights
 * between the newest band and where the gateway began, keep it above 0
 * until the publisher's next tip band covers them.
 */
export const l1BandImportUncoveredHeights = new promClient.Gauge({
  name: 'l1_band_import_uncovered_heights',
  help: 'Heights below the gateway that it lacks and no installed L1 band holds yet',
});

/** Runs of the L2 band import worker, by result. */
export const l2BandImportRunsTotal = new promClient.Counter({
  name: 'l2_band_import_runs_total',
  help: 'L2 band import worker runs, by result (queued: jobs written for clickhouse-auto-import, idle, failed, deferred: a refused import waiting for its bands to change, unreadable: the on-chain sample could not be read)',
  labelNames: ['result'] as const,
});

/** Data item rows the L2 band import worker has queued for ClickHouse. */
export const l2BandImportRowsTotal = new promClient.Counter({
  name: 'l2_band_import_rows_total',
  help: 'Data item rows the L2 band import worker has queued for ClickHouse',
});

/**
 * Items an L2 band places differently from the row ClickHouse already holds
 * for them (another root, parent, owner, size or location). The gateway's
 * row is kept; the count says how often a publisher and this gateway disagree.
 */
export const l2BandImportConflictsTotal = new promClient.Counter({
  name: 'l2_band_import_conflicts_total',
  help: 'Items an L2 band places differently from the row ClickHouse already holds (the held row is kept)',
});

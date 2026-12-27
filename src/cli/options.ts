/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Every `ar-io-node` option, in one registry composed into per-command lists,
 * as the `ar.io` CLI does (`@ar.io/sdk`, `src/cli/options.ts`).
 */
import type { CommanderOption } from './types.js';

export const optionMap = {
  debug: {
    alias: '--debug',
    description: 'Print stack traces on errors',
  },
  input: {
    alias: '--input <path>',
    description:
      'CSV of records: data_item_id,root_tx_id,path,root_data_item_offset,root_data_offset,data_item_size,height ("-" reads stdin). path must be empty. Required',
  },
  skipHeader: {
    alias: '--skip-header',
    description: 'Skip the first line of the CSV',
  },
  publisher: {
    alias: '--publisher <wallet>',
    description:
      "The publishing gateway's registered wallet, which makes band ids unique to it. Required",
  },
  kind: {
    alias: '--kind <kind>',
    description:
      'Band kind, e.g. d (delta), r (recent) or h (history). Required',
  },
  heightRange: {
    alias: '--height-range <from,to>',
    description:
      'Block heights the band covers, e.g. 2010500,tip ("tip" for a band that follows the tip). Required',
  },
  supersedes: {
    alias: '--supersedes <ids>',
    description: 'Comma-separated ids of the bands this one replaces',
  },
  metadata: {
    alias: '--metadata <json>',
    description: 'A JSON object of extra band metadata',
  },
  publishDir: {
    alias: '--publish-dir <path>',
    description: 'Where the band is published, one directory per band',
    default: 'data/indexes/published/root-tx-index',
  },
  workDir: {
    alias: '--work-dir <path>',
    description:
      'Scratch space for the build, on the same filesystem as --publish-dir',
    default: 'data/indexes/export',
  },
  gatewayUrl: {
    alias: '--gateway-url <url>',
    description:
      'Gateway the header check range-reads root transactions from: one that holds them, e.g. https://turbo-gateway.com, or http://core:4000 for roots this gateway has',
  },
  readTimeout: {
    alias: '--read-timeout <ms>',
    description:
      'How long each read from a source may take, in milliseconds (default 30000)',
  },
  skipHeaderCheck: {
    alias: '--skip-header-check',
    description:
      'Publish without checking sampled headers against their root transactions',
  },
  sampleSize: {
    alias: '--sample-size <n>',
    description: 'Entries the header check samples (default 150)',
  },
  dryRun: {
    alias: '--dry-run',
    description: 'Build and check the band but publish nothing',
  },
  bandDir: {
    alias: '--band-dir <path>',
    description: 'A built or installed band directory. Required',
  },
  source: {
    alias: '--source <json>',
    description:
      'One record source as an INDEX_EXPORT_SOURCES entry, e.g. {"type":"clickhouse"}, {"type":"sqlite"} or {"type":"csv","path":"data/indexes/overlay/bundler"}. Default: this gateway\'s ClickHouse if CLICKHOUSE_URL is set, else its SQLite',
  },
  from: {
    alias: '--from <height>',
    description: 'Lowest block height to export. Required',
  },
  to: {
    alias: '--to <height>',
    description: 'Highest block height to export. Required',
  },
  fromHeight: {
    alias: '--from <height>',
    description: 'Lowest block height to check. Defaults to the lowest held',
  },
  toHeight: {
    alias: '--to <height>',
    description: 'Highest block height to check. Defaults to the highest held',
  },
  verifyBandsDir: {
    alias: '--bands-dir <path>',
    description:
      'Check a directory of bands instead of a core.db: no gateway and no database, which is how a consumer verifies them before installing',
  },
  skipTxRoot: {
    alias: '--skip-tx-root',
    description:
      'Leave out the tx_root recomputation, the one check that reads every transaction. Everything else is seconds; this is minutes over a whole chain',
  },
  skipLookups: {
    alias: '--skip-lookups',
    description:
      "With --bands-dir, leave out the check of each band's lookup files against its tables and its band.json",
  },
  dataFrom: {
    alias: '--data-from <url>',
    description:
      'An Arweave node or gateway to fetch transaction data from. Required, and it need not be trusted: wrong data can only cause a false alarm, never a false pass',
  },
  sample: {
    alias: '--sample <n>',
    description:
      'How many blocks to audit (default 100). The full set is about 111 GB, so this samples',
  },
  anchorFrom: {
    alias: '--anchor-from <urls>',
    description:
      "Comma-separated Arweave nodes or gateways serving /block/height/N, /block/hash/H and /tx/{id}: the top block is fetched from every one, each header's hash recomputed from its fields, and compared with the index; the samples are fetched from them in turn. Names that resolve to a shared address count as one machine. Without it the run is not anchored and fails unless --allow-unanchored",
  },
  anchorMin: {
    alias: '--anchor-min <n>',
    description:
      'How many distinct machines must serve the anchor block, all with the same recomputed hash (default 2)',
  },
  allowUnanchored: {
    alias: '--allow-unanchored',
    description:
      'Pass without binding the index to the chain (no --anchor-from, or an anchor that did not bind): the result shows only that the index agrees with itself, and says so',
  },
  allowUnbound: {
    alias: '--allow-unbound',
    description:
      "Pass with pre-2.0 blocks that nothing binds: their hashes cannot be recomputed, and no witnessed 2.0 seed fold (an l1-4 band's witness_fork_2_0) reaches a value the chain fixes for them (every one with --core-db or an l1-3 band). Listed in unbound.pre20 either way",
  },
  allowUnverifiedFormat1: {
    alias: '--allow-unverified-format1',
    description:
      'Pass with blocks whose tx_root could not be recomputed because they hold a format-1 transaction with data whose v1 data root no witness gives (every one with --core-db or an l1-3 band). Listed in unbound.txRootFormat1 either way',
  },
  allowIncomplete: {
    alias: '--allow-incomplete',
    description:
      "Pass with blocks the index holds only part of: a transaction a link names, or an owner's key, missing (an exporter publishes a tip band like this). Listed in unbound.incomplete either way",
  },
  allowUnsampled: {
    alias: '--allow-unsampled',
    description:
      'Import: write with no sample of headers and signatures (no --anchor-from, or every --sample-* 0): transaction ids, their order and every transaction field are then unchecked against the chain. Both: accept --sample-format1 0 over format-1 transactions with data from the 2.0 fork, whose format nothing else checks',
  },
  sampleFormat1: {
    alias: '--sample-format1 <n>',
    description:
      'Format-1 transactions with data drawn per band from the 2.0 fork, checked against the chain (default 200; 0 to skip): what catches a format-2 transaction relabelled format 1, which a witnessed root does not. Needs --anchor-from',
  },
  sampleBlocks: {
    alias: '--sample-blocks <n>',
    description:
      "Blocks drawn uniformly whose headers are fetched (by the index's own hash), recomputed and compared field by field and by transaction order (default 1000; 0 to skip). Needs --anchor-from",
  },
  sampleTxs: {
    alias: '--sample-txs <n>',
    description:
      "Transactions drawn uniformly per band (per 100,000 heights of a core.db) whose signatures are fetched and verified over the index's fields (default 1000; 0 to skip). Needs --anchor-from",
  },
  sampleSeed: {
    alias: '--seed <n>',
    description:
      'Seeds the samples, to repeat a run (the result reports the seed it drew when none is given)',
  },
  sampleConcurrency: {
    alias: '--concurrency <n>',
    description: 'Sample fetches in flight at once (default 8)',
  },
  spillReserveGb: {
    alias: '--spill-reserve-gb <n>',
    description:
      'Space a run always leaves free under its spill directory, in GB (default 100). Lower it knowingly on a small disk',
  },
  arweaveNodes: {
    alias: '--arweave-nodes <urls>',
    description:
      "Read root transactions from these Arweave nodes (comma-separated, or 'default' for the tip and data nodes), proving every byte against the chain: the root's signature binds its data_root, and every chunk's proof is checked. Exclusive with --gateway-url",
  },
  l2BandsDir: {
    alias: '--bands-dir <path>',
    description:
      'A directory of parquet-l2 bands of one index, as the index-swarm sidecar installs them (data/indexes/installed/<index>) or index-export publishes them (data/indexes/published/<index>). Required',
  },
  verifyPublisher: {
    alias: '--publisher <wallet>',
    description:
      "The publishing gateway's registered wallet: band ids are then checked whole, its tag included",
  },
  onchain: {
    alias: '--onchain <n>',
    description:
      'Items per band whose headers are read at their recorded locations and checked against their ids (default 20; 0 leaves the check out). Read from Arweave nodes unless --gateway-url is given',
  },
  l2GatewayUrl: {
    alias: '--gateway-url <url>',
    description:
      'For --onchain, read root transactions through this gateway instead of Arweave nodes: faster, but the gateway is trusted. Exclusive with --arweave-nodes',
  },
  onchainSeed: {
    alias: '--seed <n>',
    description:
      "Seeds --onchain's sample, to repeat a run (the result reports the seed it drew when none is given)",
  },
  duckdbThreads: {
    alias: '--duckdb-threads <n>',
    description:
      "DuckDB's threads per database, 1 to 64 (default 1). More can be faster, but DuckDB 1.4, the newest the Node binding has, can crash (SIGSEGV) merging a large aggregate that spilled while running on more than one (duckdb/duckdb#23757). The result is the same at any value",
  },
  spillMax: {
    alias: '--spill-max <size>',
    description:
      'The most the lookup check may spill to the temp directory, as a DuckDB size (default 128GB); the 69-million-item h1.8M band of ardrive-l2 needs about 65GB',
  },
  l2Publication: {
    alias: '--publication <path|url>',
    description:
      "The publisher's signed index publication (a file, such as data/indexes/published/publication.json, or a URL, such as https://<gateway>/ar-io/indexes): every band must be listed in it and every file must have the size and SHA-256 it signs. Needs --publisher-key or --registry-url. Without it the bands are checked only for internal consistency (publisherBound: false)",
  },
  l2PublisherKey: {
    alias: '--publisher-key <address>',
    description:
      "The key --publication must be signed with: the publisher's registered observer address (base58), as its gateway record shows it",
  },
  l2RegistryUrl: {
    alias: '--registry-url <url>',
    description:
      "Read --publication's key from this gateway's view of the registry (its /ar-io/peers), as the index-swarm sidecar does: e.g. http://core:4000. That gateway is trusted for the key",
  },
  l2Index: {
    alias: '--index <name>',
    description:
      'The index to bind to in --publication, when it lists more than one index of the kind checked',
  },
  l1BandsDir: {
    alias: '--l1-bands-dir <path>',
    description:
      "A directory of parquet-l1 bands to find every root transaction in, at the height and index its items give (check 'mined'); every band must be covered. Without it, data/indexes/installed/parquet-l1, then data/indexes/published/parquet-l1, are used where they exist and cover a band; 'none' uses none. The L1 index must itself be verified (index-l1-verify) for this to trust nothing",
  },
  allowAgreement: {
    alias: '--allow-agreement',
    description:
      "Accept a root whose signature arweave-js won't verify when two other machines serve the same signed header (default: such a root is an error)",
  },
  allowUnlocated: {
    alias: '--allow-unlocated',
    description:
      'Pass a band whose items all have no locations (as its band.json declares), so nothing of it can be read on chain (default: such a band fails the located and onchain checks)',
  },
  maxUnchecked: {
    alias: '--max-unchecked <n>',
    description:
      'Drawn on-chain entries per band (fewer than --onchain) that may be left unchecked (nodes busy, data unseeded, a root no node locates) and the band still pass (default 0). Past it, a band with none wrong is inconclusive: ok false, listed in onchain.inconclusiveBands. Every drawn entry counts: none is replaced by another draw',
  },
  maxUnlocatedShare: {
    alias: '--max-unlocated-share <fraction>',
    description:
      "The largest share of a band's items that may be unlocated, so not checkable on chain (default 0.001); a band's unlocated items must also be exactly the ones its band.json declares",
  },
  allowExpired: {
    alias: '--allow-expired',
    description:
      'Bind to a --publication past its expiresAt (default: refused)',
  },
  bandDeadline: {
    alias: '--band-deadline <seconds>',
    description:
      "How long one band's on-chain reads may take (default 1200); items not read by then are unchecked, so the band is inconclusive unless --max-unchecked allows them",
  },
  l2Concurrency: {
    alias: '--concurrency <n>',
    description:
      'How many DuckDB databases check side by side, --duckdb-threads threads (one unless asked) and 2GB of memory each: bands, and the tables and lookups of a band, are read on them at once, sharing the spill cap (default: a quarter of the CPUs, at most 4, at least 1). At most 16, and at most UV_THREADPOOL_SIZE less 2: each database holds a libuv thread while it reads, and DNS and file reads need the rest (tools/ar-io-node sets UV_THREADPOOL_SIZE=16). The result is the same at any value',
  },
  l2SkipLookups: {
    alias: '--skip-lookups',
    description:
      "Leave out the check of each band's lookup files against its tables, the slowest check on large bands",
  },
  bandsDir: {
    alias: '--bands-dir <path>',
    description:
      'A directory of parquet-l1 bands, as the index-swarm sidecar installs them (data/indexes/installed/parquet-l1). Required',
  },
  coreDb: {
    alias: '--core-db <path>',
    description:
      "The gateway's core.db. Required. Without --fill, the gateway must be stopped and must not have run on it",
  },
  coreDbReadOnly: {
    alias: '--core-db <path>',
    description:
      "The gateway's core.db. Opened read-only, so it can stay up. Required",
  },
  importFrom: {
    alias: '--from <height>',
    description:
      'Start here instead of continuing above what core.db holds. How a gateway that began mid-chain fills in the history beneath it',
  },
  importTo: {
    alias: '--to <height>',
    description:
      'Stop after the band covering this height, so a backfill need not redo what is already held',
  },
  cacheMib: {
    alias: '--cache-mib <n>',
    description:
      'SQLite page cache for the import, in MiB (default 1024). The biggest lever on a long bootstrap: too small and every insert becomes random I/O as the indexes grow',
  },
  maxBands: {
    alias: '--max-bands <n>',
    description: 'Import at most this many bands, then stop',
  },
  fill: {
    alias: '--fill',
    description:
      'Fill only the heights core.db is missing beneath what the gateway indexes itself, while the gateway runs. Short transactions with a pause after each, so the gateway keeps writing',
  },
  force: {
    alias: '--force',
    description: 'Replace --output if it exists',
  },
  output: {
    alias: '--output <path>',
    description:
      'Where to write the records, as CSV with a header line (read it with index-band-build --skip-header). Required',
  },
  bundlesDb: {
    alias: '--bundles-db <path>',
    description:
      "The bundle indexer's bundles.db, opened read-only (default data/sqlite/bundles.db)",
  },
  censusFrom: {
    alias: '--from <height>',
    description:
      'Lowest root transaction height to check. Short roots with no L1 row in ClickHouse are reported only without --from and --to',
  },
  censusTo: {
    alias: '--to <height>',
    description:
      'Highest root transaction height to check (default: the top ClickHouse holds)',
  },
  censusRoots: {
    alias: '--roots <path>',
    description:
      'Check only these root transactions, one id per line or the first column of a TSV ("-" reads stdin). Every one is checked item by item, so this also verifies re-queued bundles',
  },
  censusOutput: {
    alias: '--output <path>',
    description:
      'Write each short root as a TSV line (root, height, expected, held_under_root, listed, here, elsewhere, expired, missing, class); the roots of class missing are the ones to re-queue',
  },
  repairFrom: {
    alias: '--from <height>',
    description: 'Lowest height to repair (required)',
  },
  repairTo: {
    alias: '--to <height>',
    description: 'Highest height to repair (required)',
  },
  repairApply: {
    alias: '--apply',
    description:
      'Write the repair. Without it the command only counts what it would rewrite',
    default: false,
  },
  repairOptimize: {
    alias: '--optimize',
    description:
      'With --apply, merge each touched partition (OPTIMIZE ... FINAL) afterwards, so readers without FINAL stop seeing the old rows',
    default: false,
  },
  repairMaxRowsPerWindow: {
    alias: '--max-rows-per-window <rows>',
    description:
      'Refuse to write a 1,000-block window that would rewrite more rows than this (default 200000)',
  },
  bucket: {
    alias: '--bucket <blocks>',
    description: 'Height bucket for missingByHeight (default 100000)',
  },
  l2ImportTarget: {
    alias: '--target <target>',
    description:
      "Where to import: 'clickhouse' writes a job for clickhouse-auto-import to load into this gateway's ClickHouse. Required ('sqlite' is not built yet)",
  },
  l2ImportBundlesDb: {
    alias: '--bundles-db <path>',
    description:
      'The bundles.db holding the import ledger (parquet_l2_imports), written beside the running gateway (default data/sqlite/bundles.db)',
  },
  l2ImportCoreDb: {
    alias: '--core-db <path>',
    description:
      "The gateway's core.db, read-only: the block of every height an item is written at comes from here (default data/sqlite/core.db)",
  },
  l2ImportJobsDir: {
    alias: '--jobs-dir <path>',
    description:
      'Where jobs are queued for clickhouse-auto-import (queue/), and where it moves them when loaded (done/) or given up (failed/). Must be mounted in both containers (default data/etl/staging/l2-import)',
  },
  l2ImportTmpDir: {
    alias: '--tmp-dir <path>',
    description:
      "Where DuckDB spills and jobs are written before they are queued (default data/tmp, the gateway's temp volume, never the container's own disk)",
  },
  l2ImportMaxBands: {
    alias: '--max-bands <n>',
    description:
      'Write jobs for at most this many bands, newest first (default: as many as the queue has room for)',
  },
  l2ImportMaxQueued: {
    alias: '--max-queued <n>',
    description:
      'Write no job while this many wait in the queue (default 2), so jobs never pile up faster than clickhouse-auto-import loads them',
  },
  l2ImportForget: {
    alias: '--forget <band-id>',
    description:
      'Remove from ClickHouse the rows an import of this band wrote (its loaded job lists them), and forget the band in the ledger. A later run imports it again unless it is removed from the bands directory',
  },
  backfillFrom: {
    alias: '--from <height>',
    description:
      'Lowest root transaction height to backfill. Required, unless --ids-file is given',
  },
  backfillTo: {
    alias: '--to <height>',
    description:
      'Highest root transaction height to backfill. Required, unless --ids-file is given',
  },
  backfillCoreDb: {
    alias: '--core-db <path>',
    description:
      "The gateway's core.db, opened read-only (default data/sqlite/core.db)",
  },
  backfillGatewayUrl: {
    alias: '--gateway-url <url>',
    description:
      'The gateway to queue on, read its unbundle filter and metrics from (default http://core:4000). Its admin key comes from ADMIN_API_KEY',
  },
  backfillDryRun: {
    alias: '--dry-run',
    description: 'Select and count, per bucket, but queue nothing',
  },
  backfillFilter: {
    alias: '--filter <json>',
    description:
      "An unbundle filter to select with instead of the gateway's (dry run only, e.g. to size a filter change before making it)",
  },
  backfillMaxImporterQueue: {
    alias: '--max-importer-queue <n>',
    description:
      'Wait while the gateway has this many bundles waiting to download (default 50)',
  },
  backfillMaxIndexerQueue: {
    alias: '--max-indexer-queue <n>',
    description:
      "Wait while this many data items wait to be indexed (default 50000). Keep it below the gateway's MAX_DATA_ITEM_QUEUE_SIZE, or downloaded bundles are dropped unparsed",
  },
  backfillBytesPerHour: {
    alias: '--bytes-per-hour <size>',
    description:
      'Queue at most this many bundle bytes in any hour, e.g. 42G (default no limit)',
  },
  backfillQuietWindow: {
    alias: '--quiet-window <HH:MM-HH:MM>',
    description:
      "Queue nothing in this daily UTC window, or 'none' (default 03:30-07:30)",
  },
  backfillNodeMetricsUrl: {
    alias: '--node-metrics-url <url>',
    description:
      "A Prometheus node exporter's /metrics on the gateway's host, for --max-load1, --min-free and --max-disk-busy",
  },
  backfillMaxEventLoopLag: {
    alias: '--max-event-loop-lag <pause-ms:halt-ms>',
    description:
      "Pause and halt limits on the gateway's event loop lag p99 (default 200:1000)",
  },
  backfillMaxLoad1: {
    alias: '--max-load1 <pause:halt>',
    description: 'Pause and halt limits on the host load average, e.g. 20:28',
  },
  backfillMinFree: {
    alias: '--min-free <mountpoint=pause:halt,...>',
    description:
      'Pause and halt floors on free space per mount point, e.g. /data=600G:400G',
  },
  backfillMaxDiskBusy: {
    alias: '--max-disk-busy <device=pause%:halt%,...>',
    description: 'Pause and halt limits on how busy a disk is, e.g. sda=70:90',
  },
  backfillHaltAfter: {
    alias: '--halt-after <seconds>',
    description:
      'Stop once a guard has stayed past its halt limit this long (default 900); until then it pauses',
  },
  backfillPoll: {
    alias: '--poll <seconds>',
    description: 'How often to recheck while paused (default 30)',
  },
  backfillMaxRetries: {
    alias: '--max-retries <n>',
    description:
      'Leave out bundles that have failed this many times (default 2)',
  },
  backfillOwners: {
    alias: '--owners <addresses>',
    description:
      'Only bundles posted by these owner addresses (comma-separated, base64url), on top of the gateway filter; it can only narrow the selection',
  },
  backfillCooldown: {
    alias: '--cooldown-hours <n>',
    description:
      'Leave out bundles queued again within this many hours, so a rerun does not queue what is still in flight (default 6)',
  },
  backfillLimit: {
    alias: '--limit <n>',
    description: 'Stop after queueing this many bundles, e.g. for a pilot',
  },
  backfillIdsFile: {
    alias: '--ids-file <path>',
    description:
      "Instead of --from/--to: the bundles listed in this file (one id per line, or a TSV's first column; '#' starts a comment), nested bundles included. Their owner and tags come from the gateway's GraphQL; an id it does not return is counted as unknown and not queued",
  },
} satisfies Record<string, CommanderOption>;

export const globalOptions: CommanderOption[] = [optionMap.debug];

export const indexBandBuildOptions: CommanderOption[] = [
  optionMap.input,
  optionMap.skipHeader,
  optionMap.publisher,
  optionMap.kind,
  optionMap.heightRange,
  optionMap.supersedes,
  optionMap.metadata,
  optionMap.publishDir,
  optionMap.workDir,
  optionMap.gatewayUrl,
  optionMap.readTimeout,
  optionMap.skipHeaderCheck,
  optionMap.sampleSize,
  optionMap.dryRun,
];

export const indexBandVerifyOptions: CommanderOption[] = [
  optionMap.bandDir,
  optionMap.gatewayUrl,
  optionMap.arweaveNodes,
  optionMap.allowAgreement,
  optionMap.readTimeout,
  optionMap.sampleSize,
];

export const indexL1ImportOptions: CommanderOption[] = [
  optionMap.bandsDir,
  optionMap.coreDb,
  optionMap.fill,
  optionMap.importFrom,
  optionMap.importTo,
  optionMap.maxBands,
  optionMap.cacheMib,
  optionMap.anchorFrom,
  optionMap.anchorMin,
  optionMap.allowUnanchored,
  optionMap.allowUnbound,
  optionMap.allowIncomplete,
  optionMap.allowUnverifiedFormat1,
  optionMap.allowUnsampled,
  optionMap.sampleBlocks,
  optionMap.sampleTxs,
  optionMap.sampleFormat1,
  optionMap.sampleSeed,
  optionMap.sampleConcurrency,
  optionMap.readTimeout,
  optionMap.spillMax,
  optionMap.duckdbThreads,
  optionMap.spillReserveGb,
];

export const indexL1VerifyOptions: CommanderOption[] = [
  optionMap.coreDbReadOnly,
  optionMap.verifyBandsDir,
  optionMap.skipTxRoot,
  optionMap.skipLookups,
  optionMap.spillMax,
  optionMap.duckdbThreads,
  optionMap.spillReserveGb,
  optionMap.fromHeight,
  optionMap.toHeight,
  optionMap.anchorFrom,
  optionMap.anchorMin,
  optionMap.allowUnanchored,
  optionMap.allowUnbound,
  optionMap.allowIncomplete,
  optionMap.allowUnverifiedFormat1,
  optionMap.allowUnsampled,
  optionMap.sampleBlocks,
  optionMap.sampleTxs,
  optionMap.sampleFormat1,
  optionMap.sampleSeed,
  optionMap.sampleConcurrency,
  optionMap.readTimeout,
  optionMap.l2Publication,
  optionMap.l2PublisherKey,
  optionMap.l2RegistryUrl,
  optionMap.l2Index,
  optionMap.allowExpired,
];

export const indexL2VerifyOptions: CommanderOption[] = [
  optionMap.l2BandsDir,
  optionMap.verifyPublisher,
  optionMap.onchain,
  optionMap.arweaveNodes,
  optionMap.l2GatewayUrl,
  optionMap.onchainSeed,
  optionMap.readTimeout,
  optionMap.fromHeight,
  optionMap.toHeight,
  optionMap.l2SkipLookups,
  optionMap.spillMax,
  optionMap.duckdbThreads,
  optionMap.l2Publication,
  optionMap.l2PublisherKey,
  optionMap.l2RegistryUrl,
  optionMap.l2Index,
  optionMap.l1BandsDir,
  optionMap.allowAgreement,
  optionMap.allowUnlocated,
  optionMap.maxUnchecked,
  optionMap.maxUnlocatedShare,
  optionMap.allowExpired,
  optionMap.bandDeadline,
  optionMap.l2Concurrency,
];

export const indexL2ImportOptions: CommanderOption[] = [
  optionMap.l2BandsDir,
  optionMap.l2ImportTarget,
  optionMap.l2ImportBundlesDb,
  optionMap.l2ImportCoreDb,
  optionMap.l2ImportJobsDir,
  optionMap.l2ImportTmpDir,
  optionMap.l2ImportMaxBands,
  optionMap.l2ImportMaxQueued,
  optionMap.l2ImportForget,
  optionMap.onchain,
  optionMap.arweaveNodes,
  optionMap.onchainSeed,
  optionMap.readTimeout,
  optionMap.spillMax,
  optionMap.duckdbThreads,
  optionMap.l2Publication,
  optionMap.l2PublisherKey,
  optionMap.l2RegistryUrl,
  optionMap.l2Index,
  optionMap.l1BandsDir,
  optionMap.allowAgreement,
  optionMap.allowUnlocated,
  optionMap.maxUnchecked,
  optionMap.maxUnlocatedShare,
  optionMap.allowExpired,
  optionMap.bandDeadline,
];

export const indexL1AuditOptions: CommanderOption[] = [
  optionMap.coreDbReadOnly,
  optionMap.dataFrom,
  optionMap.sample,
  optionMap.fromHeight,
  optionMap.toHeight,
];

export const indexBandExportOptions: CommanderOption[] = [
  optionMap.source,
  optionMap.from,
  optionMap.to,
  optionMap.output,
  optionMap.force,
];

export const indexCensusOptions: CommanderOption[] = [
  optionMap.bundlesDb,
  optionMap.censusFrom,
  optionMap.censusTo,
  optionMap.censusRoots,
  optionMap.censusOutput,
  optionMap.force,
  optionMap.bucket,
];

export const clickhouseRepairNestedOffsetsOptions: CommanderOption[] = [
  optionMap.repairFrom,
  optionMap.repairTo,
  optionMap.repairApply,
  optionMap.repairOptimize,
  optionMap.repairMaxRowsPerWindow,
];

export const backfillBundlesOptions: CommanderOption[] = [
  optionMap.backfillFrom,
  optionMap.backfillTo,
  optionMap.bundlesDb,
  optionMap.backfillCoreDb,
  optionMap.backfillGatewayUrl,
  optionMap.backfillDryRun,
  optionMap.backfillFilter,
  optionMap.backfillMaxImporterQueue,
  optionMap.backfillMaxIndexerQueue,
  optionMap.backfillBytesPerHour,
  optionMap.backfillQuietWindow,
  optionMap.backfillNodeMetricsUrl,
  optionMap.backfillMaxEventLoopLag,
  optionMap.backfillMaxLoad1,
  optionMap.backfillMinFree,
  optionMap.backfillMaxDiskBusy,
  optionMap.backfillHaltAfter,
  optionMap.backfillPoll,
  optionMap.backfillMaxRetries,
  optionMap.backfillCooldown,
  optionMap.backfillOwners,
  optionMap.backfillLimit,
  optionMap.backfillIdsFile,
];

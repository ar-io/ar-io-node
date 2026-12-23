/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { Readable, Writable } from 'node:stream';
import { ArNSNameDataWithName } from '@ar.io/sdk';
import { Span } from '@opentelemetry/api';

export interface B64uTag {
  name: string;
  value: string;
}

export interface PartialJsonBlock {
  indep_hash: string;
  height: number;
  nonce: string;
  hash: string;
  previous_block?: string; // undefined for block 0
  timestamp: number;
  diff: string;
  cumulative_diff?: string;
  last_retarget?: string;
  reward_addr: string;
  reward_pool: string;
  block_size: string;
  weave_size: string;
  usd_to_ar_rate?: [string, string];
  scheduled_usd_to_ar_rate?: [string, string];
  hash_list_merkle?: string;
  wallet_list: string;
  tx_root: string;
  tags: B64uTag[];
  txs: string[];
}

export interface PartialJsonTransaction {
  id: string;
  signature: string | null;
  format: number;
  last_tx: string;
  owner: string;
  target: string;
  quantity: string;
  reward: string;
  data_size: string;
  data_root: string;
  tags: B64uTag[];
}

export interface JsonTransactionOffset {
  offset: number;
  size: number;
}

export interface BinaryTag {
  name: Buffer;
  value: Buffer;
}

export interface PartialMsgpackBlock {
  indep_hash: Buffer;
  height: number;
  nonce: Buffer;
  hash: Buffer;
  previous_block?: Buffer; // undefined for block 0
  timestamp: number;
  diff: string;
  cumulative_diff?: string;
  last_retarget?: string;
  reward_addr?: Buffer;
  reward_pool: string;
  block_size: string;
  weave_size: string;
  usd_to_ar_rate?: [string, string];
  scheduled_usd_to_ar_rate?: [string, string];
  hash_list_merkle?: Buffer;
  wallet_list: Buffer;
  tx_root: Buffer;
  tags: BinaryTag[];
  txs: Buffer[];
}

export interface PartialMsgpackTransaction {
  id: Buffer;
  signature: Buffer | null;
  format: number;
  last_tx: Buffer;
  owner: Buffer;
  target: Buffer;
  quantity: string;
  reward: string;
  data_size: string;
  data_root: Buffer;
  tags: BinaryTag[];
}

export interface PartialJsonBlockStore {
  hasHash(hash: string): Promise<boolean>;
  hasHeight(height: number): Promise<boolean>;
  getByHash(hash: string): Promise<PartialJsonBlock | undefined>;
  getByHeight(height: number): Promise<PartialJsonBlock | undefined>;
  delByHash(hash: string): Promise<void>;
  delByHeight(height: number): Promise<void>;
  set(block: PartialJsonBlock, height?: number): Promise<void>;
}

export interface PartialJsonTransactionStore {
  has(txId: string): Promise<boolean>;
  get(txId: string): Promise<PartialJsonTransaction | undefined>;
  set(tx: PartialJsonTransaction): Promise<void>;
  del(txId: string): Promise<void>;
}

export interface DataItemAttributesStore {
  has(key: string): Promise<boolean>;
  get(id: string): Promise<DataItemAttributes | undefined>;
  set(id: string, attributes: DataItemAttributes): Promise<void>;
  del(id: string): Promise<void>;
}

export interface TransactionAttributesStore {
  has(key: string): Promise<boolean>;
  get(id: string): Promise<TransactionAttributes | undefined>;
  set(id: string, attributes: TransactionAttributes): Promise<void>;
  del(id: string): Promise<void>;
}

export interface B64UrlStore {
  has(key: string): Promise<boolean>;
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  del(id: string): Promise<void>;
}

export interface SignatureStore extends B64UrlStore {
  set(id: string, signature: string): Promise<void>;
}

export interface OwnerStore extends B64UrlStore {
  set(id: string, owner: string): Promise<void>;
}

export interface ChunkDataStore {
  has(dataRoot: string, relativeOffset: number): Promise<boolean>;
  get(dataRoot: string, relativeOffset: number): Promise<ChunkData | undefined>;
  getByAbsoluteOffset(absoluteOffset: number): Promise<ChunkData | undefined>;
  set(
    dataRoot: string,
    relativeOffset: number,
    chunkData: ChunkData,
    absoluteOffset?: number,
  ): Promise<void>;
  del(dataRoot: string, relativeOffset: number): Promise<void>;
}

export interface ChunkMetadataStore {
  has(dataRoot: string, relativeOffset: number): Promise<boolean>;
  get(
    dataRoot: string,
    relativeOffset: number,
  ): Promise<ChunkMetadata | undefined>;
  getByAbsoluteOffset(
    absoluteOffset: number,
  ): Promise<ChunkMetadata | undefined>;
  set(chunkMetadata: ChunkMetadata, absoluteOffset?: number): Promise<void>;
  del(dataRoot: string, relativeOffset: number): Promise<void>;
}

type Region = {
  offset: number;
  size: number;
};

export interface ContiguousDataStore {
  has(hash: string): Promise<boolean>;
  get(hash: string, region?: Region): Promise<Readable | undefined>;
  createWriteStream(): Promise<Writable>;
  cleanup(stream: Writable): Promise<void>;
  finalize(stream: Writable, hash: string): Promise<void>;
  delete(hash: string): Promise<void>;
}

export interface ChainSource {
  getBlockByHeight(height: number): Promise<PartialJsonBlock>;
  getTx({
    txId,
    isPendingTx,
  }: {
    txId: string;
    isPendingTx?: boolean;
  }): Promise<PartialJsonTransaction>;
  getTxOffset(
    txId: string,
    signal?: AbortSignal,
  ): Promise<JsonTransactionOffset>;
  getTxField<K extends keyof PartialJsonTransaction>(
    txId: string,
    field: K,
    signal?: AbortSignal,
  ): Promise<PartialJsonTransaction[K]>;
  getBlockAndTxsByHeight(height: number): Promise<{
    block: PartialJsonBlock;
    txs: PartialJsonTransaction[];
    missingTxIds: string[];
  }>;
  getHeight(): Promise<number>;
  getPendingTxIds(): Promise<string[]>;
}

export interface ChainIndex {
  getMaxHeight(): Promise<number>;
  getBlockHashByHeight(height: number): Promise<string | undefined>;
  getMissingTxIds(limit: number): Promise<string[]>;
  resetToHeight(height: number): Promise<void>;
  saveTx(txs: PartialJsonTransaction): Promise<void>;
  saveBlockAndTxs(
    block: PartialJsonBlock,
    txs: PartialJsonTransaction[],
    missingTxIds: string[],
  ): Promise<void>;
}

export interface ChainOffsetIndex {
  getTxIdsMissingOffsets(limit: number): Promise<string[]>;
  saveTxOffset(txId: string, offset: number): Promise<void>;
}

/**
 * Chunk-read geometry of a transaction: the base64url data_root, the END weave
 * offset, and the data size — the same values `/tx/{id}/data_root` and
 * `/tx/{id}/offset` return.
 */
export interface TxGeometry {
  dataRoot: string;
  offset: number;
  size: number;
}

export interface TxGeometrySource {
  getTxGeometry(txId: string): Promise<TxGeometry | undefined>;
}

/**
 * A cached chunk's placement row in chunks.db. Serves as both the chunk
 * metadata index (keyed by data_root + relative_offset) and the optimistic
 * ingest ledger (origin / cached_at / confirmed_at drive GC). BLOB-valued
 * fields (dataRoot, hash, dataPath, txPath) are base64url strings at this
 * boundary and stored as BLOBs in SQLite.
 */
export interface ChunkPlacement {
  dataRoot: string;
  relativeOffset: number;
  dataSize: number;
  chunkSize: number;
  hash: string;
  dataPath: string;
  txPath: string | undefined;
  origin: number;
  cachedAt: number;
  confirmedAt: number | undefined;
}

/** Lightweight chunk-placement reference returned by GC selection queries. */
export interface ChunkPlacementRef {
  dataRoot: string;
  relativeOffset: number;
  chunkSize: number;
}

export interface ChunkPlacementIndex {
  saveChunkPlacement(placement: ChunkPlacement): Promise<void>;
  confirmChunkPlacements(
    dataRoot: string,
    confirmedAt: number,
  ): Promise<number[]>;
  // Reserved for chain-reorg recovery; not yet wired (no clean reorg hook with
  // orphaned data_roots). See the deferral note in system.ts.
  unconfirmChunkPlacements(dataRoot: string): Promise<void>;
  // Prune confirmed-data-root markers older than `cutoff` (unix seconds); keeps
  // the marker table bounded. Returns the number of rows deleted.
  pruneConfirmedDataRoots(cutoff: number): Promise<number>;
  // Current row count of the confirmed_data_roots marker table (observability).
  countConfirmedDataRoots(): Promise<number>;
  selectExpiredUnconfirmedChunkPlacements(params: {
    originIngest: number;
    originIngestAllowlisted: number;
    openCutoff: number;
    allowCutoff: number;
    limit: number;
  }): Promise<ChunkPlacementRef[]>;
  selectOldestPendingChunkPlacements(
    limit: number,
  ): Promise<ChunkPlacementRef[]>;
  // Returns the number of rows deleted (0 if the placement was confirmed
  // between selection and deletion, so the caller can keep its FS bytes).
  deleteChunkPlacement(
    dataRoot: string,
    relativeOffset: number,
  ): Promise<number>;
  getChunkPlacement(
    dataRoot: string,
    relativeOffset: number,
  ): Promise<ChunkPlacement | undefined>;
  sumPendingChunkBytes(): Promise<number>;
}

/**
 * Cleanup index for the contiguous data cache. A dedicated per-blob table so the
 * disk-pressure evictor can query "oldest N in tier T" from the (SSD-backed) DB
 * instead of walking the HDD-backed cache directory tree. Implemented by
 * StandaloneSqliteDatabase; the raw bytes live in the FsDataStore keyed by hash.
 */
export interface ContiguousDataCacheIndex {
  saveContiguousDataCacheEntry(entry: {
    hash: string;
    size: number;
    cachedAt: number;
    tier: number;
  }): Promise<void>;
  // Cache-hit refresh: update last_access and raise the tier (MAX, never demotes)
  // — pass tier 1 for a preferred-ArNS read to promote it, 0 otherwise.
  touchContiguousDataCacheEntry(
    hash: string,
    lastAccess: number,
    tier: number,
  ): Promise<void>;
  // Batch backfill: insert rows only if absent (never clobbers live entries).
  insertContiguousDataCacheEntriesIfAbsent(
    entries: { hash: string; size: number; cachedAt: number; tier: number }[],
  ): Promise<void>;
  sumContiguousDataCacheBytes(): Promise<number>;
  countContiguousDataCacheEntries(): Promise<number>;
  selectContiguousDataCacheEvictionCandidates(
    limit: number,
  ): Promise<{ hash: string; size: number }[]>;
  // Returns the number of rows deleted (0 if already gone).
  deleteContiguousDataCacheEntry(hash: string): Promise<number>;
  // Batch delete: removes many rows in one transaction and returns the hashes
  // that were actually deleted (so the caller unlinks only those).
  deleteContiguousDataCacheEntries(hashes: string[]): Promise<string[]>;
}

/**
 * Eviction index for the chunk data cache (ADR 005). A dedicated per-dataRoot
 * table so the disk-pressure evictor can query "oldest N in tier T" from the DB
 * instead of walking the deeply-sharded chunk cache directory tree. Implemented
 * by StandaloneSqliteDatabase; the raw chunk bytes live on the filesystem under
 * a directory named by the base64url data root -- which is why `dataRoot` is a
 * string here and TEXT in the table.
 *
 * Eviction is all-or-nothing per data root, so every row describes the whole
 * unit that would be reclaimed: accumulated `size`/`chunkCount`, the age floor
 * `lastWrite` (max write time, NOT first write), and `lastAccess` (max read
 * time) for LRU ordering.
 */
export interface ChunkDataCacheIndex {
  // Chunk-write hook: accumulates size/chunkCount for the data root and
  // advances the lastWrite age floor (MAX, never backwards).
  saveChunkDataCacheEntry(entry: {
    dataRoot: string;
    size: number;
    lastWrite: number;
    tier: number;
  }): Promise<void>;
  // Chunk-read hook: refresh lastAccess and raise the tier (MAX, never
  // demotes). Deliberately does NOT touch lastWrite -- a read must not push the
  // age floor forward.
  touchChunkDataCacheEntry(
    dataRoot: string,
    lastAccess: number,
    tier: number,
  ): Promise<void>;
  // Batch backfill: insert rows only if absent (never clobbers live entries).
  insertChunkDataCacheEntriesIfAbsent(
    entries: {
      dataRoot: string;
      size: number;
      chunkCount: number;
      lastWrite: number;
      lastAccess: number;
      tier: number;
    }[],
  ): Promise<void>;
  // Only data roots whose newest chunk write is at or before `maxLastWrite` are
  // returned (the age floor); ordered tier ASC, lastAccess ASC.
  selectChunkDataCacheEvictionCandidates(
    maxLastWrite: number,
    limit: number,
  ): Promise<
    { dataRoot: string; size: number; chunkCount: number; lastWrite: number }[]
  >;
  // Batch delete: removes many rows in one transaction and returns the data
  // roots that were actually deleted (so the caller unlinks only those).
  // maxLastWrite re-applies the age floor at delete time: a data root written
  // to between selection and deletion deletes 0 rows and is not returned, so
  // the caller never unlinks the directory holding that fresh chunk.
  deleteChunkDataCacheEntries(
    dataRoots: string[],
    maxLastWrite: number,
  ): Promise<string[]>;
  sumChunkDataCacheBytes(): Promise<number>;
  countChunkDataCacheEntries(): Promise<number>;
}

/**
 * Transaction boundary information for a given offset.
 * Contains the essential data needed to locate and validate a chunk
 * within a transaction.
 */
export interface TxBoundary {
  /** Transaction ID - may be undefined for tx_path validated results */
  id?: string;
  /** Transaction data root (Merkle root of data chunks) */
  dataRoot: string;
  /** Total size of transaction data in bytes */
  dataSize: number;
  /** Absolute weave offset (end offset of transaction) */
  weaveOffset: number;
  /**
   * Which source in CompositeTxBoundarySource answered, set by that
   * composite. `db` is the only one that resolves without a network call;
   * `anchor` HEADs a peer, `tx_path` fetches an unvalidated chunk from AR.IO
   * peers, and `chain` binary-searches the chain. Callers that need to know
   * whether resolution stayed local read this rather than inferring it.
   */
  source?: 'db' | 'anchor' | 'tx_path' | 'chain';
}

/**
 * Source for looking up transaction boundaries by absolute offset.
 * Implementations may use different strategies: database lookup, tx_path
 * validation, or chain binary search.
 */
export interface TxBoundarySource {
  getTxBoundary(
    absoluteOffset: bigint,
    signal?: AbortSignal,
    requestAttributes?: RequestAttributes,
  ): Promise<TxBoundary | null>;
}

/**
 * Decoded `X-Arweave-Chunk-*` response headers from a peer's
 * `/chunk/{offset}/data` endpoint. Mirrors the headers `ar-io-node`
 * itself emits (see `src/routes/chunk/handlers.ts` /
 * `response-utils.ts`), so peers running the same code surface the
 * same shape.
 *
 * NOTE: this is **untrusted input**. Values must be cross-checked
 * against the chain (`/tx/{id}/offset`, `/tx/{id}`) before they may
 * feed merkle proof validation. See {@link AnchoredChunkMetadata}
 * for the verified shape and `lib/chunk-metadata-anchor.ts` for the
 * cross-check.
 */
export interface ChunkHeaderMetadata {
  txId: string;
  dataRoot: string;
  dataPath: string;
  txPath: string;
  txStartOffset: bigint;
  txDataSize: bigint;
  chunkStartOffset: bigint;
  chunkRelativeStartOffset: bigint;
}

export interface BundleRecord {
  id: string;
  rootTransactionId?: string;
  format: 'ans-102' | 'ans-104';
  unbundleFilter?: string;
  indexFilter?: string;
  dataItemCount?: number;
  matchedDataItemCount?: number;
  duplicatedDataItemCount?: number;
  queuedAt?: number;
  skippedAt?: number;
  unbundledAt?: number;
  fullyIndexedAt?: number;
}

export interface BundleSaveResult {
  unbundleFilterId?: string;
  indexFilterId?: string;
  previousUnbundleFilterId?: string;
  previousIndexFilterId?: string;
  lastFullyIndexedAt?: number;
}

export interface BundleIndex {
  saveBundle(bundle: BundleRecord): Promise<BundleSaveResult>;
  saveBundleRetries(rootTransactionId: string): Promise<void>;
  getFailedBundleIds(limit: number): Promise<string[]>;
  /**
   * Count of bundles awaiting full indexing: `matched_data_item_count > 0`,
   * `last_fully_indexed_at IS NULL`, `last_skipped_at IS NULL`. Drives the
   * `bundle_repair_pending_bundles` gauge.
   */
  getRepairBacklogCount(): Promise<number>;
  /**
   * Count of the full unbundling backlog: every bundle still awaiting
   * unbundling work — `last_fully_indexed_at IS NULL`, `last_skipped_at IS
   * NULL`, and `matched_data_item_count` either NULL or > 0. Unlike
   * `getRepairBacklogCount` this includes bundles never successfully
   * unbundled. Drives the `bundles_unbundling_backlog` gauge.
   */
  getFullRepairBacklogCount(): Promise<number>;
  updateBundlesFullyIndexedAt(): Promise<void>;
  updateBundlesForFilterChange(
    unbundleFilter: string,
    indexFilter: string,
  ): Promise<void>;
  backfillBundles(): Promise<void>;
}

export interface DataItemIndexWriter {
  /**
   * Persist a data item.
   *
   * Set `isOptimistic` to true when the caller has no knowledge of the
   * data item's bundling placement (the "root atom" — parent_id,
   * root_transaction_id, the offset/size pairs, signature_type,
   * root_parent_offset). Optimistic writes never touch the root atom
   * on conflict; they only fill in the always-known fields if the row
   * doesn't yet exist.
   *
   * Leave `isOptimistic` unset (or false) when the caller has the full
   * root atom — e.g., the unbundle path or an on-demand metadata
   * resolver. The implementation atomically upserts the full root atom.
   */
  saveDataItem(item: NormalizedDataItem, isOptimistic?: boolean): Promise<void>;
}

export interface NestedDataIndexWriter {
  saveNestedDataId({
    id,
    parentId,
    dataOffset,
    dataSize,
  }: {
    id: string;
    parentId: string;
    dataOffset: number;
    dataSize: number;
  }): Promise<void>;

  saveNestedDataHash({
    hash,
    parentId,
    dataOffset,
  }: {
    hash: string;
    parentId: string;
    dataOffset: number;
  }): Promise<void>;
}

export interface NormalizedBundleDataItem {
  anchor: string;
  content_encoding?: string;
  content_type?: string;
  data_hash: string | null;
  data_offset: number;
  data_size: number;
  filter?: string;
  id: string;
  index: number;
  offset: number;
  owner: string;
  owner_address: string;
  owner_offset: number;
  owner_size: number;
  parent_id: string;
  parent_index: number;
  root_parent_offset: number;
  root_tx_id: string;
  signature: string | null;
  signature_offset: number;
  signature_size: number;
  signature_type: number;
  size: number;
  tags: B64uTag[];
  target: string;
}

export interface NormalizedOptimisticDataItem {
  anchor: string;
  content_encoding?: string;
  content_type?: string;
  data_hash: null;
  data_offset: null;
  data_size: number;
  filter?: string;
  id: string;
  index: null;
  offset: null;
  owner: string;
  owner_address: string;
  owner_offset: null;
  owner_size: null;
  parent_id: null;
  parent_index: null;
  root_parent_offset: null;
  root_tx_id: null;
  signature: string | null;
  signature_offset: null;
  signature_size: null;
  signature_type: null;
  size: null;
  tags: B64uTag[];
  target: string;
}

type NormalizedDataItem =
  | NormalizedBundleDataItem
  | NormalizedOptimisticDataItem;

interface GqlPageInfo {
  hasNextPage: boolean;
}

interface GqlTransaction {
  id: string;
  anchor: string | null;
  signature: string | null;
  signatureType: number | null;
  signatureSize: string | null;
  signatureOffset: string | null;
  recipient: string | null;
  ownerAddress: string;
  ownerKey: string | null;
  ownerSize: string | null;
  ownerOffset: string | null;
  fee: string;
  quantity: string;
  dataSize: string;
  contentType: string | null;
  blockIndepHash: string | null;
  blockTimestamp: number | null;
  height: number | null;
  blockPreviousBlock: string | null;
  parentId: string | null;
  blockTransactionIndex: number;
  dataItemId: string | null;
  tags: { name: any; value: any }[];
  indexedAt: number;
  isDataItem: boolean;
}

interface GqlTransactionEdge {
  cursor: string;
  node: GqlTransaction;
}

export interface GqlWarning {
  code: string;
  message: string;
  source?: string;
}

interface GqlTransactionsResult {
  pageInfo: GqlPageInfo;
  edges: GqlTransactionEdge[];
  warnings?: GqlWarning[];
}

interface GqlBlock {
  id: string;
  timestamp: number;
  height: number;
  previous: string;
}

interface GqlBlockEdge {
  cursor: string;
  node: GqlBlock;
}

interface GqlBlocksResult {
  pageInfo: GqlPageInfo;
  edges: GqlBlockEdge[];
  warnings?: GqlWarning[];
}

export interface RequestAttributes {
  /** Number of hops this request has made through AR.IO gateways */
  hops: number;
  /** ArNS name being accessed (e.g., 'subdomain' in subdomain.example.arweave.dev) */
  arnsName?: string;
  /** ArNS base name being accessed (e.g., 'example' in subdomain.example.arweave.dev) */
  arnsBasename?: string;
  /** ArNS record being accessed */
  arnsRecord?: string;
  /** Origin gateway that initiated this request (from X-AR-IO-Origin header) */
  origin?: string;
  /** Release version of the origin node */
  originNodeRelease?: string;
  /** Legacy single client IP for backwards compatibility */
  clientIp?: string;
  /** Complete list of client IPs from X-Forwarded-For and socket.remoteAddress */
  clientIps: string[];
  /** When true, remote data sources (AR.IO peers, trusted gateways) should be
   * skipped to prevent request loops from compute-origin callers like HyperBEAM. */
  skipRemoteForwarding?: boolean;
  /**
   * When true, answer using only what this gateway can reach without asking
   * the network: its local caches, its own index, and operator-owned storage
   * backends. Arweave nodes, the chain, and the peer chunk-metadata anchor
   * probe are all declined.
   *
   * Distinct from `skipRemoteForwarding`, which covers the AR.IO peer layer
   * only. Set both to deny every network source; `skipRemoteForwarding` alone
   * keeps its existing meaning for compute-origin callers, which may still
   * reach Arweave nodes.
   */
  localSourcesOnly?: boolean;
  /** Chain of gateway identities this request has traversed, for loop detection */
  via?: string[];
  /** Client-supplied root transaction ID hint for fast-path resolution */
  rootTransactionIdHint?: string;
  /** Client-supplied nesting path hint (root TX first, then intermediate bundles) */
  rootPathHint?: string[];
  /** Client-supplied direct byte hint: offset and size of the full data item (including headers) within the root TX */
  rootByteHint?: { offset: number; size: number };
}

export interface GqlQueryable {
  getGqlTransaction(args: {
    id: string;
    /**
     * Caller-provided sink for warnings surfaced by the DB layer (e.g.
     * composite SQLite degrade, partial fan-out failure). Implementations
     * push into the array when present; the single-record return type is
     * unchanged so non-GraphQL callers can ignore this argument.
     */
    warnings?: GqlWarning[];
  }): Promise<GqlTransaction | null>;

  getGqlTransactions(args: {
    pageSize: number;
    cursor?: string;
    sortOrder?: 'HEIGHT_DESC' | 'HEIGHT_ASC';
    ids?: string[];
    recipients?: string[];
    owners?: string[];
    minHeight?: number;
    maxHeight?: number;
    bundledIn?: string[] | null;
    tags: { name: string; values: string[] }[];
    // When true, restrict the query to L1 (base-layer) transactions only,
    // skipping the bundled data-item legs. Used by the composite's L1-only
    // routing to serve entailed queries from the L1 index alone.
    l1Only?: boolean;
  }): Promise<GqlTransactionsResult>;

  getGqlBlock(args: { id: string }): Promise<GqlBlock | undefined>;

  getGqlBlocks(args: {
    pageSize: number;
    cursor?: string;
    sortOrder?: 'HEIGHT_DESC' | 'HEIGHT_ASC';
    ids?: string[];
    minHeight?: number;
    maxHeight?: number;
  }): Promise<GqlBlocksResult>;
}

export interface DataBlockListValidator {
  isIdBlocked(id: string | undefined): Promise<boolean>;
  isHashBlocked(hash: string | undefined): Promise<boolean>;
}

export interface NameBlockListValidator {
  isNameBlocked(name: string): Promise<boolean>;
  getBlockedNames(): Promise<string[]>;
}

export interface JsonChunk {
  tx_path: string;
  data_path: string;
  chunk: string;
}

/**
 * JSON format for posting chunks to Arweave nodes (POST /chunk).
 * All fields are base64url-encoded strings or stringified integers.
 */
export interface JsonChunkPost {
  /** Base64url-encoded data root (merkle root of the transaction data) */
  data_root: string;
  /** Base64url-encoded chunk data */
  chunk: string;
  /** Total size of the transaction data in bytes (stringified integer) */
  data_size: string;
  /** Base64url-encoded merkle proof path for this chunk */
  data_path: string;
  /**
   * End byte offset of this chunk relative to the start of the transaction data
   * (stringified integer). This is NOT the absolute weave offset.
   * Corresponds to (maxByteRange - 1) in the merkle tree leaf.
   */
  offset: string;
}

export interface ChunkData {
  hash: Buffer;
  chunk: Buffer;
  source?: string;
  sourceHost?: string;
}

/**
 * Metadata for a chunk including merkle proof information.
 */
export interface ChunkMetadata {
  /** Size of the chunk data in bytes */
  chunk_size?: number;
  /** Merkle root of the transaction data */
  data_root: Buffer;
  /** Total size of the transaction data in bytes */
  data_size: number;
  /** Merkle proof path for this chunk */
  data_path: Buffer;
  /**
   * End byte offset of this chunk relative to the start of the transaction data.
   * This is NOT the absolute weave offset. Corresponds to (maxByteRange - 1)
   * in the merkle tree leaf.
   */
  offset: number;
  /** SHA-256 hash of the chunk data */
  hash: Buffer;
  /** Merkle proof path from block to transaction (optional) */
  tx_path?: Buffer;
}

export interface Chunk extends ChunkMetadata, ChunkData {
  tx_path?: Buffer;
  /**
   * Optional TX metadata populated when chunk is fetched via offset source path.
   * These fields allow handlers to skip separate getTxByOffset calls.
   */
  txId?: string;
  txDataRoot?: string; // Base64url encoded
  txWeaveOffset?: number; // Absolute weave offset of TX end
}

/**
 * Unvalidated chunk returned from network sources before tx_path/data_path validation.
 * Used by the handler-level validation flow to fetch chunks without validating them
 * at the source level.
 */
export interface UnvalidatedChunk {
  chunk: Buffer;
  hash: Buffer;
  data_path: Buffer;
  tx_path?: Buffer; // May be undefined if source doesn't have it
  source?: string;
  sourceHost?: string;
}

/**
 * Source that can fetch unvalidated chunks by absolute offset.
 * Validation is deferred to the handler level.
 */
export interface UnvalidatedChunkSource {
  getUnvalidatedChunk(
    absoluteOffset: number,
    requestAttributes?: RequestAttributes,
    signal?: AbortSignal,
  ): Promise<UnvalidatedChunk>;
}

/**
 * Parameters for chunk retrieval with validation info.
 * TX info must be known (e.g., from database or TxBoundarySource).
 */
export interface ChunkWithValidationParams {
  /** Total size of the transaction data in bytes */
  txSize: number;
  /**
   * Absolute byte offset in the weave (global offset across all Arweave data).
   * Used to locate the chunk in the weave's linear byte range.
   */
  absoluteOffset: number;
  /** Base64url-encoded data root (merkle root of the transaction data) */
  dataRoot: string;
  /**
   * End byte offset of this chunk relative to the start of the transaction data.
   * This is the offset used in merkle proofs and chunk POST requests.
   * Corresponds to (maxByteRange - 1) in the merkle tree leaf.
   */
  relativeOffset: number;
  /** Optional request attributes for tracking and rate limiting */
  requestAttributes?: RequestAttributes;
}

/**
 * Chunk retrieval parameters - requires validation params.
 */
export type ChunkDataByAnySourceParams = ChunkWithValidationParams;

export interface ChunkByAnySource {
  getChunkByAny(
    params: ChunkDataByAnySourceParams,
    signal?: AbortSignal,
  ): Promise<Chunk>;
}

export interface ChunkMetadataByAnySource {
  getChunkMetadataByAny(
    params: ChunkDataByAnySourceParams,
    signal?: AbortSignal,
  ): Promise<ChunkMetadata>;
}

export interface ChunkDataByAnySource {
  getChunkDataByAny(
    params: ChunkDataByAnySourceParams,
    signal?: AbortSignal,
  ): Promise<ChunkData>;
}

/**
 * Per-peer response from a chunk broadcast attempt.
 *
 * When `skipped` is true, the peer was never contacted (request was not sent).
 * This happens when early termination conditions are met before reaching the peer.
 * Skipped peers should be excluded from status code aggregation since they have
 * no meaningful response to report.
 */
type BroadcastChunkResponses = {
  peer: string;
  success: boolean;
  statusCode: number;
  canceled: boolean;
  timedOut: boolean;
  /** Peer answered 303: stored in its disk pool, not its long-term home. */
  temporary?: boolean;
  skipped?: boolean;
  skipReason?:
    | 'success_threshold'
    | 'consecutive_failures'
    | 'connection_failures';
};

interface BroadcastChunkResult {
  successCount: number;
  preferredSuccessCount: number;
  failureCount: number;
  /**
   * How many accepting peers answered 303 ("temporary"): they
   * persisted the chunk into their disk pool but are not the long-term home for
   * that offset. `longTermSuccessCount` is the 200 remainder. Both outcomes are
   * successful propagation — a chunk whose transaction is still pending has no
   * absolute offset yet, so 303 is the expected answer even from the tip nodes
   * — but the split is the difference between "peers that will keep this" and
   * "peers that will drop it when their disk pool matures", which callers
   * cannot otherwise see.
   *
   * Both are derived from `results`, which is authoritative, rather than from
   * the early-termination counters above — so their sum can differ slightly
   * from `successCount`, which is deliberately racy.
   */
  temporarySuccessCount: number;
  longTermSuccessCount: number;
  results: BroadcastChunkResponses[];
}

export interface ChunkBroadcaster {
  broadcastChunk({
    chunk,
    abortTimeout,
    responseTimeout,
    originAndHopsHeaders,
    chunkPostMinSuccessCount,
    chunkPostMinPreferredSuccessCount,
    continuePastThreshold,
    parentSpan,
  }: {
    chunk: JsonChunkPost;
    abortTimeout?: number;
    responseTimeout?: number;
    originAndHopsHeaders: Record<string, string | undefined>;
    chunkPostMinSuccessCount: number;
    chunkPostMinPreferredSuccessCount?: number;
    /**
     * When true, keep posting to every selected peer after the success
     * threshold is met (maximize propagation) instead of stopping early.
     * Defaults to `config.CHUNK_POST_CONTINUE_PAST_THRESHOLD`.
     */
    continuePastThreshold?: boolean;
    parentSpan?: Span;
  }): Promise<BroadcastChunkResult>;
}

// TODO: optionally include contiguous data attributes
export interface ContiguousData {
  hash?: string;
  stream: Readable;
  size: number;
  totalSize?: number; // Full item size (when known). For range requests, size is the slice; totalSize is the complete item.
  verified: boolean;
  trusted: boolean;
  sourceContentType?: string;
  /**
   * The `Content-Encoding` of the bytes in `stream`, as reported by the
   * upstream that supplied them (normalized; `identity` is `undefined`).
   * Upstream data fetches do not decode, so encoded bytes stay encoded, the way
   * they are stored on chain (for example a gzip-compressed item tagged
   * `Content-Encoding: gzip`). Only set by sources that fetch the item itself;
   * a data item served as a byte range of its root bundle does not inherit the
   * bundle's encoding.
   */
  sourceContentEncoding?: string;
  /**
   * True when `sourceContentEncoding` was read from the item's own signed tags
   * (directly from its header, or from storage metadata derived from them) rather
   * than claimed by an upstream. Such an encoding is recorded with the cached
   * data; an upstream's is recorded only when the upstream is trusted.
   */
  sourceContentEncodingFromTags?: boolean;
  /**
   * Where `sourceContentType` came from, when the source knows; decides how
   * it is recorded per item (see {@link ContentTypeSource}):
   * - `item`: the item's own `Content-Type` tag, read from its signed header
   *   during this fetch or from the uploader's per-item record of it (Turbo's
   *   payload content type).
   * - `upstream`: a gateway's response for this ID. That may itself be the
   *   gateway's per-hash label, so it is recorded only from a trusted gateway
   *   and only until an `item` value arrives.
   * Unset for anything else, notably a type a source took from this
   * gateway's own stored attributes, which must never be re-recorded as if
   * it were new evidence.
   */
  sourceContentTypeOrigin?: 'item' | 'upstream';
  cached: boolean;
  requestAttributes?: RequestAttributes;
  /**
   * Tag name/value pairs parsed from upstream X-Arweave-Tag-* response
   * headers. Used as a fallback for tag header emission when local tag
   * resolution misses. Order matches the upstream header order; may not
   * reflect canonical on-chain tag ordering.
   */
  upstreamTags?: { name: string; value: string }[];
}

interface ContiguousMetadata {
  mruArNSNames?: string[];
  mruArNSBaseNames?: string[];
  accessTimestampMs: number;
}

/**
 * Attributes describing contiguous data for a transaction or data item.
 *
 * This interface provides comprehensive metadata about stored data, including
 * content properties, bundle hierarchy relationships, and offset information
 * for efficient retrieval. Some fields are only present for data items (bundled
 * data) while others apply to both transactions and data items.
 *
 * See docs/glossary.md for detailed definitions of offsets and ANS-104 concepts.
 */
/**
 * Where an item's content type came from, most trusted first:
 * - `indexed`: the item's `Content-Type` tag in this gateway's index.
 * - `item`: recorded per item from its signed tag (header read) or the
 *   uploader's per-item record of it. Final once recorded.
 * - `upstream`: recorded per item from a trusted gateway's answer for this ID.
 *   Replaced by an `item` value.
 * - `hash`: `contiguous_data.original_source_content_type`, shared by every
 *   item with the same bytes; the last fallback.
 */
export type ContentTypeSource = 'indexed' | 'item' | 'upstream' | 'hash';

/** The ranks of {@link ContentTypeSource} that are recorded per item. */
export type RecordedContentTypeSource = 'item' | 'upstream';

export interface ContiguousDataAttributes {
  // Content identification and verification

  /** SHA-256 hash of the complete contiguous data (base64url encoded). */
  hash?: string;

  /** Merkle root hash from the transaction's data path (base64url encoded). For transactions only. */
  dataRoot?: string;

  /** Total size of the data payload in bytes. For data items, this is the payload size only. */
  size: number;

  /**
   * ABSOLUTE position of this item within its immediate parent.
   * - For transactions: the transaction offset (end position) in the weave
   * - For data items: absolute position where data item begins within the parent bundle's payload (NOT relative to anything else)
   * This represents where the data item structure starts, including headers.
   */
  offset: number;

  // Bundle hierarchy (data items only)

  /**
   * ID of the immediate parent bundle containing this data item.
   * Undefined for L1 transactions. For nested bundles, points to the direct parent,
   * not the root transaction.
   */
  parentId?: string;

  // Content metadata

  /** Content encoding (e.g., "gzip"). */
  contentEncoding?: string;

  /** MIME type of the content (e.g., "application/json", "image/png"). */
  contentType?: string;

  /**
   * Where {@link contentType} came from. Lets a cache keep the best-ranked
   * value it has seen rather than the first.
   */
  contentTypeSource?: ContentTypeSource;

  // Root transaction reference

  /**
   * The top-level Arweave transaction ID containing this data.
   * - For transactions: undefined (they are themselves the root)
   * - For data items: the L1 transaction ID containing the bundle hierarchy
   */
  rootTransactionId?: string;

  // Offset fields for nested bundle navigation
  // These enable direct access without traversing the entire bundle hierarchy

  /**
   * Offset of the parent bundle's data payload relative to the root transaction.
   * - For top-level bundles: 0
   * - For nested bundles: calculated by adding parent's rootParentOffset + dataOffset
   * Used with dataOffset and offset to calculate absolute positions.
   */
  rootParentOffset?: number;

  /**
   * ABSOLUTE position where the data payload begins within the parent bundle.
   * This is NOT relative to the data item itself, but absolute within the parent bundle.
   * Calculated as: offset + header size (i.e., where data item starts + size of all headers).
   * Used with rootParentOffset to calculate rootDataOffset: rootParentOffset + dataOffset.
   *
   * Example: If a data item starts at offset 100 with 50 bytes of headers,
   * then offset=100 and dataOffset=150 (both absolute positions in parent bundle).
   */
  dataOffset?: number;

  /**
   * Total size of the data item including headers and payload.
   * Equivalent to Turbo's rawContentLength field.
   * Data items only.
   */
  itemSize?: number;

  /**
   * Position of the data item header within its parent bundle.
   * This is where the data item structure begins, before any headers.
   * Data items only.
   */
  dataItemOffset?: number;

  /**
   * Bundle format identifier (0 = ANS-102, 1 = ANS-104).
   * Data items only.
   */
  formatId?: number;

  // Data item component offsets (all relative to parent bundle start)
  // These enable extracting specific parts of the data item structure

  /**
   * Size of the signature in bytes.
   * Data items only.
   */
  signatureSize?: number;

  /**
   * Position where signature bytes begin, relative to parent bundle start.
   * Located 2 bytes after the data item start (after signature type field).
   * Data items only.
   */
  signatureOffset?: number;

  /**
   * Position where owner public key begins, relative to parent bundle start.
   * Located immediately after the signature bytes.
   * Data items only.
   */
  ownerOffset?: number;

  /**
   * Size of the owner public key in bytes.
   * Data items only.
   */
  ownerSize?: number;

  // Absolute offsets within root transaction
  // These enable direct chunk retrieval from the root transaction and retrieval from root (L1) bundle contiguous data

  /**
   * Absolute position of the data item header within the root transaction.
   * Calculated as: rootParentOffset + offset
   * Enables direct access to the data item without traversing bundle hierarchy.
   * Data items only.
   */
  rootDataItemOffset?: number;

  /**
   * Absolute position of the data payload within the root transaction.
   * Calculated as: rootParentOffset + dataOffset
   * Enables direct chunk retrieval of just the payload data.
   * Data items only.
   */
  rootDataOffset?: number;

  // Absolute location of the root transaction in the Arweave weave. Added at
  // read time by RootArweaveAnnotatingDataAttributesSource, never stored, and
  // only for stable roots with a recorded offset.

  /**
   * Absolute weave offset of the first byte of the root transaction's data
   * in Arweave's offset numbering, the one `GET /chunk/{offset}` takes.
   * Arweave's `GET /tx/{id}/offset` reports the END offset; start =
   * offset - size + 1. For an L1 transaction the root is the
   * transaction itself.
   */
  rootArweaveStartOffset?: number;

  /** Size in bytes of the root transaction's data. */
  rootArweaveDataSize?: number;

  // Status flags

  /**
   * Trust status of cached data. true = from trusted source, false = from
   * untrusted source (cached optimistically), undefined = legacy/unknown.
   */
  trusted?: boolean;

  /** True if this data has an ArFS manifest content type. */
  isManifest: boolean;

  /**
   * True if the data is beyond the fork depth threshold and will not be reorganized.
   * Data becomes stable after it is at least 18 blocks deep in the chain, meaning
   * it cannot be removed by a blockchain fork.
   */
  stable: boolean;

  /**
   * Block height of the root transaction, or undefined when it is not yet
   * mined. An optimistically-indexed transaction sits in `new_transactions`
   * with a NULL height until its block is imported, so `height === undefined`
   * is exactly the unmined/optimistic state.
   */
  height?: number;

  /**
   * True if the data has been verified to exist on Arweave and is cryptographically valid.
   * Verification confirms: (1) merkle paths prove the data exists on-chain, and
   * (2) for data items, the signature is valid.
   */
  verified: boolean;

  /** The cryptographic signature (base64url encoded), or null if not available. */
  signature: string | null;
}

export interface DataItemAttributes {
  parentId: string;
  signature: string | null;
  signatureOffset: number;
  signatureSize: number;
  ownerOffset: number;
  ownerSize: number;
}

export interface TransactionAttributes {
  signature: string | null;
  owner: string | null;
}

export interface ContiguousDataParent {
  parentId: string;
  parentHash?: string;
  offset: number;
  size: number;
}

export interface DataAttributesSource {
  getDataAttributes(id: string): Promise<ContiguousDataAttributes | undefined>;
}

export interface ContiguousDataAttributesStore extends DataAttributesSource {
  setDataAttributes(
    id: string,
    attributes: Partial<ContiguousDataAttributes>,
  ): Promise<void>;
}

export interface ContiguousDataIndex {
  getDataAttributes(id: string): Promise<ContiguousDataAttributes | undefined>;
  getDataItemAttributes(id: string): Promise<DataItemAttributes | undefined>;
  getTransactionAttributes(
    id: string,
  ): Promise<TransactionAttributes | undefined>;
  getDataParent(id: string): Promise<ContiguousDataParent | undefined>;
  saveDataContentAttributes({
    id,
    parentId,
    dataRoot,
    hash,
    dataSize,
    contentType,
    contentEncoding,
    cachedAt,
    verified,
    verificationPriority,
    rootTransactionId,
    rootParentOffset,
    dataOffset,
    dataItemSize,
    dataItemOffset,
    formatId,
    rootDataItemOffset,
    rootDataOffset,
    trusted,
  }: {
    id: string;
    parentId?: string;
    dataRoot?: string;
    hash: string;
    dataSize: number;
    contentType?: string;
    /**
     * The item's `Content-Encoding`, recorded fill-once. Only pass one learned
     * from the item's signed tags or a trusted upstream.
     */
    contentEncoding?: string;
    /**
     * The item's own content type, recorded per ID (unlike `contentType`,
     * which is recorded per data hash). Ranked by `itemContentTypeSource`:
     * an `item` value is final, an `upstream` value yields to an `item` one.
     */
    itemContentType?: string;
    itemContentTypeSource?: RecordedContentTypeSource;
    cachedAt?: number;
    verified?: boolean;
    verificationPriority?: number;
    rootTransactionId?: string;
    rootParentOffset?: number;
    dataOffset?: number;
    dataItemSize?: number;
    dataItemOffset?: number;
    formatId?: number;
    rootDataItemOffset?: number;
    rootDataOffset?: number;
    trusted?: boolean;
  }): Promise<void>;
  clearDataHash(id: string): Promise<void>;
  /** Forgets what is recorded for one ID; true when there was a record. */
  deleteDataId(id: string): Promise<boolean>;
  getVerifiableDataIds(options?: {
    minVerificationPriority?: number;
  }): Promise<string[]>;
  getRootTx(id: string): Promise<
    | {
        rootTxId: string;
        rootOffset?: number;
        rootDataOffset?: number;
        contentType?: string;
        size?: number;
        dataSize?: number;
      }
    | undefined
  >;
  saveVerificationStatus(id: string): Promise<void>;
  incrementVerificationRetryCount(id: string): Promise<void>;
  saveVerificationPriority(id: string, priority: number): Promise<void>;
}

/**
 * Root transaction location for a data item, as resolved by a
 * {@link DataItemRootIndex}. All offsets and sizes are byte values relative to
 * the root L1 transaction's data. Fields beyond `rootTxId` are best-effort:
 * different sources populate different subsets, and consumers derive whatever
 * is missing (e.g. by parsing the bundle header).
 */
export interface RootTxLookupResult {
  /** base64url ID of the root L1 transaction containing the data item. */
  rootTxId: string;
  /**
   * Bundle traversal path from root to the immediate parent bundle
   * `[root, ..., parent]`; omitted when the path is unknown.
   */
  path?: string[];
  /** Byte offset of the data item header within the root TX data. */
  rootOffset?: number;
  /** Byte offset of the data item's payload within the root TX data. */
  rootDataOffset?: number;
  /** Content type of the data item, when known to the source. */
  contentType?: string;
  /** Total size of the data item in bytes, including its header. */
  size?: number;
  /** Size of the data item's payload in bytes, excluding its header. */
  dataSize?: number;
}

export interface GetRootTxOptions {
  /**
   * Predicate deciding whether a source's result is sufficient for the caller,
   * letting the composite short-circuit as soon as it is satisfied. Return
   * `true` to accept (stop probing further sources) or `false` to keep probing.
   *
   * When omitted, the composite applies its default "actionable" acceptance
   * (complete offsets, an L1 root, `rootOffset` + `rootDataOffset`, or a
   * non-empty path). Callers that can proceed from less — e.g. a bare
   * `rootTxId` they will resolve offsets from locally — can pass a looser
   * predicate to avoid probing remote sources such as GraphQL.
   */
  accept?: (result: RootTxLookupResult) => boolean;
  /**
   * Restricts the lookup to the indexes whose source label (the
   * `root_tx_lookup_total` `source` label: `db`, `cdb64`, `cdb64-remote`,
   * `peers`, `turbo`, `gateways`, `graphql`, `hyperbeam`) is in the set. The
   * others are skipped without being probed: their circuit breakers are not
   * fired and no per-source metrics are recorded for them. When omitted, every
   * configured index is probed, as before.
   */
  sources?: ReadonlySet<string>;
  /**
   * Aborts the lookup: no further index is asked once it fires, and it is
   * passed to the indexes, which may use it to cancel their own requests.
   * When omitted, indexes are called exactly as before (`getRootTx(id)`).
   */
  signal?: AbortSignal;
}

/**
 * A source that resolves a data item ID to its root transaction location.
 * Implemented by individual index backends (local DB, CDB64, gateways,
 * GraphQL, etc.) and by the composite that probes them in order.
 */
export interface DataItemRootIndex {
  /**
   * Resolves `id` to its root transaction location, or `undefined` if the
   * source cannot resolve it.
   *
   * @param id - base64url data item / transaction ID to resolve.
   * @param opts - optional lookup options; see {@link GetRootTxOptions}.
   */
  getRootTx(
    id: string,
    opts?: GetRootTxOptions,
  ): Promise<RootTxLookupResult | undefined>;
}

export interface ContiguousDataSource {
  getData({
    id,
    requestAttributes,
    region,
    parentSpan,
    signal,
    acceptContentType,
    backgroundCacheOnRangeMiss,
  }: {
    id: string;
    requestAttributes?: RequestAttributes;
    region?: Region;
    parentSpan?: Span;
    signal?: AbortSignal;
    /**
     * Optional predicate the caller supplies to validate the upstream's
     * response content-type. When provided, sources MUST reject the
     * response if `acceptContentType(contentType)` returns false. The
     * argument is the raw value of the upstream's `Content-Type` header
     * (case as received) or `undefined` if absent.
     *
     * Use case: callers that intend to parse the bytes as a specific
     * format (e.g., raw ANS-104 bundle) can refuse responses that are
     * obviously not that format (e.g., `text/html` from a poisoned
     * upstream cache returning a domain-parking page). The predicate
     * runs before any bytes are handed back, so the caller is shielded
     * from poison and the data-source chain can fall through to the
     * next priority tier. PE-9099.
     */
    acceptContentType?: (contentType: string | undefined) => boolean;
    /**
     * For a `region` that misses a cache: whether the cache may start a
     * background fetch of the whole item to fill itself (within
     * BACKGROUND_CACHE_RANGE_MAX_SIZE). Defaults to true. Pass false when
     * the range is all the caller will ever want of the item, such as a
     * signature read from its parent bundle, so a small read does not
     * download the whole bundle. Sources without a cache ignore it.
     */
    backgroundCacheOnRangeMiss?: boolean;
  }): Promise<ContiguousData>;
}

/**
 * Discriminator describing how a manifest path was resolved.
 *
 * - `'path'` — exact match against the manifest's `paths` map.
 * - `'index'` — the manifest's index entry (by `path` or `id`).
 * - `'fallback'` — v0.2.0 manifest fallback `id`, taken when no `paths` entry
 *   matched.
 *
 * Mutability classes (relevant to `Cache-Control`):
 * - `'path'` and `'index'` bindings are **immutable** for a given manifest tx.
 * - `'fallback'` bindings are **mutable** across manifest revisions: a future
 *   manifest revision can add the missing path, changing what the URL
 *   resolves to.
 *
 * See PE-9072.
 */
export type ManifestResolutionType = 'path' | 'index' | 'fallback';

export interface ManifestResolution {
  id: string;
  resolvedId: string | undefined;
  complete: boolean;
  /**
   * How the `resolvedId` was matched within the manifest.
   *
   * Used by the data handler to apply different `Cache-Control` policies
   * per resolution class — see {@link ManifestResolutionType}. Optional so
   * external `ManifestPathResolver` implementations remain compatible;
   * undefined behaves like a non-fallback resolution (no override).
   *
   * See PE-9072.
   */
  resolutionType?: ManifestResolutionType;
}

export interface ManifestPathResolver {
  resolveFromIndex(
    id: string,
    path: string | undefined,
  ): Promise<ManifestResolution>;

  resolveFromData(
    data: ContiguousData,
    id: string,
    path: string | undefined,
  ): Promise<ManifestResolution>;

  /**
   * A cached resolution that came from trusted bytes, without fetching
   * anything; undefined when there is none.
   */
  resolveFromTrustedCache(
    id: string,
    path: string | undefined,
  ): ManifestResolution | undefined;
}

/**
 * Persistent store of resolved manifest index/fallback ids, keyed by manifest
 * transaction id. A manifest transaction is immutable, so these values never
 * change once computed; the store lets a manifest root/index be served without
 * re-fetching or re-parsing the manifest body.
 */
export interface ManifestResolutionStore {
  getManifestResolution(
    id: string,
  ): Promise<{ indexId?: string; fallbackId?: string } | undefined>;

  saveManifestResolution(args: {
    id: string;
    indexId?: string;
    fallbackId?: string;
    resolvedAt: number;
  }): Promise<void>;
}

export interface ValidNameResolution {
  name: string;
  statusCode?: number;
  resolvedId: string;
  resolvedAt: number;
  ttl: number;
  /**
   * Per-ANT identifier for the ANT that resolved this name — the ANT
   * mint's PDA (base58 pubkey). Set when the resolution came from a
   * direct SDK call (`OnDemandArNSResolver` / `ArNSNamesCache`); read
   * off the `X-ArNS-Ant-Id` header on trusted-gateway hops when the
   * peer emits it, `undefined` otherwise.
   */
  antId: string | undefined;
  limit: number;
  index: number;
}

// Name resolved, but is missing
export interface MissingNameResolution {
  name: string;
  statusCode?: number;
  resolvedId: undefined;
  resolvedAt: number;
  ttl: number;
  antId: undefined;
  limit: undefined;
  index: undefined;
}

// An error occurred while resolving the name
export interface FailedNameResolution {
  name: string;
  statusCode?: number;
  resolvedId: undefined;
  resolvedAt: undefined;
  ttl: undefined;
  antId: undefined;
  limit: undefined;
  index: undefined;
}

type NameResolution =
  | ValidNameResolution
  | MissingNameResolution
  | FailedNameResolution;

export interface NameResolver {
  resolve({
    name,
    baseArNSRecordFn,
    signal,
  }: {
    name: string;
    baseArNSRecordFn?: (
      parentSpan?: Span,
    ) => Promise<ArNSNameDataWithName | undefined>;
    signal?: AbortSignal;
  }): Promise<NameResolution>;
}

export interface MatchableTxLike {
  id?: string;
  signature?: string | null;
  owner?: string;
  owner_address?: string;
  target?: string;
  quantity?: string;
  tags: B64uTag[];
  height?: number;
  txs?: string[];
  reward_addr?: string;
  parent_id?: string | null;
}

/**
 * A generic object that can be filtered based on its properties.
 * Used for filtering arbitrary objects like log entries or other
 * non-transaction data structures. Any object with string keys
 * and values of any type can be matched using filters like
 * MatchObjectAttributes.
 */
export type MatchableObject = Record<string, unknown>;

export type MatchableItem = MatchableTxLike | MatchableObject;

export interface ItemFilter {
  match(item: MatchableItem): boolean;
}

export type KVBufferStore = {
  get(key: string): Promise<Buffer | undefined>;
  set(key: string, buffer: Buffer): Promise<void>;
  del(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
  close(): Promise<void>;
};

export interface SignatureSource {
  getDataItemSignature({
    id,
    parentId,
    signatureSize,
    signatureOffset,
    signal,
  }: {
    id: string;
    parentId?: string;
    signatureSize?: number;
    signatureOffset?: number;
    signal?: AbortSignal;
  }): Promise<string | undefined>;

  getTransactionSignature({
    id,
    signal,
  }: {
    id: string;
    signal?: AbortSignal;
  }): Promise<string | undefined>;
}

export interface OwnerSource {
  getDataItemOwner({
    id,
    parentId,
    ownerSize,
    ownerOffset,
    ownerAddress,
    signal,
  }: {
    id: string;
    parentId?: string;
    ownerSize?: number;
    ownerOffset?: number;
    // owner_address (= sha256(owner_key)); when present, used as the shared
    // cache key so all items by an owner reuse one fetch (PE-9120).
    ownerAddress?: string;
    signal?: AbortSignal;
  }): Promise<string | undefined>;

  getTransactionOwner({
    id,
    ownerAddress,
    signal,
  }: {
    id: string;
    ownerAddress?: string;
    signal?: AbortSignal;
  }): Promise<string | undefined>;
}

export interface WithPeers<T> {
  getPeers(): Record<string, T>;
}

export interface WithFormattedPeers {
  getFormattedPeers(categories: string[]): Record<
    string,
    {
      url: string;
      weights: Record<string, number>;
      wallet?: string;
      observerAddress?: string;
      operatorStake?: number;
      status?: string;
    }
  >;
}

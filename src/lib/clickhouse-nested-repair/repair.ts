/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * `clickhouse-repair-nested-offsets`: give nested data items that were
 * unbundled before ar-io-node #907 was fixed the `root_parent_offset` they
 * should have had.
 *
 * Such an item was written with `root_parent_offset` 0 while its offsets
 * are relative to its parent bundle's payload, so `root_parent_offset +
 * data_offset` points into the wrong part of the root. Exports already place
 * these items correctly ({@link placePayload}, class `repaired`); ClickHouse
 * readers that add the two columns do not. This rewrites exactly the rows
 * `placePayload` repairs, and no others: an item it calls absolute,
 * ambiguous, inconsistent, deep or parentless is left as it is.
 *
 * The fix is an insert of the item's latest version with the proven
 * `root_parent_offset` and a newer `inserted_at`, so the table's
 * ReplacingMergeTree keeps it over the old row. Unlike `ALTER UPDATE`, an
 * insert keeps the parts' skip indexes. Readers that pick the latest version
 * (`argMax(..., inserted_at)`, the export window query) see the fix at once;
 * readers without FINAL see both versions until the partition merges, which
 * `--optimize` forces. Idempotent: a repaired item's latest version is
 * placed as `nested`, so a second run selects nothing.
 */
import type { Logger } from 'winston';

import {
  ClickHouseQuerier,
  ExportRow,
  exportRowToItemRow,
} from '../../index-export/kinds/root-tx/sources/clickhouse.js';
import {
  framesItself,
  ItemRow,
  isNested,
  placePayload,
  UnrepairedReason,
} from '../../index-export/kinds/root-tx/sources/rows.js';

/**
 * One item placement to rewrite: its full storage key (`height`,
 * `block_transaction_index`, `id`; `is_data_item` is always true here), the
 * root and parent it was proven under, and the proven offset. Hex ids, as
 * the window query returns them.
 */
export interface NestedRepair {
  height: number;
  blockTransactionIndex: number;
  id: string;
  rootTxId: string;
  parentId: string;
  rootParentOffset: number;
}

/**
 * A window row with what a repair needs beyond the export's: the item's
 * position in its block, and how many distinct placements (`height`,
 * `block_transaction_index`) the item and its parent have in the window,
 * with the parent's root.
 */
export interface RepairRow extends ItemRow {
  blockTransactionIndex: number;
  placements: number;
  parentRootTxId?: Buffer;
  parentPlacements?: number;
}

/**
 * Why a nested item is not rewritten: the export's reasons, plus
 * `duplicate_placement` (the item, or its parent, has more than one
 * placement in the window, so the proof can't be bound to one of them) and
 * `parent_other_root` (the parent row the base comes from is in another
 * root).
 */
export type RepairUnproven =
  | UnrepairedReason
  | 'duplicate_placement'
  | 'parent_other_root';

export interface RepairCounts {
  rows: number;
  nested: number;
  /** Nested items whose `root_parent_offset` already places them. */
  placed: number;
  /** Nested items with relative offsets under a 0: rewritten. */
  repair: number;
  /** Nested items with absolute offsets under a 0: correct as they are. */
  absolute: number;
  /** Nested items left alone, by why they can't be proven. */
  unproven: Partial<Record<RepairUnproven, number>>;
}

export const newRepairCounts = (): RepairCounts => ({
  rows: 0,
  nested: 0,
  placed: 0,
  repair: 0,
  absolute: 0,
  unproven: {},
});

export function addCounts(into: RepairCounts, from: RepairCounts): void {
  into.rows += from.rows;
  into.nested += from.nested;
  into.placed += from.placed;
  into.repair += from.repair;
  into.absolute += from.absolute;
  for (const [reason, n] of Object.entries(from.unproven)) {
    const key = reason as RepairUnproven;
    into.unproven[key] = (into.unproven[key] ?? 0) + (n ?? 0);
  }
}

/**
 * The rows of one window that {@link placePayload} repairs: nested one
 * level, `root_parent_offset` 0, offsets relative to the parent's payload
 * and fitting it. The new `root_parent_offset` is where that payload starts
 * in the root, the parent's `data_offset`. Only an item with one placement
 * in the window, under a parent with one placement there in the same root,
 * is written; the proof is bound to that placement's storage key.
 */
export function planRepairs(rows: RepairRow[]): {
  repairs: NestedRepair[];
  counts: RepairCounts;
} {
  const counts = newRepairCounts();
  const repairs: NestedRepair[] = [];
  for (const row of rows) {
    counts.rows += 1;
    if (!isNested(row)) continue;
    counts.nested += 1;
    const unproven = (reason: RepairUnproven) => {
      counts.unproven[reason] = (counts.unproven[reason] ?? 0) + 1;
    };
    const { offset, dataOffset } = row;
    if (
      offset === undefined ||
      dataOffset === undefined ||
      !framesItself(row, offset, dataOffset)
    ) {
      unproven('layout');
      continue;
    }
    const placed = placePayload(row, offset);
    if (typeof placed === 'string') {
      unproven(placed);
      continue;
    }
    if (!placed.repaired) {
      if (placed.base === 0) counts.absolute += 1;
      else counts.placed += 1;
      continue;
    }
    if (
      row.parentId === undefined ||
      row.rootTxId === undefined ||
      placed.base <= 0
    ) {
      unproven('no_parent');
      continue;
    }
    // The base is the parent's payload start in one root; a parent row from
    // another root (a re-bundled parent) says nothing about this one.
    if (
      row.parentRootTxId === undefined ||
      !row.parentRootTxId.equals(row.rootTxId)
    ) {
      unproven('parent_other_root');
      continue;
    }
    if (row.placements !== 1 || row.parentPlacements !== 1) {
      unproven('duplicate_placement');
      continue;
    }
    counts.repair += 1;
    repairs.push({
      height: row.height,
      blockTransactionIndex: row.blockTransactionIndex,
      id: row.id.toString('hex').toUpperCase(),
      rootTxId: row.rootTxId.toString('hex').toUpperCase(),
      parentId: row.parentId.toString('hex').toUpperCase(),
      rootParentOffset: placed.base,
    });
  }
  return { repairs, counts };
}

/** Columns an insert must name: every stored one, none computed. */
export const INSERTABLE_COLUMNS_QUERY = `
  SELECT name FROM system.columns
  WHERE database = currentDatabase() AND table = 'transactions'
    AND default_kind NOT IN ('MATERIALIZED', 'ALIAS', 'EPHEMERAL')
  ORDER BY position`;

const quoteIdentifier = (name: string) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Unexpected column name in transactions: ${name}`);
  }
  return `\`${name}\``;
};

/**
 * Inserts, for each planned placement, the latest version of exactly that
 * storage key (`height`, `block_transaction_index`, `id`) with the proven
 * `root_parent_offset` and `inserted_at` now: one row per planned repair.
 * Only a version that still holds 0 under the planned parent and root is
 * copied, so a version fixed since planning, or any other placement of the
 * id, is never touched. The outer SELECT gives no aliases, so nothing in its
 * WHERE can resolve to a rewritten value.
 */
export function buildRepairInsert(columns: string[]): string {
  for (const required of ['root_parent_offset', 'inserted_at', 'id']) {
    if (!columns.includes(required)) {
      throw new Error(`transactions has no ${required} column`);
    }
  }
  const values = columns.map((name) => {
    if (name === 'root_parent_offset') {
      return 'transform(hex(latest.id), {ids:Array(String)}, {offsets:Array(UInt64)}, latest.root_parent_offset)';
    }
    if (name === 'inserted_at') return 'now()';
    return `latest.${quoteIdentifier(name)}`;
  });
  return `
  INSERT INTO transactions (${columns.map(quoteIdentifier).join(', ')})
  SELECT ${values.join(', ')}
  FROM (
    SELECT *
    FROM transactions
    WHERE height >= {from:UInt32} AND height <= {to:UInt32}
      AND is_data_item
      AND (height, block_transaction_index, id) IN (${PLANNED_KEYS})
    ORDER BY inserted_at DESC
    LIMIT 1 BY height, block_transaction_index, id
  ) AS latest
  WHERE latest.root_parent_offset = 0
    AND hex(latest.parent_id) = transform(hex(latest.id), {ids:Array(String)}, {parents:Array(String)}, '')
    AND hex(latest.root_transaction_id) = transform(hex(latest.id), {ids:Array(String)}, {roots:Array(String)}, '')`;
}

/** The planned storage keys, from the parallel arrays a batch sends. */
const PLANNED_KEYS = `
      SELECT t.1, toUInt16(t.2), unhex(t.3)
      FROM (
        SELECT arrayJoin(arrayZip(
          {heights:Array(UInt32)}, {btis:Array(UInt32)}, {ids:Array(String)}
        )) AS t
      )`;

/**
 * The latest `root_parent_offset` of each planned storage key: what a
 * write must have left there. Output aliases must not reuse a column name:
 * ClickHouse substitutes an alias for the bare column in WHERE and GROUP BY
 * (prefer_column_name_to_alias=0), so `hex(id) AS id` would compare hex text
 * with the binary planned ids and match nothing.
 */
/** WRITTEN_KEYS_QUERY's output names, shared with its decoder. */
export const WRITTEN_KEY_FIELDS = {
  id: 'written_id',
  offset: 'written_root_parent_offset',
} as const;

export const WRITTEN_KEYS_QUERY = `
  SELECT
    hex(id) AS ${WRITTEN_KEY_FIELDS.id},
    argMax(root_parent_offset, inserted_at) AS ${WRITTEN_KEY_FIELDS.offset}
  FROM transactions
  WHERE height >= {from:UInt32} AND height <= {to:UInt32}
    AND is_data_item
    AND (height, block_transaction_index, id) IN (${PLANNED_KEYS})
  GROUP BY height, block_transaction_index, id`;

/** A batch's parameters: parallel arrays, one entry per planned placement. */
export function batchParams(
  from: number,
  to: number,
  batch: NestedRepair[],
): Record<string, unknown> {
  return {
    from,
    to,
    heights: batch.map((r) => r.height),
    btis: batch.map((r) => r.blockTransactionIndex),
    ids: batch.map((r) => r.id),
    roots: batch.map((r) => r.rootTxId),
    parents: batch.map((r) => r.parentId),
    offsets: batch.map((r) => r.rootParentOffset),
  };
}

/**
 * The repair's window query: the export's (the latest version per id, and
 * for an item inside a nested bundle that bundle's row from the window),
 * plus the item's `block_transaction_index`, the parent's root, and how many
 * distinct placements each has in the window.
 */
export const REPAIR_WINDOW_QUERY = `
  SELECT
    hex(i.id) AS id,
    hex(i.parent_id) AS parent_id,
    hex(i.root_transaction_id) AS root_transaction_id,
    i.height AS height,
    i.block_transaction_index AS block_transaction_index,
    i.placements AS placements,
    i.item_offset AS item_offset,
    i.item_data_offset AS item_data_offset,
    i.item_size AS item_size,
    i.item_data_size AS item_data_size,
    i.root_parent_offset AS root_parent_offset,
    hex(p.parent_id) AS parent_parent_id,
    p.data_offset AS parent_data_offset,
    p.data_size AS parent_data_size,
    p.root_parent_offset AS parent_root_parent_offset,
    hex(p.root_transaction_id) AS parent_root_transaction_id,
    p.placements AS parent_placements
  FROM (
    SELECT
      id,
      latest.1 AS parent_id,
      latest.2 AS root_transaction_id,
      latest.3 AS height,
      latest.4 AS item_offset,
      latest.5 AS item_data_offset,
      latest.6 AS item_size,
      latest.7 AS root_parent_offset,
      latest.8 AS item_data_size,
      latest.9 AS block_transaction_index,
      placements
    FROM (
      SELECT
        id,
        argMax(
          (parent_id, root_transaction_id, height, "offset", data_offset,
           "size", root_parent_offset, data_size, block_transaction_index),
          (height, block_transaction_index, inserted_at)
        ) AS latest,
        uniqExact(height, block_transaction_index) AS placements
      FROM transactions
      WHERE height >= {from:UInt32} AND height <= {to:UInt32}
        AND is_data_item
      GROUP BY id
    )
  ) AS i
  ANY LEFT JOIN (
    SELECT
      id,
      latest.1 AS parent_id,
      latest.2 AS data_offset,
      latest.3 AS data_size,
      latest.4 AS root_parent_offset,
      latest.5 AS root_transaction_id,
      placements
    FROM (
      SELECT
        id,
        argMax(
          (parent_id, data_offset, data_size, root_parent_offset,
           root_transaction_id),
          (height, block_transaction_index, inserted_at)
        ) AS latest,
        uniqExact(height, block_transaction_index) AS placements
      FROM transactions
      WHERE height >= {from:UInt32} AND height <= {to:UInt32}
        AND is_data_item
        AND id IN (
          SELECT parent_id FROM transactions
          WHERE height >= {from:UInt32} AND height <= {to:UInt32}
            AND is_data_item AND parent_id != root_transaction_id
        )
      GROUP BY id
    )
  ) AS p ON p.id = i.parent_id`;

interface RepairWindowRow extends ExportRow {
  block_transaction_index: number | string;
  placements: number | string;
  parent_root_transaction_id: string;
  parent_placements: number | string;
}

export function repairWindowRowToRow(raw: RepairWindowRow): RepairRow {
  const row = exportRowToItemRow(raw);
  return {
    ...row,
    blockTransactionIndex: Number(raw.block_transaction_index),
    placements: Number(raw.placements),
    parentRootTxId:
      raw.parent_root_transaction_id === ''
        ? undefined
        : Buffer.from(raw.parent_root_transaction_id, 'hex'),
    parentPlacements:
      row.parent === undefined ? undefined : Number(raw.parent_placements),
  };
}

/** The part of `@clickhouse/client` a repair writes with. */
export interface ClickHouseCommander {
  command(params: {
    query: string;
    query_params?: Record<string, unknown>;
    clickhouse_settings?: Record<string, unknown>;
    abort_signal?: AbortSignal;
  }): Promise<unknown>;
  close(): Promise<void>;
}

/** Reads like the export, bounded so the gateway's own queries come first. */
export const REPAIR_READ_SETTINGS = {
  readonly: '2',
  max_threads: 2,
  max_memory_usage: '4000000000',
  max_bytes_before_external_group_by: '2000000000',
  max_execution_time: 600,
  priority: 10,
  output_format_json_quote_64bit_integers: 0,
} as const;

export const REPAIR_WRITE_SETTINGS = {
  max_threads: 2,
  max_memory_usage: '4000000000',
  max_execution_time: 600,
} as const;

/** Partitions are `intDiv(height, 100000)`. */
export const partitionOf = (height: number) => Math.floor(height / 100000);

export interface RepairRunOptions {
  from: number;
  to: number;
  windowBlocks: number;
  apply: boolean;
  optimize: boolean;
  /** Stop before writing a window that would rewrite more rows than this. */
  maxRowsPerWindow: number;
  /**
   * Items per insert. The ids travel as query parameters in the request URL,
   * which ClickHouse caps (`http_max_uri_size`, 1 MiB by default), so a
   * window is written in batches of at most this many (about 150 bytes each).
   */
  insertBatchSize?: number;
}

export const DEFAULT_INSERT_BATCH_SIZE = 1000;

export interface RepairRunResult {
  apply: boolean;
  from: number;
  to: number;
  windows: number;
  counts: RepairCounts;
  /** Items still selected for repair after a window was written (should be 0). */
  remainingAfterApply: number;
  partitionsOptimized: number[];
}

async function readWindow(
  reader: ClickHouseQuerier,
  from: number,
  to: number,
): Promise<RepairRow[]> {
  const result = await reader.query({
    query: REPAIR_WINDOW_QUERY,
    format: 'JSONEachRow',
    query_params: { from, to },
    clickhouse_settings: { ...REPAIR_READ_SETTINGS },
  });
  const rows: RepairRow[] = [];
  for await (const batch of result.stream()) {
    for (const line of batch) {
      rows.push(repairWindowRowToRow(line.json<RepairWindowRow>()));
    }
  }
  return rows;
}

/**
 * Checks that every key in `batch` now carries its planned offset as its
 * latest version; returns how many don't.
 */
async function unwrittenKeys(
  reader: ClickHouseQuerier,
  from: number,
  to: number,
  batch: NestedRepair[],
): Promise<number> {
  const result = await reader.query({
    query: WRITTEN_KEYS_QUERY,
    format: 'JSONEachRow',
    query_params: batchParams(from, to, batch),
    clickhouse_settings: { ...REPAIR_READ_SETTINGS },
  });
  const written = new Map<string, number>();
  for await (const lines of result.stream()) {
    for (const line of lines) {
      const r = line.json<Record<string, unknown>>();
      const id = r[WRITTEN_KEY_FIELDS.id];
      if (typeof id !== 'string') {
        throw new Error(
          `Written-keys row lacks ${WRITTEN_KEY_FIELDS.id}: ${Object.keys(r).join(', ')}`,
        );
      }
      written.set(id.toUpperCase(), Number(r[WRITTEN_KEY_FIELDS.offset]));
    }
  }
  return batch.filter((r) => written.get(r.id) !== r.rootParentOffset).length;
}

async function insertableColumns(reader: ClickHouseQuerier): Promise<string[]> {
  const result = await reader.query({
    query: INSERTABLE_COLUMNS_QUERY,
    format: 'JSONEachRow',
    clickhouse_settings: { ...REPAIR_READ_SETTINGS },
  });
  const names: string[] = [];
  for await (const batch of result.stream()) {
    for (const line of batch) names.push(line.json<{ name: string }>().name);
  }
  return names;
}

/**
 * Plans (and with `apply`, writes) the repair window by window, ascending.
 * After writing a window it plans it again and fails if anything is still
 * selected, so a write that did nothing never passes for one that worked.
 */
export async function runNestedOffsetRepair({
  reader,
  writer,
  log,
  options,
}: {
  reader: ClickHouseQuerier;
  writer?: ClickHouseCommander;
  log: Logger;
  options: RepairRunOptions;
}): Promise<RepairRunResult> {
  if (options.apply && writer === undefined) {
    throw new Error('--apply needs a ClickHouse writer');
  }
  const result: RepairRunResult = {
    apply: options.apply,
    from: options.from,
    to: options.to,
    windows: 0,
    counts: newRepairCounts(),
    remainingAfterApply: 0,
    partitionsOptimized: [],
  };
  const columns = options.apply ? await insertableColumns(reader) : [];
  const insert = options.apply ? buildRepairInsert(columns) : '';

  for (
    let start = options.from;
    start <= options.to;
    start += options.windowBlocks
  ) {
    const end = Math.min(options.to, start + options.windowBlocks - 1);
    const { repairs, counts } = planRepairs(
      await readWindow(reader, start, end),
    );
    result.windows += 1;
    addCounts(result.counts, counts);
    if (repairs.length > 0) {
      log.info('Window planned', { from: start, to: end, ...counts });
    }
    if (!options.apply || repairs.length === 0) continue;
    if (repairs.length > options.maxRowsPerWindow) {
      throw new Error(
        `Heights ${start}-${end} would rewrite ${repairs.length} rows, more than --max-rows-per-window ${options.maxRowsPerWindow}; nothing written for them`,
      );
    }
    const batchSize = options.insertBatchSize ?? DEFAULT_INSERT_BATCH_SIZE;
    let unwritten = 0;
    for (let i = 0; i < repairs.length; i += batchSize) {
      const batch = repairs.slice(i, i + batchSize);
      await (writer as ClickHouseCommander).command({
        query: insert,
        query_params: batchParams(start, end, batch),
        clickhouse_settings: { ...REPAIR_WRITE_SETTINGS },
      });
      // The keys just written, by key: each must now carry its offset.
      unwritten += await unwrittenKeys(reader, start, end, batch);
    }
    // And the window as a whole: nothing left that the plan would repair.
    const again = planRepairs(await readWindow(reader, start, end));
    result.remainingAfterApply += unwritten + again.counts.repair;
    if (unwritten > 0 || again.counts.repair > 0) {
      throw new Error(
        `Heights ${start}-${end}: ${unwritten} of ${repairs.length} written keys lack their offset and ${again.counts.repair} rows still need repair after the insert`,
      );
    }
    log.info('Window repaired', {
      from: start,
      to: end,
      rewritten: repairs.length,
    });
  }

  // Every partition the range spans, written to on this run or not: a run
  // that wrote but failed before merging leaves nothing to write on a
  // retry, and the retry must still merge what the first run wrote. A
  // partition with no new versions is rewritten for nothing, so choose
  // --from/--to to cover only partitions being repaired.
  if (options.apply && options.optimize) {
    for (
      let partition = partitionOf(options.from);
      partition <= partitionOf(options.to);
      partition++
    ) {
      log.info('Optimizing partition', { partition });
      await (writer as ClickHouseCommander).command({
        query: `OPTIMIZE TABLE transactions PARTITION ${partition} FINAL`,
        clickhouse_settings: { max_execution_time: 0 },
      });
      result.partitionsOptimized.push(partition);
    }
  }
  return result;
}

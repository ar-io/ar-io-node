/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import winston from 'winston';

import type { ClickHouseQuerier } from '../../index-export/kinds/root-tx/sources/clickhouse.js';
import {
  buildRepairInsert,
  ClickHouseCommander,
  planRepairs,
  RepairRow,
  REPAIR_WINDOW_QUERY,
  runNestedOffsetRepair,
  WRITTEN_KEY_FIELDS,
  WRITTEN_KEYS_QUERY,
} from './repair.js';

const log = winston.createLogger({ silent: true });
const id = (n: number) => Buffer.alloc(32, n);
const ROOT = id(1);
const PARENT = id(2);

// The parent bundle sits in the root at 1,000; its payload starts at 2,000
// and holds 50,000 bytes.
const parent = {
  parentId: ROOT,
  dataOffset: 2000,
  dataSize: 50000,
  rootParentOffset: 0,
};

const nested = (over: Partial<RepairRow>): RepairRow => ({
  id: id(9),
  parentId: PARENT,
  rootTxId: ROOT,
  height: 1_500_000,
  isDataItem: true,
  offset: 100,
  dataOffset: 400,
  size: 1300,
  dataSize: 1000,
  rootParentOffset: 0,
  parent,
  blockTransactionIndex: 7,
  placements: 1,
  parentRootTxId: ROOT,
  parentPlacements: 1,
  ...over,
});

const hex = (b: Buffer) => b.toString('hex').toUpperCase();

describe('planRepairs', () => {
  it("rewrites relative offsets under a 0 to the parent's payload start", () => {
    const { repairs, counts } = planRepairs([nested({})]);
    assert.deepEqual(repairs, [
      {
        height: 1_500_000,
        blockTransactionIndex: 7,
        id: hex(id(9)),
        rootTxId: hex(ROOT),
        parentId: hex(PARENT),
        rootParentOffset: 2000,
      },
    ]);
    assert.equal(counts.repair, 1);
  });

  it('writes neither placement of an item re-bundled into two roots', () => {
    // X under parent P in root A (P's payload at 8,000) and in root B (at
    // 2,000). The window's latest X row is B's; it has two placements.
    const rootB = id(4);
    const { repairs, counts } = planRepairs([
      nested({
        rootTxId: rootB,
        parent: { ...parent, parentId: rootB },
        parentRootTxId: rootB,
        placements: 2,
      }),
    ]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.unproven.duplicate_placement, 1);
  });

  it('writes nothing when the parent has placements in more than one root', () => {
    const { repairs, counts } = planRepairs([nested({ parentPlacements: 2 })]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.unproven.duplicate_placement, 1);
  });

  it('never takes a base from a parent row in another root', () => {
    const { repairs, counts } = planRepairs([
      nested({ parentRootTxId: id(4) }),
    ]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.unproven.parent_other_root, 1);
  });

  it('leaves absolute offsets under a 0 as they are', () => {
    // Read as absolute it lies in the payload; read as relative it runs past.
    const { repairs, counts } = planRepairs([
      nested({ offset: 49000, dataOffset: 49300, size: 2300, dataSize: 2000 }),
    ]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.absolute, 1);
  });

  it('leaves an item already placed by its root_parent_offset', () => {
    const { repairs, counts } = planRepairs([
      nested({ rootParentOffset: 2000 }),
    ]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.placed, 1);
  });

  it('never touches a root_parent_offset that disagrees with the parent', () => {
    const { repairs, counts } = planRepairs([
      nested({ rootParentOffset: 1234 }),
    ]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.unproven.inconsistent, 1);
  });

  it('leaves an item whose parent is not in the index', () => {
    const { repairs, counts } = planRepairs([nested({ parent: undefined })]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.unproven.no_parent, 1);
  });

  it('leaves an item deeper than one level', () => {
    const { repairs, counts } = planRepairs([
      nested({ parent: { ...parent, parentId: id(3) } }),
    ]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.unproven.deep, 1);
  });

  it('leaves offsets that cannot frame an item', () => {
    const { repairs, counts } = planRepairs([nested({ size: 5 })]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.unproven.layout, 1);
  });

  it('ignores top-level items', () => {
    const { repairs, counts } = planRepairs([
      nested({ parentId: ROOT, parent: undefined }),
    ]);
    assert.deepEqual(repairs, []);
    assert.equal(counts.nested, 0);
  });
});

describe('buildRepairInsert', () => {
  const columns = [
    'height',
    'block_transaction_index',
    'is_data_item',
    'id',
    'parent_id',
    'inserted_at',
    'root_parent_offset',
  ];

  it('copies every column, rewriting only root_parent_offset and inserted_at', () => {
    const sql = buildRepairInsert(columns);
    assert.match(
      sql,
      /INSERT INTO transactions \(`height`, `block_transaction_index`, `is_data_item`, `id`, `parent_id`, `inserted_at`, `root_parent_offset`\)/,
    );
    assert.match(
      sql,
      /latest\.`parent_id`, now\(\), transform\(hex\(latest\.id\)/,
    );
    // Only versions that still hold 0 under the planned parent and root.
    assert.match(sql, /WHERE latest\.root_parent_offset = 0/);
    assert.match(
      sql,
      /hex\(latest\.root_transaction_id\) = transform\(hex\(latest\.id\), \{ids:Array\(String\)\}, \{roots:Array\(String\)\}/,
    );
    assert.match(sql, /LIMIT 1 BY height, block_transaction_index, id/);
    // Exactly the planned storage keys, not every version of the id.
    assert.match(
      sql,
      /AND \(height, block_transaction_index, id\) IN \(\s*SELECT t\.1, toUInt16\(t\.2\), unhex\(t\.3\)/,
    );
    assert.match(
      sql,
      /arrayZip\(\s*\{heights:Array\(UInt32\)\}, \{btis:Array\(UInt32\)\}, \{ids:Array\(String\)\}/,
    );
    assert.doesNotMatch(sql, /AND id IN/);
    // No aliases in the outer SELECT that its WHERE could resolve to.
    const outer = sql.slice(sql.indexOf('SELECT'), sql.indexOf('FROM ('));
    assert.doesNotMatch(outer, /\bAS\b/);
  });

  it('refuses a table without the columns it rewrites', () => {
    assert.throws(
      () => buildRepairInsert(['id', 'inserted_at']),
      /root_parent_offset/,
    );
  });

  it('refuses an unexpected column name', () => {
    assert.throws(
      () => buildRepairInsert([...columns, 'x; DROP TABLE t']),
      /Unexpected column name/,
    );
  });
});

/**
 * A reader answering the window query with `windows[n]` on its n-th call,
 * and the written-keys check with `written(params)` (by default, every
 * planned key carries its planned offset).
 */
function fakeReader(
  windows: RepairRow[][],
  written?: (params: Record<string, unknown>) => Record<string, unknown>[],
): ClickHouseQuerier & {
  calls: string[];
} {
  const calls: string[] = [];
  let windowCall = 0;
  const echo = (params: Record<string, unknown>) =>
    (params.ids as string[]).map((key, i) => ({
      [WRITTEN_KEY_FIELDS.id]: key,
      [WRITTEN_KEY_FIELDS.offset]: (params.offsets as number[])[i],
    }));
  const toExport = (row: RepairRow) => ({
    id: row.id.toString('hex'),
    parent_id: row.parentId?.toString('hex') ?? '',
    root_transaction_id: row.rootTxId?.toString('hex') ?? '',
    height: row.height,
    item_offset: row.offset ?? 0,
    item_data_offset: row.dataOffset ?? 0,
    item_size: row.size ?? 0,
    item_data_size: row.dataSize ?? 0,
    root_parent_offset: row.rootParentOffset ?? 0,
    parent_parent_id: row.parent?.parentId?.toString('hex') ?? '',
    parent_data_offset: row.parent?.dataOffset ?? 0,
    parent_data_size: row.parent?.dataSize ?? 0,
    parent_root_parent_offset: row.parent?.rootParentOffset ?? 0,
    block_transaction_index: row.blockTransactionIndex,
    placements: row.placements,
    parent_root_transaction_id: row.parentRootTxId?.toString('hex') ?? '',
    parent_placements: row.parentPlacements ?? 0,
  });
  return {
    calls,
    async query({ query, query_params }) {
      calls.push(query);
      let rows: unknown[];
      if (query.includes('system.columns')) {
        rows = [
          { name: 'id' },
          { name: 'inserted_at' },
          { name: 'root_parent_offset' },
        ];
      } else if (query === WRITTEN_KEYS_QUERY) {
        rows = (written ?? echo)(query_params ?? {});
      } else {
        assert.equal(query, REPAIR_WINDOW_QUERY);
        rows = (windows[windowCall++] ?? []).map(toExport);
      }
      return {
        async *stream() {
          yield rows.map((r) => ({
            text: JSON.stringify(r),
            json: <T>() => r as T,
          }));
        },
      };
    },
    async close() {},
  };
}

function fakeWriter(): ClickHouseCommander & {
  commands: string[];
  idBatches: string[][];
  params: Record<string, unknown>[];
} {
  const commands: string[] = [];
  const idBatches: string[][] = [];
  const params: Record<string, unknown>[] = [];
  return {
    commands,
    idBatches,
    params,
    async command({ query, query_params }) {
      commands.push(query);
      if (query_params?.ids !== undefined) {
        idBatches.push(query_params.ids as string[]);
        params.push(query_params);
      }
      return {};
    },
    async close() {},
  };
}

const runOptions = {
  from: 1_500_000,
  to: 1_500_999,
  windowBlocks: 1000,
  optimize: true,
  maxRowsPerWindow: 10,
};

describe('WRITTEN_KEYS_QUERY', () => {
  it('never aliases an output to a column name its WHERE or GROUP BY uses', () => {
    // ClickHouse substitutes an output alias for the bare column
    // (prefer_column_name_to_alias=0): `hex(id) AS id` would compare hex
    // text with binary planned ids and match nothing.
    const aliases = [
      ...WRITTEN_KEYS_QUERY.matchAll(/\bAS\s+[`"]?(\w+)[`"]?/gi),
    ].map((m) => m[1]);
    // The decoder reads exactly the names the query outputs.
    assert.ok(aliases.includes(WRITTEN_KEY_FIELDS.id));
    assert.ok(aliases.includes(WRITTEN_KEY_FIELDS.offset));
    for (const column of [
      'id',
      'height',
      'block_transaction_index',
      'is_data_item',
      'root_parent_offset',
      'inserted_at',
    ]) {
      assert.ok(!aliases.includes(column), `aliased as ${column}`);
    }
  });
});

describe('runNestedOffsetRepair', () => {
  it('writes nothing in a dry run', async () => {
    const writer = fakeWriter();
    const result = await runNestedOffsetRepair({
      reader: fakeReader([[nested({})]]),
      writer,
      log,
      options: { ...runOptions, apply: false },
    });
    assert.equal(result.counts.repair, 1);
    assert.deepEqual(writer.commands, []);
  });

  it('writes, re-plans the window, then optimizes the partition', async () => {
    const writer = fakeWriter();
    const result = await runNestedOffsetRepair({
      reader: fakeReader([[nested({})], [nested({ rootParentOffset: 2000 })]]),
      writer,
      log,
      options: { ...runOptions, apply: true },
    });
    assert.equal(writer.commands.length, 2);
    assert.match(writer.commands[0], /^\s*INSERT INTO transactions/);
    assert.equal(
      writer.commands[1],
      'OPTIMIZE TABLE transactions PARTITION 15 FINAL',
    );
    assert.equal(result.remainingAfterApply, 0);
    assert.deepEqual(result.partitionsOptimized, [15]);
  });

  it('writes a window in batches of at most insertBatchSize items', async () => {
    const writer = fakeWriter();
    const many = Array.from({ length: 5 }, (_, i) =>
      nested({ id: id(200 + i) }),
    );
    const fixed = many.map((row) => ({ ...row, rootParentOffset: 2000 }));
    const result = await runNestedOffsetRepair({
      reader: fakeReader([many, fixed]),
      writer,
      log,
      options: { ...runOptions, apply: true, insertBatchSize: 2 },
    });
    assert.deepEqual(
      writer.idBatches.map((b) => b.length),
      [2, 2, 1],
    );
    assert.equal(new Set(writer.idBatches.flat()).size, 5);
    assert.equal(writer.commands.length, 4);
    assert.equal(result.remainingAfterApply, 0);
  });

  it('fails when a written window still needs repair', async () => {
    await assert.rejects(
      runNestedOffsetRepair({
        reader: fakeReader([[nested({})], [nested({})]]),
        writer: fakeWriter(),
        log,
        options: { ...runOptions, apply: true },
      }),
      /still need repair/,
    );
  });

  it("sends each placement's full storage key and root with the insert", async () => {
    const writer = fakeWriter();
    await runNestedOffsetRepair({
      reader: fakeReader([[nested({})], [nested({ rootParentOffset: 2000 })]]),
      writer,
      log,
      options: { ...runOptions, apply: true },
    });
    const sent = writer.params[0];
    assert.deepEqual(sent.heights, [1_500_000]);
    assert.deepEqual(sent.btis, [7]);
    assert.deepEqual(sent.ids, [hex(id(9))]);
    assert.deepEqual(sent.roots, [hex(ROOT)]);
    assert.deepEqual(sent.parents, [hex(PARENT)]);
    assert.deepEqual(sent.offsets, [2000]);
  });

  it('fails when a written key does not carry its planned offset', async () => {
    await assert.rejects(
      runNestedOffsetRepair({
        reader: fakeReader(
          [[nested({})], [nested({ rootParentOffset: 2000 })]],
          (params) =>
            (params.ids as string[]).map((key) => ({
              [WRITTEN_KEY_FIELDS.id]: key,
              [WRITTEN_KEY_FIELDS.offset]: 0,
            })),
        ),
        writer: fakeWriter(),
        log,
        options: { ...runOptions, apply: true },
      }),
      /1 of 1 written keys lack their offset/,
    );
  });

  it('optimizes every partition in the range on a retry with nothing to write', async () => {
    const writer = fakeWriter();
    const result = await runNestedOffsetRepair({
      reader: fakeReader([[nested({ rootParentOffset: 2000 })], []]),
      writer,
      log,
      options: {
        ...runOptions,
        from: 1_499_000,
        to: 1_500_999,
        apply: true,
      },
    });
    assert.equal(result.counts.repair, 0);
    assert.deepEqual(writer.idBatches, []);
    assert.deepEqual(writer.commands, [
      'OPTIMIZE TABLE transactions PARTITION 14 FINAL',
      'OPTIMIZE TABLE transactions PARTITION 15 FINAL',
    ]);
    assert.deepEqual(result.partitionsOptimized, [14, 15]);
  });

  it('refuses a window larger than the cap, before writing it', async () => {
    const writer = fakeWriter();
    const many = Array.from({ length: 11 }, (_, i) =>
      nested({ id: id(100 + i) }),
    );
    await assert.rejects(
      runNestedOffsetRepair({
        reader: fakeReader([many]),
        writer,
        log,
        options: { ...runOptions, apply: true },
      }),
      /more than --max-rows-per-window/,
    );
    assert.deepEqual(writer.commands, []);
  });
});

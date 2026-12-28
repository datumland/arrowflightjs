import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { CompressionType, compressionRegistry, Table, tableToIPC } from 'apache-arrow';
import { parseIPCMessages, flightDataToBatches, flightDataToTable } from './ipc.js';
import { rowsToTable, tableToRows } from './convert.js';
import type { FlightData } from './generated/Flight.js';

function toFlightData(ipc: Uint8Array): FlightData[] {
  return [...parseIPCMessages(ipc)].map(({ header, body }) => ({
    flightDescriptor: undefined,
    dataHeader: header,
    appMetadata: new Uint8Array(),
    dataBody: body,
  }));
}

/** Split a Table into FlightData messages, mirroring what a DoGet server sends. */
function tableToFlightData(table: Table): FlightData[] {
  return toFlightData(tableToIPC(table));
}

describe('flightDataToTable', () => {
  it('round-trips rows through the FlightData framing', () => {
    const rows = [
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
      { id: 3, name: 'Carol' },
    ];

    const messages = tableToFlightData(rowsToTable(rows));
    const table = flightDataToTable(messages);

    assert.deepEqual(tableToRows(table), rows);
  });

  it('round-trips a multi-column table with its schema and values', () => {
    const rows = [{ int: 1, float: 1.5, str: 'a', bool: true }];

    const table = flightDataToTable(tableToFlightData(rowsToTable(rows)));

    assert.equal(table.numRows, 1);
    assert.equal(table.numCols, 4);
    assert.deepEqual(tableToRows(table), rows);
  });

  it('pads data_header whose length is not a multiple of 8', () => {
    const rows = [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }];
    // Simulate a server that sends an unpadded data_header. Appending bytes makes the
    // length non-8-aligned; trailing bytes are ignored by the flatbuffer reader, so
    // this exercises the header padding without risk of corrupting the message.
    const messages = tableToFlightData(rowsToTable(rows)).map((m) => ({
      ...m,
      dataHeader: Buffer.concat([Buffer.from(m.dataHeader), Buffer.alloc(5)]),
    }));

    assert.deepEqual(tableToRows(flightDataToTable(messages)), rows);
  });

  it('reassembles a multi-record-batch stream', () => {
    const batchA = tableToFlightData(rowsToTable([{ id: 1 }, { id: 2 }]));
    const batchB = tableToFlightData(rowsToTable([{ id: 3 }, { id: 4 }]));
    // Same schema, so reuse the first schema message and append both batch messages.
    const combined = [...batchA, batchB[batchB.length - 1]];

    const table = flightDataToTable(combined);

    assert.deepEqual(tableToRows(table), [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
  });

  it('round-trips nested structs and null cells', () => {
    const rows = [
      { id: 1, meta: { a: 1, nested: { x: 10 } } },
      { id: 2, meta: { a: 2, nested: { x: 20 } } },
      { id: 3, meta: null },
    ];

    const table = flightDataToTable(tableToFlightData(rowsToTable(rows)));

    assert.deepEqual(tableToRows(table), rows);
  });

  it('skips app-metadata-only frames (empty dataHeader)', () => {
    const rows = [{ id: 1 }, { id: 2 }];
    const messages = tableToFlightData(rowsToTable(rows));

    const withMetaFrame: FlightData[] = [
      { flightDescriptor: undefined, dataHeader: new Uint8Array(), appMetadata: Buffer.from('meta'), dataBody: new Uint8Array() },
      ...messages,
    ];

    assert.deepEqual(tableToRows(flightDataToTable(withMetaFrame)), rows);
  });

  it('throws when no message carries Arrow data', () => {
    const metaOnly: FlightData[] = [
      { flightDescriptor: undefined, dataHeader: new Uint8Array(), appMetadata: Buffer.from('meta'), dataBody: new Uint8Array() },
    ];

    assert.throws(() => flightDataToTable(metaOnly), /no data received/i);
    assert.throws(() => flightDataToTable([]), /no data received/i);
  });
});

describe('flightDataToBatches', () => {
  /** Yield the messages one by one, recording how many were read and whether the stream was closed. */
  function source(messages: FlightData[], error?: Error) {
    const state = { read: 0, closed: false };
    async function* stream() {
      try {
        for (const message of messages) {
          state.read++;
          yield message;
        }
        if (error) throw error;
      } finally {
        state.closed = true;
      }
    }
    return { state, stream: stream() };
  }

  function repeatedBatches(count: number): FlightData[] {
    const [schema, batch] = tableToFlightData(rowsToTable([{ id: 1 }, { id: 2 }]));
    return [schema, ...Array.from({ length: count }, () => batch)];
  }

  it('yields one record batch per batch message', async () => {
    const { state, stream } = source(repeatedBatches(3));

    const rows = [];
    for await (const batch of flightDataToBatches(stream)) {
      rows.push(tableToRows(new Table([batch])));
    }

    assert.deepEqual(rows, Array.from({ length: 3 }, () => [{ id: 1 }, { id: 2 }]));
    assert.equal(state.closed, true);
  });

  it('closes the source when iteration stops early', async () => {
    const { state, stream } = source(repeatedBatches(20));

    for await (const _ of flightDataToBatches(stream)) break;

    assert.equal(state.closed, true);
    assert.ok(state.read < 20, `read ${state.read} messages`);
  });

  it('throws a source error raised after some batches', async () => {
    const { stream } = source(repeatedBatches(3), new Error('connection lost'));

    let received = 0;
    await assert.rejects(async () => {
      for await (const _ of flightDataToBatches(stream)) received++;
    }, /connection lost/);

    assert.ok(received > 0);
  });

  it('yields one empty batch with the schema when there are no rows', async () => {
    const { stream } = source(repeatedBatches(0));

    const batches = [];
    for await (const batch of flightDataToBatches(stream)) batches.push(batch);

    assert.equal(batches.length, 1);
    assert.equal(batches[0].numRows, 0);
    assert.deepEqual(batches[0].schema.names, ['id']);
  });

  it('throws when no message carries Arrow data', async () => {
    const { stream } = source([]);

    await assert.rejects(flightDataToBatches(stream).next(), /no data received/i);
  });
});

describe('ZSTD', { skip: typeof zlib.zstdCompressSync !== 'function' }, () => {
  const rows = Array.from({ length: 500 }, (_, id) => ({ id, name: 'repeated value' }));

  function compressed(): FlightData[] {
    const registered = compressionRegistry.get(CompressionType.ZSTD)!;
    compressionRegistry.set(CompressionType.ZSTD, {
      ...registered,
      encode: (data) => zlib.zstdCompressSync(data),
    });
    try {
      return toFlightData(tableToIPC(rowsToTable(rows), 'stream', CompressionType.ZSTD));
    } finally {
      compressionRegistry.set(CompressionType.ZSTD, registered);
    }
  }

  it('decodes compressed data into a table', () => {
    assert.deepEqual(tableToRows(flightDataToTable(compressed())), rows);
  });

  it('decodes compressed data into batches', async () => {
    async function* stream() {
      yield* compressed();
    }

    const received = [];
    for await (const batch of flightDataToBatches(stream())) {
      received.push(...tableToRows(new Table([batch])));
    }

    assert.deepEqual(received, rows);
  });
});

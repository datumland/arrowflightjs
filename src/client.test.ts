import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'nice-grpc';
import type { Server } from 'nice-grpc';
import { tableToIPC } from 'apache-arrow';
import { FlightClient } from './client.js';
import { rowsToTable } from './convert.js';
import { parseIPCMessages } from './ipc.js';
import { FlightServiceDefinition } from './generated/Flight.js';

const VALUE_LENGTH = 5 * 1024 * 1024;

const DoGetDefinition = {
  ...FlightServiceDefinition,
  methods: { doGet: FlightServiceDefinition.methods.doGet },
};

describe('FlightClient', () => {
  let server: Server;
  let address: string;
  let endlessCall: AbortSignal;

  before(async () => {
    const table = rowsToTable([{ value: 'x'.repeat(VALUE_LENGTH) }]);
    const messages = [...parseIPCMessages(tableToIPC(table))].map(({ header, body }) => ({
      dataHeader: header,
      dataBody: body,
    }));

    server = createServer({ 'grpc.max_send_message_length': -1 });
    server.add(DoGetDefinition, {
      async *doGet({ ticket }, context) {
        yield* messages;
        if (Buffer.from(ticket).toString() === 'endless') {
          endlessCall = context.signal;
          while (!context.signal.aborted) yield messages[messages.length - 1];
        }
      },
    });
    address = `127.0.0.1:${await server.listen('127.0.0.1:0')}`;
  });

  after(() => server.forceShutdown());

  it('rejects a message above the default 4 MiB limit', async () => {
    const client = new FlightClient(address);

    await assert.rejects(client.get(Buffer.from('large')).execute(), /larger than max/i);

    await client.close();
  });

  it('accepts a larger message with maxReceiveMessageLength', async () => {
    const client = new FlightClient(address, { maxReceiveMessageLength: -1 });

    const result = await client.get(Buffer.from('large')).execute();

    assert.equal((result.rows()[0].value as string).length, VALUE_LENGTH);
    await client.close();
  });

  it('cancels the call when batches() is left early', { timeout: 10_000 }, async () => {
    const client = new FlightClient(address, { maxReceiveMessageLength: -1 });

    for await (const _ of client.get(Buffer.from('endless')).batches()) break;

    if (!endlessCall.aborted) await once(endlessCall, 'abort');
    await client.close();
  });
});

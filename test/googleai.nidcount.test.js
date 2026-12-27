import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiModeClient, NidExpiredError, configureEngine } from '../src/adapters/googleai/engine/aimodeClient.js';

const NOTICE = 'Your session timed out. Refreshing the page should fix that.';

test('auto mode saves a count when the NID-deleted text is the timeout notice', async () => {
  configureEngine({ DELETE_NID_COOKIE: 'true', NID_DELETE_MODE: 'batch', NID_RESET_EVERY_BATCHES: '0', NID_DELETED_TEXT: NOTICE });
  const client = new AiModeClient();
  client.chats.set('chat', { id: 'chat', page: {} });
  client.readNidBaseline = async () => null;
  client.submitMessage = async () => 0;
  client.deleteNidCookie = async () => {};
  client.waitForCompletionMarker = async () => { throw new NidExpiredError(); };
  client.messagesSinceNidReset = 4;

  await assert.rejects(client.sendMessage('chat', 'hello'), NidExpiredError);
  assert.equal(client.nidCount(), 4);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createJournal } from '../app/io.mjs';

test('workspace journal reclaims an owner from an earlier Linux boot only for the same deployment', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'preparer-journal-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const instanceId = randomUUID();
  const options = { instanceId, recoverPreviousBoot: true };
  const journal = await createJournal(root, options);
  const id = randomUUID();
  const record = { status: 'complete' };
  await journal.write('operations', id, record);
  const lock = path.join(root, 'service-owner.json');
  const actualOwner = JSON.parse(await fs.readFile(lock, 'utf8'));
  await assert.rejects(createJournal(root, options), { code: 'LOCK_BUSY' });
  await journal.close();

  const previousOwner = { ...actualOwner, processIdentity: { ...actualOwner.processIdentity, bootId: randomUUID() } };
  for (const [owner, settings] of [
    [previousOwner, { instanceId }],
    [{ ...previousOwner, instanceId: randomUUID() }, options],
    [{ ...actualOwner, processIdentity: { ...actualOwner.processIdentity, pidNamespace: 'pid:[1]' } }, options],
  ]) {
    const bytes = JSON.stringify(owner);
    await fs.writeFile(lock, bytes);
    await assert.rejects(createJournal(root, settings), { code: 'LOCK_BUSY' });
    assert.equal(await fs.readFile(lock, 'utf8'), bytes);
  }

  await fs.writeFile(lock, JSON.stringify(previousOwner));
  const reopened = await createJournal(root, options);
  try { assert.deepEqual(await reopened.read('operations', id), record); }
  finally { await reopened.close(); }
});

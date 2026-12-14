// Standalone PostgreSQL verification, run with @electric-sql/pglite available.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { actor, load, request } = require('./fixtures/return-route');

test('upgrade and undo preserve history, reject stale corrections and export only current returns', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = {
    async query(sql, params) {
      const result = params ? await db.query(sql, params) : (await db.exec(sql)).at(-1);
      return {...result, rowCount: result.affectedRows || result.rows.length};
    },
    connect: async () => ({query: pool.query, release() {}}),
  };

  // Exercise both fresh setup and an upgrade from the unmodified return ledger.
  await load('_ensureSchema', pool).ensureSchema();
  await db.exec(`
    ALTER TABLE return_events DROP COLUMN voided_at, DROP COLUMN voided_by;
    INSERT INTO rental_agreements (signer_first, signer_last, signed_at, status, returned_at, note)
      VALUES ('Test', 'First', now(), 'RETURNED', '2026-01-07', 'keep agreement note'),
             ('Test', 'Second', now(), 'RETURNED', '2026-01-07', null);
    INSERT INTO return_events (agreement_id, returned_at, returned_by, notes, exported_at)
      VALUES (1, '2026-01-07', 'kiosk', 'original comment', '2026-01-08'),
             (2, '2026-01-07', 'kiosk', 'unrelated', null);
  `);
  const {ensureSchema} = load('_ensureSchema', pool);
  await ensureSchema();
  await load('_ensureSchema', {...pool, connect() { throw Error('schema should be ready'); }}).ensureSchema();
  const route = name => load(name, pool, undefined, ensureSchema);
  const post = body => request(route('rentals-return'), {body});
  const get = (name, query) => request(route(name), {method: 'GET', query});
  const list = async status => (await get('rentals-outstanding', {status, name: 'Test First'})).body.rentals;
  const csv = async () => (await get('returns-export', {from: '2026-01-07', to: '2026-01-07'})).csv;
  const undo = {action: 'undo', agreementId: '1', returnEventId: '1'};
  assert.equal(String((await list('RETURNED'))[0].return_event_id), '1');
  assert.match(await csv(), /original comment/);
  assert.equal((await post({...undo, returnEventId: '2'})).statusCode, 409);
  assert.equal((await post(undo)).statusCode, 200);
  assert.equal((await post(undo)).statusCode, 409);
  assert.equal((await list('RETURNED')).length, 0);
  const [out] = await list('OUT');
  assert.equal(out.returned_at, null);
  assert.equal(out.return_event_id, null);
  assert.equal(out.note, 'keep agreement note');
  const [history] = (await db.query('SELECT * FROM return_events WHERE id = 1')).rows;
  assert.equal(history.returned_by, 'kiosk');
  assert.equal(history.notes, 'original comment');
  assert.ok(history.exported_at && history.voided_at && history.returned_at);
  assert.equal(history.voided_by, actor);
  assert.doesNotMatch(await csv(), /original comment/);
  assert.match(await csv(), /unrelated/);

  const actual = await post({agreementId: 1, returnDate: '2026-01-07', comment: 'actual return'});
  assert.equal(actual.statusCode, 200);
  assert.equal((await post(undo)).statusCode, 409, 'stale action on same-date re-return');
  assert.equal(String((await list('ALL'))[0].return_event_id), '3');
  assert.match(await csv(), /actual return/);
  assert.doesNotMatch(await csv(), /original comment/);

  await db.exec("UPDATE return_events SET returned_at='2026-01-08' WHERE id=3");
  assert.equal((await list('RETURNED'))[0].return_event_id, null);
  assert.equal((await post({...undo, returnEventId: 3})).statusCode, 409);
  await db.exec("INSERT INTO return_events(agreement_id, returned_at) VALUES(1,'2026-01-07')");
  assert.equal((await list('RETURNED'))[0].return_event_id, null);
  assert.equal((await post({...undo, returnEventId: 4})).statusCode, 409, 'ambiguous ledger');
  assert.equal((await list('OUT')).length, 0);
});

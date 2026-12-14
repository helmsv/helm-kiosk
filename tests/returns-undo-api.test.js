const test = require('node:test');
const assert = require('node:assert/strict');
const { actor, load, request } = require('./fixtures/return-route');

const undo = { action: 'undo', agreementId: '42', returnEventId: '9007199254740993' };

test('undo verifies staff first and rejects missing or unverified audit identity', async () => {
  for (const status of [401, 403, 503]) {
    const handler = load('rentals-return', null, async () => { throw Object.assign(Error('Denied'), {status}); });
    const res = await request(handler, {body: undo});
    assert.equal(res.statusCode, status);
    assert.equal(res.headers['Cache-Control'], 'private, no-store');
  }
  const res = await request(load('rentals-return', null), {body: undo, headers: {}});
  assert.equal(res.statusCode, 403);
});

test('invalid actions and malformed, lossy or missing IDs never reach the database', async () => {
  const handler = load('rentals-return', null);
  assert.equal((await request(handler, {method: 'GET', body: undo})).statusCode, 405);
  for (const value of [null, undefined, true, -1, 0, 1.3, 9007199254740992, '9223372036854775808', '2e2', ' 1', '01', ['1']]) {
    for (const key of ['agreementId', 'returnEventId']) {
      assert.equal((await request(handler, {body: {...undo, [key]: value}})).statusCode, 400);
    }
  }
  for (const body of ['{', null, {...undo, action: 'bad', returnDate: '2026-01-01'}]) {
    assert.equal((await request(handler, {body})).statusCode, 400);
  }
});

function poolFixture({status = 'RETURNED', eventCount = 1, fail = false} = {}) {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push(params ? [sql, params] : [sql]);
      if (sql.includes('FOR UPDATE')) return {rowCount: status ? 1 : 0, rows: [{status}]};
      if (sql.includes('UPDATE return_events')) return {rowCount: eventCount};
      if (sql.includes('UPDATE rental_agreements')) {
        if (fail) throw Error('private SQL details');
        return {rowCount: 1, rows: [{id: '42', status: 'OUT', returned_at: null}]};
      }
    },
    release() { calls.push(['release']); },
  };
  return {calls, handler: load('rentals-return', {connect: async () => client})};
}

test('undo serializes with returns, preserves full event ID and uses the authenticated subject', async () => {
  const {handler, calls} = poolFixture();
  const res = await request(handler, {body: JSON.stringify({...undo, voidedBy: 'spoofed'})});
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.agreement.status, 'OUT');
  assert.equal(res.body.agreement.returned_at, null);
  assert.doesNotMatch(JSON.stringify(res.body), /voided_by|aaaabbbb/);
  assert.equal(calls[0][0], 'BEGIN');
  assert.match(calls[1][0], /FOR UPDATE/);
  assert.deepEqual(Array.from(calls[2][1]), [undo.agreementId, undo.returnEventId, actor]);
  assert.match(calls[2][0], /voided_at IS NULL/);
  assert.match(calls[3][0], /status = 'OUT', returned_at = NULL/);
  assert.deepEqual(calls.slice(-2), [['COMMIT'], ['release']]);
});

test('unmatched, stale and failed corrections roll back and release the connection', async () => {
  for (const [scenario, expected] of [[{status: null}, 404], [{status: 'OUT'}, 409], [{eventCount: 0}, 409], [{fail: true}, 500]]) {
    const {handler, calls} = poolFixture(scenario);
    const res = await request(handler, {body: undo});
    assert.equal(res.statusCode, expected);
    assert.doesNotMatch(res.body.error, /private SQL/);
    assert.deepEqual(calls.slice(-2), [['ROLLBACK'], ['release']]);
    assert.equal(calls.some(([sql]) => sql.includes('UPDATE rental_agreements')), expected === 500);
  }
});

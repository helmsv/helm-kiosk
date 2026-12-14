const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../returns.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const agreementId = '17', returnEventId = '9007199254740993';
const returned = { id: agreementId, signer_first: 'Test', signer_last: 'Renter',
  status: 'RETURNED', returned_at: '2026-10-01T00:00:00.000Z', return_event_id: returnEventId };
const success = { ok: true, json: async () => ({ agreement: { id: agreementId, status: 'OUT', returned_at: null } }) };

class Element extends EventTarget {
  value = '';
  textContent = '';
  open = false;
  isConnected = true;
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event('close')); }
  click() { this.dispatchEvent(new Event('click')); }
  setAttribute() {}
  querySelectorAll() { return []; }
  replaceChildren() {}
}

function harness(post = async () => success, rentals = []) {
  const nodes = Object.fromEntries([...html.matchAll(/\bid="(\w+)"/g)].map(m => [m[1], new Element()]));
  const window = new EventTarget(), calls = [], rows = [];
  const document = Object.assign(new EventTarget(), {
    getElementById: id => nodes[id],
    createElement: () => new Element(),
  });
  nodes.rows.appendChild = row => rows.push(row);
  nodes.statusFilter.value = 'RETURNED';
  const button = Object.assign(new Element(), {
    dataset: { id: agreementId, eventId: returnEventId },
    closest: () => ({ querySelector: selector => ({
      textContent: selector.includes('Signer') ? 'Test <Renter>' : '10/1/26'
    }) }),
  });
  const StaffSession = { isReady: () => true, fetch: async (url, options) => {
    calls.push({ url, options });
    return options.method === 'POST' ? post() : { ok: true, json: async () => ({ rentals }) };
  } };
  const context = { window, document, StaffSession, AbortController, URLSearchParams };
  vm.runInNewContext(script, context);
  return { nodes, button, calls, rows, search: context.search, undo: () => context.doUndo(button),
    end: () => window.dispatchEvent(new Event('staff-session-ended')) };
}

test('only a RETURNED agreement with a matching event offers an undo action', async () => {
  const { search, rows } = harness(undefined, [returned, { ...returned, status: 'OUT' },
    { ...returned, return_event_id: null }, { ...returned, return_event_id: '1" autofocus' }]);
  await search();
  assert.match(rows[0].innerHTML, /data-action="undo" data-id="17" data-event-id="9007199254740993">Undo return/);
  assert.match(rows[1].innerHTML, /data-action="return"/);
  for (const row of rows.slice(1)) assert.doesNotMatch(row.innerHTML, /data-action="undo"|autofocus/);
  assert.match(rows[2].innerHTML, /Undo unavailable/);
});

test('undo defaults to Cancel and clears all private details on dismissal or session change', async () => {
  assert.match(html, /id="cancelUndoBtn" autofocus/);
  const { undo, nodes, calls, end } = harness();
  for (const cancel of [() => nodes.cancelUndoBtn.click(), () => nodes.undoDialog.close(),
    () => nodes.undoDialog.dispatchEvent(new Event('cancel')), end]) {
    const pending = undo();
    assert.equal(nodes.undoDialog.open, true);
    assert.match(nodes.undoSummary.textContent, /Test <Renter>.*#17.*10\/1\/26/);
    cancel();
    await pending;
    assert.equal(nodes.undoDialog.open, false);
    assert.equal(nodes.undoSummary.textContent, '');
    nodes.confirmUndoBtn.click();
  }
  assert.equal(calls.length, 0);
});

test('confirming twice sends one exact undo and refreshes the selected filter before showing success', async () => {
  const { undo, nodes, calls } = harness();
  const pending = undo();
  nodes.confirmUndoBtn.click();
  nodes.confirmUndoBtn.click();
  await pending;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/rentals-return');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].options.body), { action: 'undo', agreementId, returnEventId });
  assert.equal(calls[1].url, '/api/rentals-outstanding?status=RETURNED');
  assert.match(nodes.toast.textContent, /#17 is now OUT/);
  assert.match(nodes.rows.innerHTML, /No records found/);
});

test('stale and lost replies re-read status without automatically retrying the write', async () => {
  for (const post of [async () => ({ ok: false, status: 409 }), async () => { throw Error('lost reply'); },
    async () => ({ ok: true, json: async () => ({ agreement: returned }) })]) {
    const { undo, nodes, calls } = harness(post);
    const pending = undo();
    nodes.confirmUndoBtn.click();
    await pending;
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, '/api/rentals-outstanding?status=RETURNED');
    assert.match(nodes.toast.textContent, /Check the current/);
    assert.doesNotMatch(nodes.toast.textContent, /now OUT/);
  }
});

test('a response from the previous staff session cannot refresh rows or restore private data', async () => {
  let resolveReply;
  const reply = new Promise(resolve => { resolveReply = resolve; });
  const { undo, nodes, calls, end } = harness(() => reply);
  const pending = undo();
  nodes.confirmUndoBtn.click();
  await new Promise(resolve => setImmediate(resolve));
  end();
  resolveReply(success);
  await pending;
  assert.equal(calls.length, 1);
  assert.equal(nodes.toast.textContent, 'Staff sign-in is required.');
  assert.equal(nodes.undoSummary.textContent, '');
});

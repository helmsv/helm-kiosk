const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const actor = 'aaaabbbb-cccc-4ddd-8eee-111122223333';
const token = 'Bearer synthetic.' + Buffer.from(JSON.stringify({ sub: actor })).toString('base64url') + '.synthetic';

// Load the real API logic with no access to a network, credentials or production pool.
function load(name, pool, authorize = async () => true, ensureSchema = async () => {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../api', name + '.js'), 'utf8'), {
    module, Buffer, require(dependency) {
      if (dependency === './_db') return { getPool: () => pool };
      if (dependency === './_ensureSchema') return { ensureSchema };
      if (dependency === '../lib/staff-auth') return { requireStaff: authorize };
      if (dependency === 'node:perf_hooks') return require(dependency);
      throw Error('Unexpected dependency: ' + dependency);
    },
  });
  return module.exports;
}

async function request(handler, input) {
  const res = {
    headers: {}, csv: '',
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; },
    write(text) { this.csv += text; },
    end(text) { if (text) this.body = JSON.parse(text); },
  };
  await handler({ method: 'POST', headers: { authorization: token }, ...input }, res);
  return res;
}

module.exports = { actor, load, request };

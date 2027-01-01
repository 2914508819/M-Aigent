import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read=(p)=>fs.readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('3.7.9 device-env cases skip honestly on embedded Android',()=>{
 for(const f of ['tests/magpie-runtime.test.mjs','tests/own-bridge.test.mjs','tests/v333-batch.test.mjs','tests/v372-ephemeral-session.test.mjs'])
  assert.match(read(f),/MAIGENT_EMBEDDED_ANDROID==='1'\?test\.skip:test/);
 assert.equal(JSON.parse(read('package.json')).version,'3.7.9');
});

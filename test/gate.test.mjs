import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixture,encodeGlb} from '../examples/make-fixtures.mjs';
import {evaluateAsset,createReceipt,verifyReceipt} from '../src/receipt.mjs';
const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
async function run(...args){
 return new Promise((resolve,reject)=>{
   const p=spawn(process.execPath,[cli,...args],{stdio:['ignore','pipe','pipe']});let stdout='',stderr='';
   p.stdout.on('data',d=>stdout+=d);p.stderr.on('data',d=>stderr+=d);p.on('error',reject);p.on('close',code=>resolve({code,stdout,stderr}));
 });
}
async function setup(t,args={}){
 const dir=await mkdtemp(join(tmpdir(),'gltf-receipt-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const asset=join(dir,'model.glb'),receipt=join(dir,'model.json');await writeFile(asset,fixture(args));return {dir,asset,receipt};
}
test('real valid GLB: check exit 0, receipt has pinned version/zero errors/clip, verify exit 0',async t=>{
 const {asset,receipt}=await setup(t);let r=await run('check',asset,'--receipt',receipt,'--require-clip','Drift');assert.equal(r.code,0,r.stderr);
 const saved=JSON.parse(await readFile(receipt,'utf8'));assert.equal(saved.officialReport.validatorVersion,'2.0.0-dev.3.10');assert.equal(saved.summary.errors,0);assert.equal(saved.asset.sha256.length,64);assert.deepEqual(saved.metadata.clipNames,['Drift']);
 r=await run('verify',asset,'--receipt',receipt,'--require-clip','Drift');assert.equal(r.code,0,r.stderr);
});
test('real invalid GLB: official error and failure receipt exit 1',async t=>{
 const {asset,receipt}=await setup(t,{invalid:true});const r=await run('check',asset,'--receipt',receipt);assert.equal(r.code,1,r.stderr);const saved=JSON.parse(await readFile(receipt,'utf8'));assert(saved.summary.errors>0);assert.equal(saved.status,'fail');
 const verify=await verifyReceipt(asset,receipt);assert.equal(verify.status,'fail');
});
test('report destination directory (upstream reproduction analogue): invalid cannot pass, temp cleaned',async t=>{
 const {asset,receipt,dir}=await setup(t,{invalid:true});await mkdir(receipt);const r=await run('check',asset,'--receipt',receipt);assert.equal(r.code,2,r.stderr);assert.equal(r.stdout,'');assert(!(await readdir(dir)).some(x=>x.startsWith('.gltf-receipt-')));
});
test('valid asset but missing output directory fails closed',async t=>{
 const {asset,dir}=await setup(t);const r=await run('check',asset,'--receipt',join(dir,'absent','receipt.json'));assert.equal(r.code,2);
});
test('missing input is tool error and no receipt appears',async t=>{
 const {dir,receipt}=await setup(t);const r=await run('check',join(dir,'missing.glb'),'--receipt',receipt);assert.equal(r.code,2);await assert.rejects(readFile(receipt),{code:'ENOENT'});
});
test('existing receipt or symlink cannot be replaced; stale data fails verify',async t=>{
 const {asset,receipt,dir}=await setup(t);await createReceipt(asset,receipt);const old=await readFile(receipt);await writeFile(asset,fixture({clip:'New clip'}));
 await assert.rejects(createReceipt(asset,receipt),{code:'EEXIST'});assert.deepEqual(await readFile(receipt),old);
 await assert.rejects(verifyReceipt(asset,receipt),/Receipt mismatch/);
 const link=join(dir,'link.json');await symlink(receipt,link);await assert.rejects(createReceipt(asset,link),{code:'EEXIST'});assert.deepEqual(await readFile(receipt),old);
});
test('missing or duplicate expected animation names fail independently of validator',async t=>{
 const {asset}=await setup(t);let r=await evaluateAsset(asset,{requiredClips:['Walk']});assert.equal(r.summary.errors,0);assert.equal(r.status,'fail');assert.match(r.policyViolations[0],/found 0/);
 await writeFile(asset,fixture({duplicate:true}));r=await evaluateAsset(asset,{requiredClips:['Drift']});assert.equal(r.status,'fail');assert.match(r.policyViolations[0],/found 2/);
});
test('external core resource is denied and receipt fails',async t=>{
 const {asset,dir}=await setup(t,{external:true});
 // File exists but validator is explicitly forbidden from opening it.
 await writeFile(join(dir,'never-read.bin'),Buffer.alloc(68));const r=await evaluateAsset(asset);
 assert.equal(r.status,'fail');assert(r.policyViolations.some(v=>v.includes('/buffers/0/uri')));
});
test('tampered diagnostic or omitted caller policy fails fresh verification',async t=>{
 const {asset,receipt}=await setup(t);await createReceipt(asset,receipt,{requiredClips:['Drift']});await assert.rejects(verifyReceipt(asset,receipt),/Receipt mismatch/);
 const saved=JSON.parse(await readFile(receipt,'utf8'));saved.summary.warnings=7;await writeFile(receipt,JSON.stringify(saved));await assert.rejects(verifyReceipt(asset,receipt,{requiredClips:['Drift']}),/Receipt mismatch/);
});
test('concurrent writers publish one complete receipt without overwriting',async t=>{
 const {asset,receipt,dir}=await setup(t);const writes=await Promise.allSettled([createReceipt(asset,receipt),createReceipt(asset,receipt)]);
 assert.equal(writes.filter(r=>r.status==='fulfilled').length,1);assert.equal(writes.filter(r=>r.status==='rejected').length,1);
 assert.equal((await verifyReceipt(asset,receipt)).status,'pass');assert(!(await readdir(dir)).some(x=>x.startsWith('.gltf-receipt-')));
});

test('strict warning policy changes result without changing official errors',async t=>{
 const {asset}=await setup(t),bytes=fixture(),len=bytes.readUInt32LE(12);
 const json=JSON.parse(bytes.subarray(20,20+len)),bin=bytes.subarray(20+len+8);
 json.unexpectedFixtureProperty=true;await writeFile(asset,encodeGlb(json,bin));
 const permissive=await evaluateAsset(asset),strict=await evaluateAsset(asset,{strictWarnings:true});
 assert.equal(permissive.summary.errors,0);assert(permissive.summary.warnings>0);
 assert.equal(permissive.status,'pass');assert.equal(strict.status,'fail');
});

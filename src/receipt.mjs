import validator from 'gltf-validator';
import {open,link,unlink} from 'node:fs/promises';
import {constants} from 'node:fs';
import {dirname,join,basename} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {TextDecoder} from 'node:util';

export const MAX_ASSET_BYTES=32*1024*1024;
const MAX_RECEIPT_BYTES=8*1024*1024;
const EXPECTED_VALIDATOR='2.0.0-dev.3.10';
const digest=b=>createHash('sha256').update(b).digest('hex');

async function readRegularFile(path,max) {
  // Open nonblocking so a named pipe cannot trap CI. Do not read nonregular inputs.
  const f=await open(path,constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    const st=await f.stat();
    if(!st.isFile())throw new Error('Expected a regular file: '+path);
    if(st.size<=0||st.size>max)throw new Error('File empty or over size limit: '+path);
    const data=Buffer.alloc(st.size);
    let done=0;
    while(done<data.length){
      const {bytesRead}=await f.read(data,done,data.length-done,done);
      if(!bytesRead)throw new Error('Input shortened while reading: '+path);
      done+=bytesRead;
    }
    const one=Buffer.alloc(1);
    if((await f.read(one,0,1,done)).bytesRead)throw new Error('Input grew while reading: '+path);
    const end=await f.stat();
    if(end.size!==st.size||end.mtimeMs!==st.mtimeMs)throw new Error('Input changed while reading: '+path);
    return data;
  }finally{await f.close();}
}
function canonicalPolicy(policy={}) {
  if(typeof (policy.strictWarnings??false)!=='boolean'||!Array.isArray(policy.requiredClips??[]))throw new Error('Invalid policy');
  const req=policy.requiredClips??[];
  if(req.length>32||req.some(x=>typeof x!=='string'||!x.length||x.length>120||/[\x00-\x1f\x7f]/.test(x))||new Set(req).size!==req.length)throw new Error('Required clip names must be unique, 1–120 characters, up to 32');
  return {strictWarnings:policy.strictWarnings??false,requiredClips:[...req].sort(),selfContained:true};
}
function inspectGlb(bytes) {
  if(bytes.length<20||bytes.toString('ascii',0,4)!=='glTF'||bytes.readUInt32LE(4)!==2)throw new Error('Not a glTF 2.0 GLB');
  if(bytes.readUInt32LE(8)!==bytes.length)throw new Error('GLB header length mismatch');
  const jsonLength=bytes.readUInt32LE(12);
  if(!jsonLength||jsonLength%4!==0||20+jsonLength>bytes.length||bytes.toString('ascii',16,20)!=='JSON')throw new Error('Missing or invalid first JSON chunk');
  const json=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(20,20+jsonLength)));
  if(!json||typeof json!=='object'||Array.isArray(json))throw new Error('GLB JSON must be an object');
  const clips=Array.isArray(json.animations)?json.animations.map(a=>typeof a?.name==='string'?a.name:null):[];
  const external=[];
  for(const key of ['buffers','images']){
    if(Array.isArray(json[key]))for(let i=0;i<json[key].length;i++){
      const uri=json[key][i]?.uri;
      if(typeof uri==='string'&&!uri.startsWith('data:'))external.push('/'+key+'/'+i+'/uri');
    }
  }
  return {clips,external};
}
function checkedReport(report) {
  const issue=report?.issues;
  if(report?.validatorVersion!==EXPECTED_VALIDATOR||report.mimeType!=='model/gltf-binary'||!issue||typeof issue.truncated!=='boolean'||!Array.isArray(issue.messages))throw new Error('Unexpected official validator report shape/version');
  const actual=[0,0,0,0];
  for(const item of issue.messages){
    if(!item||!Number.isInteger(item.severity)||item.severity<0||item.severity>3||typeof item.code!=='string')throw new Error('Invalid official diagnostic');
    actual[item.severity]++;
  }
  const counts=['numErrors','numWarnings','numInfos','numHints'].map(k=>issue[k]);
  if(counts.some(x=>!Number.isSafeInteger(x)||x<0))throw new Error('Invalid official diagnostic counts');
  if(!issue.truncated&&counts.some((x,i)=>x!==actual[i]))throw new Error('Inconsistent official diagnostic counts');
  return {errors:counts[0],warnings:counts[1],infos:counts[2],hints:counts[3],truncated:issue.truncated};
}
export async function evaluateAsset(assetPath,policy={}) {
  const canonical=canonicalPolicy(policy);
  const bytes=await readRegularFile(assetPath,MAX_ASSET_BYTES);
  if(validator.version()!==EXPECTED_VALIDATOR)throw new Error('Expected pinned official validator '+EXPECTED_VALIDATOR);
  // Deliberately no directory/resource resolution and no external file/network access.
  // The official library rejects the callback promise; the independent core URI scan below
  // also records the policy violation even if external validation is skipped.
  let officialReport;
  try{
    officialReport=await validator.validateBytes(new Uint8Array(bytes),{format:'glb',writeTimestamp:false,maxIssues:2048,externalResourceFunction:()=>Promise.reject(new Error('External resource access is disabled'))});
  }catch(e){throw new Error('Official validator could not produce a report: '+String(e?.message??e));}
  const summary=checkedReport(officialReport);
  const policyViolations=[];let metadata={clips:[],external:[]};
  try{metadata=inspectGlb(bytes);}catch(e){policyViolations.push('GLB metadata unreadable: '+e.message);}
  if(metadata.external.length)policyViolations.push('External core resource references not permitted: '+metadata.external.join(', '));
  if(summary.truncated)policyViolations.push('Official diagnostics were truncated; gate cannot establish a complete result.');
  for(const name of canonical.requiredClips){
    const count=metadata.clips.filter(x=>x===name).length;
    if(count!==1)policyViolations.push('Expected exactly one clip '+JSON.stringify(name)+'; found '+count);
  }
  const status=(summary.errors>0||(canonical.strictWarnings&&summary.warnings>0)||policyViolations.length)?'fail':'pass';
  return {receiptVersion:1,asset:{name:basename(assetPath),bytes:bytes.length,sha256:digest(bytes)},validator:{name:'Khronos glTF Validator (JS)',version:EXPECTED_VALIDATOR},policy:canonical,summary,metadata:{clipNames:metadata.clips},policyViolations,status,officialReport};
}

export async function writeReceiptAtomic(receiptPath,receipt){
  // The destination MUST be fresh. Never replace an older receipt, source asset, symlink or directory.
  // A same-directory temporary file is fully written and synced before publishing its hard link.
  const content=Buffer.from(JSON.stringify(receipt,null,2)+'\n','utf8');
  if(content.length>MAX_RECEIPT_BYTES)throw new Error('Receipt exceeds size limit; no output written');
  const temp=join(dirname(receiptPath),'.gltf-receipt-'+randomBytes(16).toString('hex')+'.tmp');
  let file,created=false;
  try{
    file=await open(temp,'wx',0o600);created=true;
    await file.writeFile(content);await file.sync();await file.close();file=null;
    // Hard link creation is atomic and fails with EEXIST; a partial final path cannot appear.
    // Filesystems without hard links fail safely instead of weakening the guarantee.
    await link(temp,receiptPath);
    const actual=await readRegularFile(receiptPath,MAX_RECEIPT_BYTES);
    if(!actual.equals(content))throw new Error('Published receipt failed readback');
  }finally{
    if(file)await file.close().catch(()=>{});
    if(created)await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e});
  }
}
export async function createReceipt(assetPath,receiptPath,policy={}){
  const receipt=await evaluateAsset(assetPath,policy);
  await writeReceiptAtomic(receiptPath,receipt);
  return receipt;
}
export async function verifyReceipt(assetPath,receiptPath,policy={}){
  const saved=JSON.parse((await readRegularFile(receiptPath,MAX_RECEIPT_BYTES)).toString('utf8'));
  // Not a signature; compare the entire saved receipt with a fresh full validation,
  // asset byte hash and explicit caller policy rather than trusting its status field.
  const fresh=await evaluateAsset(assetPath,policy);
  if(!isDeepStrictEqual(saved,fresh))throw new Error('Receipt mismatch: asset, policy, validator or diagnostic result changed');
  return fresh;
}

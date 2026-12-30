import {createReceipt,verifyReceipt} from './receipt.mjs';

const usage='Usage: node src/cli.mjs <check|verify> ASSET.glb --receipt RECEIPT.json [--require-clip NAME ...] [--strict-warnings]';
function parse(args){
  if(args.length===1&&args[0]==='--help')return null;
  const [command,asset,...rest]=args;
  if(!['check','verify'].includes(command)||!asset||asset.startsWith('--'))throw new Error(usage);
  const requiredClips=[];let receiptPath,strictWarnings=false;
  for(let i=0;i<rest.length;i++){
    const token=rest[i];
    if(token==='--receipt'){if(receiptPath||!rest[i+1]||rest[i+1].startsWith('--'))throw new Error('Specify one --receipt path');receiptPath=rest[++i];}
    else if(token==='--require-clip'){if(!rest[i+1]||rest[i+1].startsWith('--'))throw new Error('Missing --require-clip name');requiredClips.push(rest[++i]);}
    else if(token==='--strict-warnings'){if(strictWarnings)throw new Error('Duplicate --strict-warnings');strictWarnings=true}
    else throw new Error('Unknown option '+token);
  }
  if(!asset.toLowerCase().endsWith('.glb')||!receiptPath||!receiptPath.toLowerCase().endsWith('.json'))throw new Error('Specify a .glb input and a .json receipt');
  return {command,asset,receiptPath,policy:{requiredClips,strictWarnings}};
}
try{
  const args=parse(process.argv.slice(2));
  if(!args)console.log(usage);
  else{
    const {command,asset,receiptPath,policy}=args;
    const result=await (command==='check'?createReceipt:verifyReceipt)(asset,receiptPath,policy);
    console.log(JSON.stringify({status:result.status,asset:result.asset.name,sha256:result.asset.sha256,errors:result.summary.errors,warnings:result.summary.warnings,policyViolations:result.policyViolations,receipt:receiptPath,action:command==='check'?'written and read back':'matched fresh validation'}));
    process.exitCode=result.status==='pass'?0:1;
  }
}catch(e){console.error('Receipt error: '+(e?.message??e));process.exitCode=2}

import {writeFile,mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

export function encodeGlb(json,binary=Buffer.alloc(0)){
  const raw=Buffer.from(JSON.stringify(json)),pad=(4-raw.length%4)%4,jsonLength=raw.length+pad,binLength=binary.length+(4-binary.length%4)%4;
  const bytes=Buffer.alloc(20+jsonLength+(binary.length?8+binLength:0));
  bytes.write('glTF');bytes.writeUInt32LE(2,4);bytes.writeUInt32LE(bytes.length,8);bytes.writeUInt32LE(jsonLength,12);bytes.write('JSON',16);bytes.fill(0x20,20,20+jsonLength);raw.copy(bytes,20);
  if(binary.length){const at=20+jsonLength;bytes.writeUInt32LE(binLength,at);bytes.write('BIN\0',at+4);binary.copy(bytes,at+8);}
  return bytes;
}
export function fixture({invalid=false,external=false,duplicate=false,clip='Drift'}={}){
  const floats=[0,0,0,1,0,0,0,1,0,0,1,0,0,0,0,1,0]; // positions, key times, translations
  const bin=Buffer.alloc(floats.length*4);floats.forEach((v,i)=>bin.writeFloatLE(v,i*4));
  const json={asset:{version:'2.0',generator:'Original synthetic fixture'},scene:invalid?99:0,scenes:[{nodes:[0]}],nodes:[{name:'Triangle',mesh:0}],meshes:[{primitives:[{attributes:{POSITION:0}}]}],
    buffers:[{byteLength:bin.length,...(external?{uri:'never-read.bin'}:{})}],
    bufferViews:[{buffer:0,byteOffset:0,byteLength:36,target:34962},{buffer:0,byteOffset:36,byteLength:8},{buffer:0,byteOffset:44,byteLength:24}],
    accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3',min:[0,0,0],max:[1,1,0]},{bufferView:1,componentType:5126,count:2,type:'SCALAR',min:[0],max:[1]},{bufferView:2,componentType:5126,count:2,type:'VEC3'}],
    animations:[{name:clip,samplers:[{input:1,output:2,interpolation:'LINEAR'}],channels:[{sampler:0,target:{node:0,path:'translation'}}]}]};
  if(duplicate)json.animations.push(structuredClone(json.animations[0]));
  return encodeGlb(json,external?Buffer.alloc(0):bin);
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const dir=process.argv[2]??'examples/generated';
  await mkdir(dir,{recursive:true});
  for(const [name,args] of [['valid',{}],['invalid',{invalid:true}],['external',{external:true}],['duplicate',{duplicate:true}]])await writeFile(join(dir,name+'.glb'),fixture(args),{flag:'wx'});
  console.log('Original synthetic triangle fixtures created in '+dir);
}

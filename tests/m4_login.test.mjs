import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { parse, exchange } from '../scripts/m4_login.mjs';
const id='ac26a688-c63a-4a60-887e-f5a46c379de1';
const request={version:1,op:'submit',kind:'handoff',id,text:'reviewed data $(echo nope)'};
test('only verified input and bound private transport', async () => {
  assert.deepEqual(await parse(['submit','handoff',id], Readable.from([Buffer.from(request.text)])),request);
  const result=exchange({version:1,op:'status',id},(ssh,args,options)=>{
    assert.equal(ssh,'/usr/bin/ssh');
    assert.equal(args.at(-2),'m4-cluster');
    assert.equal(options.input,'');
    assert.ok(args.includes('-oStrictHostKeyChecking=yes'));
    return {status:0,stdout:JSON.stringify({version:1,status:'not_found',id})};
  });
  assert.equal(result.status,'not_found');
  let called=false;
  assert.throws(()=>exchange(request,(_,args,options)=>{
    called=true;
    assert.equal(options.input,request.text);
    assert.ok(!args.join(' ').includes(request.text));
    return {status:0,stdout:'{}'};
  }),/submission_unconfirmed/);
  assert.ok(called);
});
test('reject unsafe arguments, bad encodings, untrusted receipts',async()=>{
  for(const bad of [{id:id+'; id'},{kind:'handoff && ls'},{text:'password=not-real'}]) {
    let hit=false;
    assert.throws(()=>exchange({...request,...bad},()=>{hit=true;}));
    assert.equal(hit,false);
  }
  for(const b of [Buffer.alloc(4097),Buffer.from([255])])
    await assert.rejects(parse(['submit','review',id],Readable.from([b])));
  assert.throws(()=>exchange(request,()=>({status:0,stdout:JSON.stringify({id,version:1,status:'completed',kind:'handoff',input_sha256:'0'.repeat(64)})})),/submission_unconfirmed/);
});

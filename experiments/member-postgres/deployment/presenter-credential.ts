import {openSync,readFileSync,writeFileSync,fsyncSync,closeSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {createPublicKey} from 'node:crypto';
import {createPool,postgresStore} from '../store.ts';
import {memberRuntime} from '../runtime.ts';
import {presenterCredentials,registerPresenter} from '../presenter-http.ts';
import {assertTargetConnection,assertTargetDatabase,parseTarget,targetDatabaseURL} from './targets.ts';
const {target,rest}=parseTarget(process.argv.slice(2));
const [action,presenter,presenterName,presenterKeyPath,merchant,merchantKeyPath,output]=rest;
const issue=action==='issue'&&rest.length===7&&presenter&&presenterName&&merchant&&[presenterKeyPath,merchantKeyPath,output].every(p=>p&&isAbsolute(p));
const revoke=action==='revoke'&&rest.length===2&&presenter;
if(!issue&&!revoke)throw new Error('Usage: presenter-credential.ts [--target development|production] issue <presenter> <display-name> /abs/presenter.pem <merchant> /abs/merchant.pem /abs/private/new-credential.json | revoke <presenter>');
const url=targetDatabaseURL(target,process.env);
assertTargetConnection(target,url);
// Parse before connecting, so a wrong file fails without touching the database.
const pem=(path:string)=>createPublicKey(readFileSync(path,'utf8')).export({type:'spki',format:'pem'}).toString();
const keys=issue?{presenterKey:pem(presenterKeyPath!),merchantKey:pem(merchantKeyPath!)}:undefined;
const c=target.config,pool=createPool(url),unit=postgresStore(pool,{id:target.deploymentID,environment:c.environment,origin:c.origin,epoch:1});
try{
 await assertTargetDatabase(pool,target);
 if(!keys){
  const count=await unit.run(s=>presenterCredentials(memberRuntime(s,c)).revoke(presenter!),'essential');
  console.log(JSON.stringify({presenter,revoked:count}));
 }else{
  const fd=openSync(output!,'wx',0o600);
  try{
   await unit.run(s=>{
    const r=memberRuntime(s,c);
    if(target.name==='production'&&(!r.engine.publicKeyFor(presenter!)||!r.engine.publicKeyFor(merchant!)))throw new Error('Production rotation requires existing identities');
    const issued=registerPresenter(r,{presenter:presenter!,presenterName:presenterName!,...keys,merchant:merchant!,at:Date.now()});
    // Keep the preceding credential usable if the replacement cannot be written.
    writeFileSync(fd,JSON.stringify(issued)+'\n');
    fsyncSync(fd);
   });
   console.log(JSON.stringify({issued:true,presenter}));
  }finally{closeSync(fd);}
 }
}catch{console.error('Presenter credential command failed; nothing is retried automatically.');process.exitCode=1;}
finally{await pool.end();}

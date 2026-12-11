import { createHash, randomUUID } from 'node:crypto';
import { PermissionLedger } from '../../engine/src/hub/permissions.ts';
import { records } from './records.ts';
import type { memberRuntime } from './runtime.ts';

type Runtime = ReturnType<typeof memberRuntime>;
type Terms = {
 profile: 'atarasy.permission-review.1'; requestID: string; household: string;
 action: string; requester: { id: string; name: string }; purpose: string;
 fields: { id: 'duplicate_check'; label: string }[];
 createdAt: number; reviewExpiresAt: number; accessExpiresAt: number;
};
type RequestRecord = { terms: Terms; digest: string; actionID: string; product: string; merchant?: string; privateDigest: string; boundDisplay?: true; state: 'pending'|'granted'|'cancelled'; permissionID: string|null; decidedAt: number|null; queryResult?: boolean };
const DAY = 24*60*60*1000;
const maximumUnclaimed = { deployment: 256, household: 16, presenter: 32 };
const unavailable=()=>new Error('Permission request unavailable');
const text=(v:unknown):v is string=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=512&&!/[\u0000-\u001f\u007f]/.test(v);
const digest=(terms:Terms)=>createHash('sha256').update(JSON.stringify(terms)).digest('hex');
const privateDigest=(publicDigest:string,product:string,merchant?:string)=>digestBytes(merchant===undefined
 ? ['atarasy.permission-request-private.1',publicDigest,product]
 : ['atarasy.permission-request-private.2',publicDigest,merchant,product]);
const digestBytes=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Trusted issuer only. No HTTP route creates requests or supplies grant terms. */
export function openPermissionRequests(r:Runtime,ledger=new PermissionLedger(r.path.store)) {
 const rows=records<RequestRecord>(r.path,'member_permission_requests');
 function principal(token:string){const session=r.authority.sessionPrincipal(token);if(!session)throw unavailable();return session;}
 function valid(row:RequestRecord){if(row.digest!==digest(row.terms)||row.privateDigest!==privateDigest(row.digest,row.product,row.merchant))throw unavailable();return row;}
 function owned(token:string,id:string){const session=principal(token),row=rows.get(id);if(!row||row.terms.household!==session.household)throw unavailable();return valid(row);}
 function view(row:RequestRecord){
  const permission=row.permissionID===null?null:ledger.forHousehold(row.terms.household).find(p=>p.id===row.permissionID);
  if(permission===undefined)throw unavailable();
  return {terms:row.terms,digest:row.digest,state:row.state==='pending'&&row.terms.reviewExpiresAt<=r.now()?'expired':row.state,decidedAt:row.decidedAt,permission};
 }
 return {
  issueDuplicateCheck(input:{household:string;product:string;merchant:string;productName:string;requester:{id:string;name:string};reviewExpiresAt:number;accessExpiresAt:number}) {
   const at=r.now();
   if(!text(input.household)||!text(input.product)||!text(input.merchant)||!text(input.productName)||!text(input.requester?.id)||!text(input.requester?.name)||input.requester.id===input.household||!Number.isSafeInteger(at)||!Number.isSafeInteger(input.reviewExpiresAt)||!Number.isSafeInteger(input.accessExpiresAt)||input.reviewExpiresAt<=at||input.reviewExpiresAt-at>DAY||input.accessExpiresAt<input.reviewExpiresAt||input.accessExpiresAt-at>7*DAY||!r.authority.holdsHousehold(input.household))throw unavailable();
   const result=r.path.transaction(()=>{
    const action=`Check whether you already have ${input.productName} from merchant ${input.merchant}`;
    let byHousehold=0,byPresenter=0,total=0;
    let repeat: RequestRecord|undefined;
    rows.each(row=>{
     if(row.state==='granted')return;
     const terms=row.terms;
     const terminalAt=row.decidedAt??Math.min(terms.reviewExpiresAt,terms.createdAt+DAY);
     if(terminalAt+DAY<=at){
      ledger.discardUnclaimedAction(terms.household,row.actionID);
      rows.delete(terms.requestID);
      return;
     }
     total++;
     if(terms.household===input.household)byHousehold++;
     if(terms.requester.id===input.requester.id)byPresenter++;
     if(row.state==='pending'&&row.boundDisplay&&terms.household===input.household&&terms.requester.id===input.requester.id&&row.product===input.product&&row.merchant===input.merchant&&
       terms.requester.name===input.requester.name&&terms.action===action&&terms.reviewExpiresAt===input.reviewExpiresAt&&terms.accessExpiresAt===input.accessExpiresAt)repeat=row;
    });
    if(repeat)return view(valid(repeat));
    if(total>=maximumUnclaimed.deployment||byHousehold>=maximumUnclaimed.household||byPresenter>=maximumUnclaimed.presenter)return;
    // The field and its description are fixed by this supported action, never by a member payload.
    const terms:Terms={profile:'atarasy.permission-review.1',requestID:randomUUID(),household:input.household,action,requester:{id:input.requester.id,name:input.requester.name},purpose:'Avoid proposing a gift you already have',fields:[{id:'duplicate_check',label:'Whether you already have a product'}],createdAt:at,reviewExpiresAt:input.reviewExpiresAt,accessExpiresAt:input.accessExpiresAt};
    const publicDigest=digest(terms),row:RequestRecord={terms,digest:publicDigest,actionID:ledger.openAction({household:input.household,describes:terms.action,expiresAt:input.reviewExpiresAt}).id,product:input.product,merchant:input.merchant,privateDigest:privateDigest(publicDigest,input.product,input.merchant),boundDisplay:true,state:'pending',permissionID:null,decidedAt:null};
    rows.insert(terms.requestID,row);return view(row);
   })();
   if(!result)throw unavailable();
   return result;
  },
  list(token:string){const session=principal(token),requests:ReturnType<typeof view>[]=[];rows.each(row=>{if(row.terms.household===session.household)requests.push(view(valid(row)));});return {household:session.household,checkedAt:r.now(),requests};},
  read(token:string,id:string){return view(owned(token,id));},
  decide(token:string,id:string,reviewDigest:string,decision:'grant'|'cancel') {
   return r.path.transaction(()=>{
    const row=owned(token,id);
    if(row.digest!==reviewDigest||!['grant','cancel'].includes(decision))throw unavailable();
    // Existing reviews may have shown caller-supplied labels. Only a new review can authorise a read.
    if(decision==='grant'&&(!row.boundDisplay||!row.merchant))throw unavailable();
    const state=decision==='grant'?'granted':'cancelled';
    if(row.state===state)return view(row);
    if(row.state!=='pending'||row.terms.reviewExpiresAt<=r.now())throw unavailable();
    if(decision==='grant'){
     const permission=ledger.grant({household:row.terms.household,grantee:row.terms.requester.id,scope:row.terms.fields.map(f=>f.id),purpose:row.terms.purpose,expires_at:row.terms.accessExpiresAt,asked_from:row.actionID,now:r.now()});
     row.permissionID=permission.id;
    }
    row.state=state;row.decidedAt=r.now();rows.put(id,row);return view(row);
   })();
  },
  duplicateCheck(requester:string,id:string) {
   return r.path.transaction(()=>{
    const row=rows.get(id);if(!row||valid(row).terms.requester.id!==requester||row.state!=='granted'||!row.permissionID||!row.boundDisplay||!row.merchant)throw unavailable();
    const at=r.now();
    if(row.terms.reviewExpiresAt<=at||row.terms.accessExpiresAt<=at)throw unavailable();
    const permission=ledger.forHousehold(row.terms.household).find(p=>p.id===row.permissionID);
    if(!permission||permission.grantee!==requester||permission.asked_from!==row.actionID||permission.purpose!==row.terms.purpose||permission.revoked_at!==null||permission.expires_at<=at||!permission.scope.includes('duplicate_check'))throw unavailable();
    if(typeof row.queryResult==='boolean')return {already_received:row.queryResult};
    const answered=r.engine.hasBeenGiven(row.terms.household,row.product,row.merchant);
    ledger.recordQuery({household:row.terms.household,asked_by:requester,product:row.product,asked_from:row.actionID,answered,now:at});
    rows.put(id,{...row,queryResult:answered});
    return {already_received:answered};
   })();
  }
 };
}

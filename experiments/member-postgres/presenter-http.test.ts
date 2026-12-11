import {afterAll,beforeAll,expect,test} from 'bun:test';
import {generateKeyPairSync,randomUUID,sign,type KeyObject} from 'node:crypto';
import {createPool,initialiseDeployment,postgresStore,type Identity} from './store.ts';
import {migrateDatabase} from './migrate.ts';
import {openPostgresMemberHTTP} from './http.ts';
import {memberRuntime} from './runtime.ts';
import {presenterCredentials,registerPresenter} from './presenter-http.ts';
import {canonicalConfig} from '../../engine/src/engine/offers.ts';
import {canonicalMandate} from '../../engine/src/hub/mandates.ts';
import {houseOf,mandateOf} from '../member-transactions/atomic-fixture.ts';
import {canonicalDisclosure} from '../../engine/src/shared/disclosure.ts';
import {canonicalDecisions} from '../../engine/src/shared/decisions.ts';
import {canonicalCorrection} from '../../engine/src/shared/correction.ts';
import {canonicalCorrectionReturn} from '../../engine/src/shared/correction-return.ts';
import {canonical as lineageBytes} from '../../engine/src/shared/lineage.ts';
import {PermissionLedger} from '../../engine/src/hub/permissions.ts';
import {ApprovalDesk} from '../../engine/src/hub/approval.ts';
import type {MemberRuntimeConfig} from './config.ts';
const url=process.env.ATARASY_TEST_POSTGRES_URL;if(!url)throw new Error('Explicit isolated ATARASY_TEST_POSTGRES_URL required');
const pool=createPool(url),ids:string[]=[];
const config:MemberRuntimeConfig={environment:'test',origin:'https://unit.example',rpID:'unit.example',androidAppOrigins:[],explorationRate:0.2,reminderLimit:1,recoveryGraceDays:3,dayBoundary:'UTC',maximumLifetimeMs:60000,maxSessionLifetimeMs:100000,maximumBodyBytes:20000,bodyTimeoutMs:1000,maximumPending:8,budgetWindowMs:60000,maximumRequests:500,maximumTrackedTokens:100,invitationLifetimeMs:1209600000};
beforeAll(()=>migrateDatabase(url));
afterAll(async()=>{for(const id of ids){await pool.query('DELETE FROM atarasy_member.engine_rows WHERE deployment=$1',[id]);await pool.query('DELETE FROM atarasy_member.control WHERE id=$1',[id]);}await pool.end();});
const pem=(pair:{publicKey:KeyObject})=>pair.publicKey.export({type:'spki',format:'pem'}).toString();
// §13.2, question 55. The household's identifier is the name of its own key
// and its mandate's is that identifier with a label, so both are derived here
// rather than written as `house` and `mandate-1`.
const HOUSEHOLD_PAIR=generateKeyPairSync('ed25519'),HOUSE=houseOf(HOUSEHOLD_PAIR),MANDATE=mandateOf(HOUSEHOLD_PAIR);
function shop(name:string){
 const presenter={id:'presenter-'+name,pair:generateKeyPairSync('ed25519')},merchant={id:'merchant-'+name,pair:generateKeyPairSync('ed25519')};
 const catalogue=(version:string,named=presenter.id)=>{
  const body={version,presenter:named,products:{['tea-'+name]:{merchant:merchant.id,maker:'maker-'+name,ships:'carrier-'+name,price:1200,name:'Tea '+name.toUpperCase(),physical:{ambient:true,keeps_for_days:365,fits_ten_per_container:true,regulated:false}}}};
  return {...body,signature:sign(null,canonicalConfig(body),presenter.pair.privateKey).toString('base64')};
 };
 const disclosure=(forMerchant=merchant.id)=>{
  const body={merchant:forMerchant,product:null,version:'d-1',items:[{label:'notice',value:'test'}]};
  return {...body,signature:sign(null,canonicalDisclosure(body),merchant.pair.privateKey).toString('base64')};
 };
 return {presenter,merchant,catalogue,disclosure};
}
async function setup(){
 const identity:Identity={id:'presenter_'+randomUUID().replaceAll('-',''),environment:'test',origin:config.origin,epoch:1};ids.push(identity.id);await initialiseDeployment(pool,identity);
 const app=await openPostgresMemberHTTP(pool,identity,config),unit=postgresStore(pool,identity);
 const a=shop('a'),b=shop('b');
 // §16.1, question 56. An import writes a claim now, which no offer can name,
 // so the fixture signs its own mandate with the household's key.
 await unit.run(store=>{const e=memberRuntime(store,config).engine;
  e.registerIdentity(HOUSE,HOUSEHOLD_PAIR.publicKey.export({type:'spki',format:'pem'}).toString());
  const mandate={id:MANDATE,household:HOUSE,ceiling_out_of_network:10000,ceiling_daily:null,cooling_seconds:null,co_signers:[],lapses_at:Date.now()+86_400_000*7,version:1};
  e.mandates.record({mandate,signatures:{[HOUSE]:sign(null,canonicalMandate(mandate,config.rpID),HOUSEHOLD_PAIR.privateKey).toString('base64')},assertions:{},keyOf:(k:string)=>e.publicKeyFor(k),relyingPartyId:config.rpID});});
 // §14.3: an offer goes only to a household this host holds a member for. Its own unit: a unit opens a namespace once.
 await unit.run(store=>{store.map<any>('member_principals').set('fixture-member',{id:'fixture-member',household:HOUSE,presenters:'[]',disabled:0});});
 // One registration per unit, as the operator command does: a unit opens each record namespace once.
 const register=(s:ReturnType<typeof shop>)=>unit.run(store=>registerPresenter(memberRuntime(store,config),{presenter:s.presenter.id,presenterName:'Shop '+s.presenter.id.slice(-1).toUpperCase(),presenterKey:pem(s.presenter.pair),merchant:s.merchant.id,merchantKey:pem(s.merchant.pair),at:Date.now()}).token);
 const tokenA=await register(a),tokenB=await register(b);
 const send=(token:string,path:string,body?:unknown)=>app.fetch(new Request(config.origin+path,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},...(body===undefined?{}:{body:JSON.stringify(body)})}),{peer:'presenter-test'});
 const offerBody=(version:string,product:string)=>({binding:'physical',household:HOUSE,purpose:'replenish',config_version:version,expires_at:Date.now()+86_400_000,mandate:MANDATE,price_band:null,giver:null,candidates:[{product,quantity:1,predicted_conversion:0.5,is_exploration:true,given_by:null}]});
 return {unit,a,b,tokenA:tokenA!,tokenB:tokenB!,send,offerBody};
}
test('rotation and revocation change only the selected presenter credential',async()=>{
 const s=await setup();
 const replacement=await s.unit.run(store=>presenterCredentials(memberRuntime(store,config)).issue(s.a.presenter.id,'Shop A',Date.now()));
 expect((await s.send(s.tokenA,'/presenter/self')).status).toBe(401);
 expect((await s.send(replacement.token,'/presenter/self')).status).toBe(200);
 const future=()=>Date.now()+90*24*60*60*1000;
 expect(await s.unit.run(store=>presenterCredentials(memberRuntime(store,config,future)).resolve(replacement.token))).toBeUndefined();
 expect(await s.unit.run(store=>presenterCredentials(memberRuntime(store,config)).revoke(s.a.presenter.id))).toBe(1);
 expect((await s.send(replacement.token,'/presenter/self')).status).toBe(401);
 expect((await s.send(s.tokenB,'/presenter/self')).status).toBe(200);
});
test('presenters can publish and use the same version label independently',async()=>{
 const s=await setup(),version='spring-1';
 for(const [shop,token,product] of [[s.a,s.tokenA,'tea-a'],[s.b,s.tokenB,'tea-b']] as const){
  expect((await s.send(token,'/presenter/configs',shop.catalogue(version))).status).toBe(201);
  expect((await s.send(token,'/presenter/disclosures',shop.disclosure())).status).toBe(201);
  const response=await s.send(token,'/presenter/offers',s.offerBody(version,product));
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({presenter:shop.presenter.id,config_version:version});
 }
 expect((await s.send(s.tokenA,'/presenter/offers',{...s.offerBody(version,'tea-b'),presenter:s.b.presenter.id})).status).toBe(400);
});
test('a presenter credential publishes, presents, delivers and collects only its own box',async()=>{
 const s=await setup();
 expect(await (await s.send(s.tokenA,'/presenter/self')).json()).toEqual({presenter:s.a.presenter.id,displayName:'Shop A'});
 expect((await s.send('apr1_'+'x'.repeat(43),'/presenter/self')).status).toBe(401);
 expect((await s.send(s.tokenB,'/presenter/configs',s.a.catalogue('a-1'))).status).toBe(403);
 expect((await s.send(s.tokenA,'/presenter/configs',s.a.catalogue('a-1'))).status).toBe(201);
 const listed=await (await s.send(s.tokenA,'/presenter/configs')).json() as {configs:{version:string;presenter:string;products:Record<string,unknown>}[]};
 expect(listed.configs.map(c=>[c.version,c.presenter,Object.keys(c.products)])).toEqual([['a-1',s.a.presenter.id,['tea-a']]]);
 expect(await (await s.send(s.tokenB,'/presenter/configs')).json()).toEqual({configs:[]});
 expect((await s.send(s.tokenB,'/presenter/disclosures',s.a.disclosure())).status).toBe(403);
 expect((await s.send(s.tokenA,'/presenter/disclosures',s.a.disclosure())).status).toBe(201);
 expect((await s.send(s.tokenB,'/presenter/offers',s.offerBody('a-1','tea-a'))).status).toBe(403);
 const created=await s.send(s.tokenA,'/presenter/offers',s.offerBody('a-1','tea-a'));expect(created.status).toBe(201);
 const offer=await created.json() as {id:string;candidates:{id:string}[]};
 expect(await s.unit.run(store=>memberRuntime(store,config).authority.ownerOf({kind:'offer',id:offer.id}))).toEqual({household:HOUSE,presenter:s.a.presenter.id});
 // Another presenter's offer answers exactly like one that does not exist.
 for(const path of ['/presenter/offers/'+offer.id,'/presenter/offers/'+randomUUID()])expect(await (await s.send(s.tokenB,path)).json()).toMatchObject({error:'offer_unavailable'});
 expect((await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/recovery',{returned:[],consumed:[]})).status).toBe(404);
 expect((await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/present',{})).status).toBe(200);
 expect(await (await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/recovery',{returned:[],consumed:[offer.candidates[0]!.id]})).json()).toMatchObject({error:'delivery_missing'});
 const delivered=await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/delivery',{carriage:550,status:'delivered'});
 expect(delivered.status).toBe(201);expect(await delivered.json()).toEqual({offer:offer.id,carriage:550,status:'delivered'});
 expect(await (await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/recovery',{returned:[],consumed:['stranger']})).json()).toMatchObject({error:'unknown_candidate'});
 const candidate=offer.candidates[0]!.id;
 expect((await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/recovery',{returned:[],consumed:[candidate]})).status).toBe(200);
 expect(await (await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/recovery',{returned:[],consumed:[candidate]})).json()).toMatchObject({error:'already_collected'});
 const read=await s.send(s.tokenA,'/presenter/offers/'+offer.id),text=await read.text();
 expect(read.status).toBe(200);expect(text).not.toContain('dev-');
 expect(JSON.parse(text)).toMatchObject({offer:{id:offer.id,state:'decided'},delivery:{carriage:550,status:'delivered'},recovery:{consumed:[candidate]},settlement:null});
 expect((await (await s.send(s.tokenA,'/presenter/offers?household='+encodeURIComponent(HOUSE))).json()).offers.map((o:{id:string})=>o.id)).toEqual([offer.id]);
 expect((await (await s.send(s.tokenB,'/presenter/offers?household='+encodeURIComponent(HOUSE))).json()).offers).toEqual([]);
});
test('a collection must name every undecided item, so the box can always settle',async()=>{
 const s=await setup(),physical={ambient:true,keeps_for_days:365,fits_ten_per_container:true,regulated:false};
 const body={version:'b-2',presenter:s.b.presenter.id,products:{'tea-b':{merchant:s.b.merchant.id,maker:'maker-b',ships:'carrier-b',price:1200,physical},'rice-b':{merchant:s.b.merchant.id,maker:'maker-b',ships:'carrier-b',price:900,physical}}};
 expect((await s.send(s.tokenB,'/presenter/configs',{...body,signature:sign(null,canonicalConfig(body),s.b.presenter.pair.privateKey).toString('base64')})).status).toBe(201);
 expect((await s.send(s.tokenB,'/presenter/disclosures',s.b.disclosure())).status).toBe(201);
 const both=s.offerBody('b-2','tea-b');both.candidates.push({...both.candidates[0]!,product:'rice-b'});
 const offer=await (await s.send(s.tokenB,'/presenter/offers',both)).json() as {id:string;candidates:{id:string;product:string}[]};
 expect((await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/present',{})).status).toBe(200);
 expect((await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/delivery',{carriage:550,status:'delivered'})).status).toBe(201);
 const [tea,rice]=offer.candidates.map(c=>c.id) as [string,string];
 expect(await (await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/recovery',{returned:[],consumed:[tea]})).json()).toMatchObject({error:'collection_incomplete'});
 expect((await (await s.send(s.tokenB,'/presenter/offers/'+offer.id)).json()).recovery.collected_at).toBeNull();
 const collected=await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/recovery',{returned:[rice],consumed:[tea]});
 expect(collected.status).toBe(200);
 expect((await (await s.send(s.tokenB,'/presenter/offers/'+offer.id)).json()).offer.state).toBe('decided');
});
test('a digital offer accepts neither a delivery nor a collection',async()=>{
 const s=await setup();
 expect((await s.send(s.tokenB,'/presenter/configs',s.b.catalogue('b-1'))).status).toBe(201);
 expect((await s.send(s.tokenB,'/presenter/disclosures',s.b.disclosure())).status).toBe(201);
 const created=await s.send(s.tokenB,'/presenter/offers',{...s.offerBody('b-1','tea-b'),binding:'digital'});expect(created.status).toBe(201);
 const offer=await created.json() as {id:string;candidates:{id:string}[]};
 expect(await (await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/delivery',{carriage:550,status:'delivered'})).json()).toMatchObject({error:'not_physical'});
 expect(await (await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/recovery',{returned:[],consumed:[offer.candidates[0]!.id]})).json()).toMatchObject({error:'not_physical'});
 expect((await (await s.send(s.tokenB,'/presenter/offers/'+offer.id)).json()).delivery).toBeNull();
});
test('presenter routes refuse member tokens and member routes refuse presenter tokens',async()=>{
 const s=await setup();
 expect((await s.send('amr1_'+'x'.repeat(43),'/presenter/self')).status).toBe(401);
 expect((await s.send(s.tokenA,'/auth/session')).status).toBe(401);
 expect((await s.send(s.tokenA,'/presenter/identities',{})).status).toBe(404);
});

test('presenter opens a product-bound request and can read one bit only after the member grant',async()=>{
 const s=await setup(),at=Date.now(),create='/presenter/permission-requests';
 expect((await s.send(s.tokenA,'/presenter/configs',s.a.catalogue('permission-1'))).status).toBe(201);
 const input={household:HOUSE,product:'tea-a',product_name:'Tea A',review_expires_at:at+10_000,access_expires_at:at+20_000};
 for(const changed of [{...input,presenter:s.b.presenter.id},{...input,scope:['offers']},{...input,product_name:''},{...input,product_name:'A different item'},{...input,review_expires_at:1}])expect((await s.send(s.tokenA,create,changed)).status).not.toBe(201);
 const opened=await s.send(s.tokenA,create,input);expect(opened.status).toBe(201);const review=await opened.json() as any;
 expect(await (await s.send(s.tokenA,create,input)).json()).toEqual(review);
 expect(review).toMatchObject({state:'pending',terms:{household:HOUSE,requester:{id:s.a.presenter.id,name:'Shop A'},action:'Check whether you already have Tea A from merchant merchant-a',purpose:'Avoid proposing a gift you already have',fields:[{id:'duplicate_check'}]}});
 expect(JSON.stringify(review)).not.toContain('tea-a');expect(Object.keys(review).sort()).toEqual(['decidedAt','digest','permission','state','terms']);
 const query='/presenter/permission-requests/'+review.terms.requestID+'/duplicate-check';
 expect((await s.send(s.tokenA,query,{})).status).toBe(404);expect((await s.send(s.tokenB,query,{})).status).toBe(404);
 const recordGift=(merchant:string)=>s.unit.run(store=>{
  const {engine}=memberRuntime(store,config);
  engine.registerIdentity(s.b.merchant.id,pem(s.b.merchant.pair),true);
  const edge={from:s.b.merchant.id,to:HOUSE,product:'tea-a',merchant,maker:'maker-a',kind:'gift' as const,occasion:'test',receipt:randomUUID()};
  engine.acceptEdge({...edge,signature:sign(null,lineageBytes(edge),s.b.merchant.pair.privateKey).toString('base64')});
 });
 await recordGift(s.b.merchant.id);
 const granted=await s.unit.run(store=>{const rows=store.map<any>('member_permission_requests'),row=rows.get(review.terms.requestID),ledger=new PermissionLedger(store),permission=ledger.grant({household:HOUSE,grantee:s.a.presenter.id,scope:['duplicate_check'],purpose:review.terms.purpose,expires_at:review.terms.accessExpiresAt,asked_from:row.actionID,now:at});row.state='granted';row.permissionID=permission.id;row.decidedAt=at;rows.set(review.terms.requestID,row);return permission;});
 expect(await(await s.send(s.tokenA,query,{})).json()).toEqual({already_received:false});
 expect(await(await s.send(s.tokenA,query,{})).json()).toEqual({already_received:false});
 expect(await s.unit.run(store=>new PermissionLedger(store).queriesFor(HOUSE))).toEqual([expect.objectContaining({asked_by:s.a.presenter.id,product:'tea-a',answered:false})]);
 const otherResponse=await s.send(s.tokenA,create,input);expect(otherResponse.status).toBe(201);
 const other=await otherResponse.json() as typeof review;
 await s.unit.run(store=>{
  const ledger=new PermissionLedger(store),requests=store.map<any>('member_permission_requests'),row=requests.get(other.terms.requestID);
  const live=ledger.grant({household:HOUSE,grantee:s.a.presenter.id,scope:['duplicate_check'],purpose:other.terms.purpose,expires_at:other.terms.accessExpiresAt,asked_from:row.actionID,now:at});
  requests.set(row.terms.requestID,{...row,state:'granted',permissionID:live.id,decidedAt:at});
  ledger.revoke(HOUSE,granted.id,at+1);
 });
 await recordGift(s.a.merchant.id);
 expect(await(await s.send(s.tokenA,'/presenter/permission-requests/'+other.terms.requestID+'/duplicate-check',{})).json()).toEqual({already_received:true});
 expect((await s.send(s.tokenA,query,{})).status).toBe(404);
});

test('digital quotation is scoped, immutable, replayable and never a delivery',async()=>{
 const s=await setup();
 await s.send(s.tokenB,'/presenter/configs',s.b.catalogue('quote-1'));
 await s.send(s.tokenB,'/presenter/disclosures',s.b.disclosure());
 const create=async(binding='digital')=>(await (await s.send(s.tokenB,'/presenter/offers',{...s.offerBody('quote-1','tea-b'),binding})).json()) as {id:string};
 const offer=await create(),path='/presenter/offers/'+offer.id+'/carriage-quote';
 expect((await s.send(s.tokenA,path,{carriage:550})).status).toBe(404);
 expect((await s.send('amr1_'+'x'.repeat(43),path,{carriage:550})).status).toBe(401);
 for(const carriage of [-1,0.5,Number.MAX_SAFE_INTEGER+1,'550',null])expect((await s.send(s.tokenB,path,{carriage})).status).toBe(422);
 for(const extra of [{status:'placed'},{code:'address-resolving-code'},{presenter:s.a.presenter.id}])expect((await s.send(s.tokenB,path,{carriage:550,...extra})).status).toBe(400);
 expect((await s.send(s.tokenB,path+'?override=true',{carriage:550})).status).toBe(400);
 const results=await Promise.all([s.send(s.tokenB,path,{carriage:550}),s.send(s.tokenB,path,{carriage:550})]);
 expect(results.map(r=>r.status).sort()).toEqual([200,201]);
 const saved=await results[0]!.json();expect(await results[1]!.json()).toEqual(saved);
 expect(saved).toMatchObject({offer:offer.id,carriage:550});expect(Object.keys(saved).sort()).toEqual(['carriage','offer','quoted_at']);
 expect((await s.send(s.tokenB,path,{carriage:551})).status).toBe(422);
 const detail=await (await s.send(s.tokenB,'/presenter/offers/'+offer.id)).json();
 expect(detail.delivery).toBeNull();expect(detail.carriage_quote).toEqual(saved);
 expect((await s.send(s.tokenB,'/presenter/offers/'+offer.id+'/delivery',{carriage:550,status:'delivered'})).status).toBe(422);
 const physical=await create('physical');expect((await s.send(s.tokenB,'/presenter/offers/'+physical.id+'/carriage-quote',{carriage:550})).status).toBe(422);
 const zero=await create();expect((await s.send(s.tokenB,'/presenter/offers/'+zero.id+'/carriage-quote',{carriage:0})).status).toBe(201);
 const expired=await create();
 await s.unit.run(store=>{const rows=store.map<any>('offers'),row=rows.get(expired.id);row.expires_at=1;rows.set(expired.id,row);});
 expect((await s.send(s.tokenB,'/presenter/offers/'+expired.id+'/carriage-quote',{carriage:500})).status).toBe(409);
});

// VOX-11, vault `72`. A shop's export is its own presenter's and nobody
// else's, carries the specification's merchant export unchanged, and projects
// a delivery to carriage and status because its carrier code resolves to an
// address (clause 49).
test('a presenter exports only its own records, without a delivery code',async()=>{
 const s=await setup();
 // Two products, because a presenter may offer a household one product once (§5.1).
 const product=(name:string)=>({merchant:s.a.merchant.id,maker:'maker-a',ships:'carrier-a',price:1200,physical:{ambient:true,keeps_for_days:365,fits_ten_per_container:true,regulated:false}});
 const twoProducts={version:'export-a',presenter:s.a.presenter.id,products:{'tea-a':product('tea-a'),'tea-a-2':product('tea-a-2')}};
 expect((await s.send(s.tokenA,'/presenter/configs',{...twoProducts,signature:sign(null,canonicalConfig(twoProducts),s.a.presenter.pair.privateKey).toString('base64')})).status).toBe(201);
 expect((await s.send(s.tokenA,'/presenter/disclosures',s.a.disclosure())).status).toBe(201);
 expect((await s.send(s.tokenB,'/presenter/configs',s.b.catalogue('export-b'))).status).toBe(201);
 expect((await s.send(s.tokenB,'/presenter/disclosures',s.b.disclosure())).status).toBe(201);
 const box=await (await s.send(s.tokenA,'/presenter/offers',s.offerBody('export-a','tea-a'))).json() as {id:string};
 expect((await s.send(s.tokenA,'/presenter/offers/'+box.id+'/present',{})).status).toBe(200);
 expect((await s.send(s.tokenA,'/presenter/offers/'+box.id+'/delivery',{carriage:550,status:'delivered'})).status).toBe(201);
 const cart=await (await s.send(s.tokenA,'/presenter/offers',{...s.offerBody('export-a','tea-a-2'),binding:'digital'})).json() as {id:string};
 expect((await s.send(s.tokenA,'/presenter/offers/'+cart.id+'/carriage-quote',{carriage:300})).status).toBe(201);
 const other=await (await s.send(s.tokenB,'/presenter/offers',{...s.offerBody('export-b','tea-b'),binding:'digital'})).json() as {id:string};
 expect((await s.send(s.tokenB,'/presenter/offers/'+other.id+'/carriage-quote',{carriage:900})).status).toBe(201);

 const noteText='商品🙂'.repeat(60_000);
 await s.unit.run(store=>{
  const {engine}=memberRuntime(store,config);
  for(const id of [box.id,cart.id]){
   const candidate=engine.mustGet(id).candidates[0]!;
   engine.addNote({candidate:candidate.id,author:HOUSE,text:noteText,shared_with:['merchant']});
  }
 });
 const read=await s.send(s.tokenA,'/presenter/export');expect(read.status).toBe(200);
 const text=await read.text(),body=JSON.parse(text);
 expect(Buffer.byteLength(text)).toBeGreaterThan(1_048_576);
 expect(body.protocol.notes.map((note:{text:string})=>note.text)).toEqual([noteText,noteText]);
 expect(Object.keys(body).sort()).toEqual(['carriage_quotes','deliveries','protocol']);
 expect(body.protocol).toMatchObject({format:'valence-merchant/1',presenter:s.a.presenter.id});
 expect(Object.keys(body.protocol).sort()).toEqual(['configs','exported_at','format','notes','offers','presenter','recoveries','settlements']);
 expect(body.protocol.offers.map((o:{id:string})=>o.id).sort()).toEqual([box.id,cart.id].sort());
 expect(body.protocol.configs.map((c:{version:string})=>c.version)).toEqual(['export-a']);
 expect(body.deliveries).toEqual([{offer:box.id,carriage:550,status:'delivered'}]);
 expect(body.carriage_quotes).toEqual([expect.objectContaining({offer:cart.id,carriage:300})]);
 // The carrier code the surface generated, and every trace of shop B.
 expect(text).not.toContain('dev-');
 for(const foreign of [other.id,s.b.presenter.id,s.b.merchant.id,'export-b'])expect(text).not.toContain(foreign);

 const theirs=await (await s.send(s.tokenB,'/presenter/export')).json() as any;
 expect(theirs.protocol.offers.map((o:{id:string})=>o.id)).toEqual([other.id]);
 expect(theirs.deliveries).toEqual([]);
 expect((await s.send(s.tokenA,'/presenter/export?presenter='+s.b.presenter.id)).status).toBe(400);
 expect((await s.send('apr1_'+'x'.repeat(43),'/presenter/export')).status).toBe(401);
});

// §6.6, question 70. A shop appends a correction to its own settled offer
// and reads the receipt back; the body carries no `offer` (the engine takes
// it from the path, exactly as the member GET does), and an id the merchant
// was not paid on or a signature the merchant did not make are the engine's
// own refusals, passed through unchanged.
test('question 70: a presenter forwards a signed correction and reads its receipt, only for its own offer',async()=>{
 const s=await setup();
 expect((await s.send(s.tokenA,'/presenter/configs',s.a.catalogue('c-1'))).status).toBe(201);
 expect((await s.send(s.tokenA,'/presenter/disclosures',s.a.disclosure())).status).toBe(201);
 const created=await s.send(s.tokenA,'/presenter/offers',{...s.offerBody('c-1','tea-a'),binding:'digital'});
 expect(created.status).toBe(201);
 const offer=await created.json() as {id:string;candidates:{id:string}[]};
 expect((await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/present',{})).status).toBe(200);
 const decisions=[{candidate:offer.candidates[0]!.id,valence:'kept' as const,kept_as:'self' as const}];
 const decisionSignature=sign(null,canonicalDecisions(offer.id,decisions),HOUSEHOLD_PAIR.privateKey).toString('base64');
 const settlement=await s.unit.run(async store=>{
  const r=memberRuntime(store,config);
  await r.engine.decide(offer.id,decisions,decisionSignature);
  return r.engine.settle(offer.id);
 });
 const path='/presenter/offers/'+offer.id+'/corrections';
 const signed=(fields:{id:string;offer:string;merchant:string;amount:number;kind:'refund'|'collection';note:string;corrected_at:number},key=s.a.merchant.pair.privateKey)=>{
  const signature=sign(null,canonicalCorrection(fields),key).toString('base64');
  const {offer:_omit,...rest}=fields;
  return {...rest,signature};
 };
 const fields={id:'r-1',offer:offer.id,merchant:s.a.merchant.id,amount:500,kind:'refund' as const,note:'damaged in transit',corrected_at:settlement.settled_at+1};
 const good=signed(fields);
 // Another presenter's offer answers exactly like one that does not exist.
 expect((await s.send(s.tokenB,path,good)).status).toBe(404);
 const first=await s.send(s.tokenA,path,good);expect(first.status).toBe(201);
 const retried=await s.send(s.tokenA,path,good);expect(retried.status).toBe(200);
 expect(await retried.json()).toEqual(await first.json());
 // An unknown field is refused here, before the engine is ever asked.
 expect((await s.send(s.tokenA,path,{...good,extra:'unexpected'})).status).toBe(400);
 // A signature by the wrong key passes through as the engine's own refusal.
 const forgedFields={...fields,id:'r-2'};
 const forged=signed(forgedFields,s.a.presenter.pair.privateKey);
 const badSignature=await s.send(s.tokenA,path,forged);
 expect(badSignature.status).toBe(422);expect((await badSignature.json()).error).toBe('bad_signature');
 const receipt=await s.send(s.tokenA,path);expect(receipt.status).toBe(200);
 expect(await receipt.json()).toEqual({offer:offer.id,original:{charged:settlement.charged,carriage:null},corrections:[{...fields,signature:good.signature}],net:settlement.charged-500});
 expect((await s.send(s.tokenB,path)).status).toBe(404);
 // §6.6a. The refund came back: the shop records it through the same credential, and the receipt then owes it.
 const returnsPath='/presenter/offers/'+offer.id+'/returns';
 const returnFields={correction:'r-1',offer:offer.id,merchant:s.a.merchant.id,state:'returned' as const,note:'the issuer sent it back',at:fields.corrected_at+1};
 const {offer:_o,...returnBody}={...returnFields,signature:sign(null,canonicalCorrectionReturn(returnFields),s.a.merchant.pair.privateKey).toString('base64')};
 expect((await s.send(s.tokenB,returnsPath,returnBody)).status).toBe(404);
 const recorded=await s.send(s.tokenA,returnsPath,returnBody);expect(recorded.status).toBe(201);
 expect((await s.send(s.tokenA,returnsPath,returnBody)).status).toBe(200);
 const unknown=await s.send(s.tokenA,returnsPath,{...returnBody,correction:'r-404'});
 expect(unknown.status).toBe(404);expect((await unknown.json()).error).toBe('unknown_correction');
 const owed=await (await s.send(s.tokenA,path)).json();
 expect(owed.returns).toEqual([{...returnFields,signature:returnBody.signature}]);
 expect(owed.owed).toBe(500);expect(owed.net).toBe(settlement.charged-500);
});
test('§14.3: a presenter cannot write an offer to a household this host holds no member for, and the refusal says nothing about why',async()=>{
 const s=await setup();
 expect((await s.send(s.tokenA,'/presenter/configs',s.a.catalogue('a-1'))).status).toBe(201);
 expect((await s.send(s.tokenA,'/presenter/disclosures',s.a.disclosure())).status).toBe(201);
 const stranger={...s.offerBody('a-1','tea-a'),household:'key:'+'A'.repeat(43)};
 const refused=await s.send(s.tokenA,'/presenter/offers',stranger);
 expect(refused.status).toBe(404);
 expect(await refused.json()).toMatchObject({error:'household_unavailable'});
});

// Clause 59. A presenter records what it considered and argued against, per
// candidate; the mandate clause the engine requires is filled from the
// offer's own mandate record, never taken from what the shop sends.
test('clause 59: a presenter records a deliberation and the engine fills its mandate, only for its own open offer',async()=>{
 const s=await setup();
 expect((await s.send(s.tokenA,'/presenter/configs',s.a.catalogue('delib-1'))).status).toBe(201);
 expect((await s.send(s.tokenA,'/presenter/disclosures',s.a.disclosure())).status).toBe(201);
 const created=await s.send(s.tokenA,'/presenter/offers',s.offerBody('delib-1','tea-a'));
 expect(created.status).toBe(201);
 const offer=await created.json() as {id:string;candidates:{id:string}[]},candidate=offer.candidates[0]!.id;
 const path='/presenter/offers/'+offer.id+'/deliberation';
 const deliberation={per_candidate:{[candidate]:{alternatives:['a rival tea','no tea at all'],argument_against:'this one keeps longer and costs less'}},excluded:[]};
 // Another presenter's offer answers exactly like one that does not exist.
 expect((await s.send(s.tokenB,path,deliberation)).status).toBe(404);
 const rendered=()=>s.unit.run(store=>{const r=memberRuntime(store,config);return new ApprovalDesk(store).render(r.engine,r.engine.mustGet(offer.id,Date.now()),undefined);});
 // §14.3's own refusal, before anything is recorded.
 expect(await rendered()).toMatchObject({missing:expect.any(String)});
 // A shop cannot state the household's mandate itself.
 expect((await s.send(s.tokenA,path,{...deliberation,mandate:{kind:'standing',scope:'forged',lapses_at:1}})).status).toBe(400);
 // Missing a candidate.
 expect((await s.send(s.tokenA,path,{per_candidate:{},excluded:[]})).status).toBe(400);
 // An extra, unknown candidate.
 expect((await s.send(s.tokenA,path,{per_candidate:{...deliberation.per_candidate,stranger:{alternatives:['x'],argument_against:'y'}},excluded:[]})).status).toBe(400);
 // A blank alternative, and a blank argument.
 expect((await s.send(s.tokenA,path,{per_candidate:{[candidate]:{alternatives:[''],argument_against:'still an argument'}},excluded:[]})).status).toBe(400);
 expect((await s.send(s.tokenA,path,{per_candidate:{[candidate]:{alternatives:['x'],argument_against:'   '}},excluded:[]})).status).toBe(400);
 const sent=await s.send(s.tokenA,path,deliberation);
 expect(sent.status).toBe(201);expect(await sent.json()).toEqual({ok:true});
 const approval=await rendered() as any;
 expect(approval.missing).toBeUndefined();
 expect(approval.mandate).toEqual({kind:'standing',scope:MANDATE,lapses_at:expect.any(Number)});
 expect(approval.candidates).toEqual([expect.objectContaining({id:candidate,alternatives:deliberation.per_candidate[candidate]!.alternatives,argument_against:deliberation.per_candidate[candidate]!.argument_against})]);
 // Re-recording on a still-open offer replaces the previous deliberation.
 const replacement={per_candidate:{[candidate]:{alternatives:['a third option'],argument_against:'cheaper still'}},excluded:[]};
 expect((await s.send(s.tokenA,path,replacement)).status).toBe(201);
 expect(((await rendered()) as any).candidates[0].alternatives).toEqual(['a third option']);
});

test('clause 59: a deliberation refuses on a decided offer',async()=>{
 const s=await setup();
 expect((await s.send(s.tokenA,'/presenter/configs',s.a.catalogue('delib-2'))).status).toBe(201);
 expect((await s.send(s.tokenA,'/presenter/disclosures',s.a.disclosure())).status).toBe(201);
 const created=await s.send(s.tokenA,'/presenter/offers',{...s.offerBody('delib-2','tea-a'),binding:'digital'});
 expect(created.status).toBe(201);
 const offer=await created.json() as {id:string;candidates:{id:string}[]},candidate=offer.candidates[0]!.id;
 expect((await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/present',{})).status).toBe(200);
 const decisions=[{candidate,valence:'kept' as const,kept_as:'self' as const}];
 const decisionSignature=sign(null,canonicalDecisions(offer.id,decisions),HOUSEHOLD_PAIR.privateKey).toString('base64');
 await s.unit.run(store=>{const r=memberRuntime(store,config);return r.engine.decide(offer.id,decisions,decisionSignature);});
 const deliberation={per_candidate:{[candidate]:{alternatives:['x'],argument_against:'y'}},excluded:[]};
 const refused=await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/deliberation',deliberation);
 expect(refused.status).toBe(409);expect((await refused.json()).error).toBe('offer_not_open');
});

test('clause 59: a deliberation refuses when the offer names a mandate this host holds no record for',async()=>{
 const s=await setup();
 expect((await s.send(s.tokenA,'/presenter/configs',s.a.catalogue('delib-3'))).status).toBe(201);
 expect((await s.send(s.tokenA,'/presenter/disclosures',s.a.disclosure())).status).toBe(201);
 // A mandate id shaped like this household's own, and never recorded here.
 const ghostMandate=HOUSE+'.ghost';
 const created=await s.send(s.tokenA,'/presenter/offers',{...s.offerBody('delib-3','tea-a'),mandate:ghostMandate});
 expect(created.status).toBe(201);
 const offer=await created.json() as {id:string;candidates:{id:string}[]};
 const unavailable=await s.send(s.tokenA,'/presenter/offers/'+offer.id+'/deliberation',{per_candidate:{[offer.candidates[0]!.id]:{alternatives:['x'],argument_against:'y'}},excluded:[]});
 expect(unavailable.status).toBe(409);expect((await unavailable.json()).error).toBe('mandate_unavailable');
});

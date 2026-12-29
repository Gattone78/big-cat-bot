
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDeviceStatus, findDeviceMatches, answerDeviceStatus, resolveStatusFollowup, parseShadeCommand, runShadeCommand, parseLightCommand, runLightCommand } from './device-status.js';
import { deviceOperationRequest, deviceQuestion, deviceReceiptReply } from './ha-receipts.js';

const entry = (entity_id, state, attributes = {}) => ({entity_id,state,attributes});
const answer = (q, matches) => answerDeviceStatus(parseDeviceStatus(q, 'jasper,jaspar'), async () => matches);
test('status turns are separated from device commands', () => {
  assert.deepEqual(parseDeviceStatus('Jasper, how bright are the living room lights?', 'jasper,jaspar'),
    {query:'living room lights',domain:'light',includeLevel:true});
  assert.equal(parseDeviceStatus('What is the position of the shades?').domain,'cover');
  assert.equal(parseDeviceStatus('Are the office blinds closed?').domain,'cover');
  assert.equal(parseDeviceStatus('Are the kitchen lights on?').domain,'light');
  for (const q of ['Turn the kitchen lights on', 'Can you turn the kitchen lights on?', 'Are the lights off? Turn them on.', 'How bright are the lights and then turn them off?', 'Is the door open?', 'What is the weather?']) {
    assert.equal(parseDeviceStatus(q),null,q);
  }
});
test('same-name lights clarify; room prefix and entity ID disambiguate', () => {
  const states = [entry('light.main_1','off',{friendly_name:'Main lights'}), entry('light.main_2','on',{friendly_name:'Main lights'}), entry('switch.kitchen','on')];
  const names = [{entity_id:'light.main_1',name:'Kitchen Main Lights'},{entity_id:'light.main_2',name:'Office Main Lights'}];
  assert.equal(findDeviceMatches(states,parseDeviceStatus('Are the main lights on?'),names).length,2);
  assert.equal(findDeviceMatches(states,parseDeviceStatus('Are the main lights in the kitchen on?'),names)[0].entity_id,'light.main_1');
  assert.equal(findDeviceMatches(states,parseDeviceStatus('Is light.main_2 on?'),names)[0].entity_id,'light.main_2');
});
test('live reading on every turn, including off with old brightness', async () => {
  let reads=0;
  const reader=async () => ++reads===1 ? [entry('light.lamp','on',{brightness:64})] : [entry('light.lamp','off',{brightness:255})];
  const intent=parseDeviceStatus('How bright is the lamp?');
  assert.match(await answerDeviceStatus(intent,reader),/25 percent/);
  assert.match(await answerDeviceStatus(intent,reader),/off/);
  assert.equal(reads,2);
  assert.match(await answer('How bright is the lamp?',[entry('light.lamp','on',{brightness:254})]),/99 percent/);
  assert.match(await answer('How bright is the lamp?',[entry('light.lamp','on',{})]),/not reporting/);
});
test('shade levels, moving, inconsistent, and unknown', async () => {
  const q='Are the office shades open?';
  for(const [state,position,expected] of [['open',100,/fully open/],['open',50,/50 percent open/],['closed',0,/closed/],['closing',50,/closing/],['closed',100,/conflicting/],['unknown',0,/cannot confirm/]]) {
    assert.match(await answer(q,[entry('cover.office',state,{current_position:position})]),expected);
  }
});
test('failed and ambiguous lookups cannot produce a guessed state', async () => {
  assert.match(await answer('Is the lamp on?',[]),/couldn't find/);
  assert.match(await answer('Is the lamp on?',[entry('light.a','on'),entry('light.b','off')]),/more than one/);
  assert.match(await answerDeviceStatus(parseDeviceStatus('Is the lamp on?'),async()=>{throw Error('offline');}),/don't know/);
});

test('production read helper uses Home Assistant GET with no write fallback', async () => {
  const { createServer } = await import('node:http');
  const requests = [];
  const server = createServer((req,res) => {
    requests.push([req.method,req.url]);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify([entry('light.lamp',requests.length === 1 ? 'on' : 'off',{brightness:64})]));
  });
  await new Promise((resolve) => server.listen(0,'127.0.0.1',resolve));
  const previous = {HA_URL:process.env.HA_URL,HA_TOKEN:process.env.HA_TOKEN};
  try {
    process.env.HA_URL = 'http://127.0.0.1:' + server.address().port;
    process.env.HA_TOKEN = 'test-only';
    const { readDeviceStatus, haPrompt } = await import('./ha.js');
    const intent=parseDeviceStatus('How bright is the lamp?');
    const read=(i)=>readDeviceStatus(i,[]);
    assert.match(await answerDeviceStatus(intent,read),/25 percent/);
    assert.match(await answerDeviceStatus(intent,read),/off/);
    assert.deepEqual(requests,[['GET','/api/states'],['GET','/api/states']]);
    assert.doesNotMatch(haPrompt([{entity_id:'light.lamp',name:'Lamp',state:'offline-marker'}]),/offline-marker/);
  } finally {
    for (const [k,v] of Object.entries(previous)) if(v===undefined) delete process.env[k]; else process.env[k]=v;
    await new Promise((resolve)=>server.close(resolve));
  }
});


test('the spoken backdoor status question never produces a guessed shade status', async () => {
  const intents = [
    'Hey Jasper, what\u2019s the status of the backdoor shades?',
    "Hey Jasper, what's the status of the backdoor shades?",
    'Hey, Jasper, what is the status of the back door shades?',
  ];
  const states = ['left','middle','right'].map((side,i)=>entry('cover.kitchen_'+side+'_back_door',i?'closed':'opening',{current_position:i?0:100}));
  for(const utterance of intents) {
    const intent=parseDeviceStatus(utterance,'jasper,jaspar');
    assert.equal(intent?.domain,'cover',utterance);
    const matches=findDeviceMatches(states,intent,[]);
    assert.equal(matches.length,3);
    assert.match(await answerDeviceStatus(intent,async()=>matches),/more than one match/);
  }
  assert.equal(parseDeviceStatus('Hey Jasper, close the backdoor shades','jasper'),null);
});


test('a clarification answer re-reads the selected shade by exact entity id', async () => {
  const intent=parseDeviceStatus("Hey Jasper, what's the status of the backdoor shades?",'jasper');
  const left={...entry('cover.kitchen_left_back_door','closed',{current_position:0}),statusName:'Kitchen Left Back Door'};
  const right={...entry('cover.kitchen_right_back_door','closed',{current_position:0}),statusName:'Kitchen Right Back Door'};
  const pending={intent,matches:[left,right],expiresAt:5000};
  const follow=resolveStatusFollowup('The kitchen left back door.',pending,4000);
  assert.equal(follow?.query,left.entity_id);
  assert.equal(resolveStatusFollowup('The left one.',pending,4000)?.query,left.entity_id);
  assert.equal(resolveStatusFollowup('Close the left shade',pending,4000),null);
  assert.equal(resolveStatusFollowup('The back door.',pending,4000),null);
  assert.equal(resolveStatusFollowup('The left one.',pending,5001),null);
  assert.match(await answerDeviceStatus(follow,async ({query}) => {
     assert.equal(query,left.entity_id);
     return [entry(query,'opening',{current_position:100})];
  }),/100 percent open.*still marks it as opening/);
});


test('only a clear shade command takes the direct action path', () => {
  for(const utterance of ['Hey Jasper, open the fireplace shades.', 'Hey, Jasper, could you please open the fireplace shades?']) {
    assert.deepEqual(parseShadeCommand(utterance,'jasper'),{query:'fireplace shades',domain:'cover',action:'turn_on'});
  }
  assert.equal(parseShadeCommand('Jasper, close my fireplace shades please','jasper')?.action,'turn_off');
  for (const utterance of ['Are the fireplace shades open?', 'Why did they open the shades?', 'Open the shades and close the door', 'Open the garage cover', "Don't open the shades"]) {
    assert.equal(parseShadeCommand(utterance,'jasper'),null,utterance);
  }
});

test('named fireplace group command targets that group and never claims physical movement', async () => {
  const group=entry('cover.fireplace_shades','opening',{friendly_name:'Fireplace Shades',supported_features:143,entity_id:['cover.left_fireplace','cover.right_fireplace']});
  const left=entry('cover.left_fireplace','opening',{friendly_name:'Left Fireplace'});
  const right=entry('cover.right_fireplace','open',{friendly_name:'Right Fireplace'});
  const all=[group,left,right];
  const inventory=all.map(s=>({entity_id:s.entity_id,name:s.attributes.friendly_name}));
  const calls=[];
  const control=async args=>{calls.push(args);return {accepted:true,state:'closed',current_position:0};};
  const intent=parseShadeCommand('Hey Jasper, open the fireplace shades','jasper');
  const read=async i=>findDeviceMatches(all,i,inventory);
  assert.equal(await runShadeCommand(intent,read,inventory,control),'Home Assistant accepted the request to open Fireplace Shades.');
  assert.match(await runShadeCommand(parseShadeCommand('Close the fireplace shades'),read,inventory,control),/accepted the request to close/);
  assert.deepEqual(calls,[{entity_id:group.entity_id,action:'turn_on'},{entity_id:group.entity_id,action:'turn_off'}]);
  const denied=async()=>{assert.fail('unexpected device write');};
  assert.match(await runShadeCommand(intent,read,inventory.slice(0,1),denied),/can't safely control every shade/);
  assert.match(await runShadeCommand(intent,async()=>[left,right],inventory,denied),/more than one match/);
  assert.match(await runShadeCommand(intent,async()=>[{...left,state:'unavailable'}],inventory,denied),/can't safely control/);
  assert.match(await runShadeCommand(intent,read,inventory,async()=>({error:'not allowed'})),/didn't confirm/);
  assert.equal(await runShadeCommand(intent,read,inventory,denied,AbortSignal.abort()),null);
});

test('mock HA confirms per-shade read and POSTs only to the exact open and close services', async () => {
  const {createServer}=await import('node:http');
  const members=['cover.left_fireplace','cover.right_fireplace'];
  const group=entry('cover.fireplace_shades','opening',{friendly_name:'Fireplace Shades',current_position:50,supported_features:143,entity_id:members});
  const rows=[group,entry(members[0],'opening',{current_position:0,friendly_name:'Left'}),
    entry(members[1],'open',{current_position:100,friendly_name:'Right'})];
  const inventory=rows.map(s=>({entity_id:s.entity_id,name:s.attributes.friendly_name}));
  const requests=[];
  const server=createServer(async (req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    requests.push([req.method,req.url,body?JSON.parse(body):null]);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(req.url==='/api/states'?rows:req.method==='POST'?[]:group));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const previous={HA_URL:process.env.HA_URL,HA_TOKEN:process.env.HA_TOKEN};
  try {
    process.env.HA_URL='http://127.0.0.1:'+server.address().port;
    process.env.HA_TOKEN='test-only';
    const {readDeviceStatus,controlEntity}=await import('./ha.js?shade-tests');
    const read=i=>readDeviceStatus(i,inventory);
    const response=await answerDeviceStatus(parseDeviceStatus('Are the fireplace shades open?'),read);
    assert.match(response,/Left: 0 percent open.*movement is unconfirmed/);
    assert.match(response,/Right: it is fully open/);
    assert.doesNotMatch(response,/50 percent/);
    assert.deepEqual(requests,[['GET','/api/states',null]]);
    for(const action of ['open','close']) {
      assert.match(await runShadeCommand(parseShadeCommand(action+' the fireplace shades'),read,inventory,controlEntity),/accepted the request/);
    }
    assert.deepEqual(requests.filter(x=>x[0]==='POST'),[
      ['POST','/api/services/cover/open_cover',{entity_id:group.entity_id}],
      ['POST','/api/services/cover/close_cover',{entity_id:group.entity_id}],
    ]);
  } finally {
    for (const [k,v] of Object.entries(previous)) if(v===undefined) delete process.env[k]; else process.env[k]=v;
    await new Promise(resolve=>server.close(resolve));
  }
});

test('explicit light commands parse without turning questions into actions', () => {
  assert.deepEqual(parseLightCommand('Hey Jasper, turn on the island lights.', 'jasper'),{domain:'light',query:'island lights',action:'turn_on'});
  assert.deepEqual(parseLightCommand('Hey, Jasper, turn the entryway light off.', 'jasper'),{domain:'light',query:'entryway light',action:'turn_off'});
  assert.deepEqual(parseLightCommand('Set the island lights to 40 percent'),{domain:'light',query:'island lights',action:'set_brightness',value:40});
  for(const phrase of ['Are the island lights on?', 'Are the island lights at full brightness?', 'Do not turn on the island lights', 'Turn on the lights and open the shades']) assert.equal(parseLightCommand(phrase),null,phrase);
  assert.equal(parseDeviceStatus('Are the island lights at full brightness?').includeLevel,true);
});

test('island numbered family and exact entryway group use only authorized light services', async () => {
  const {createServer}=await import('node:http');
  const island=['light.kitchen_island_1','light.kitchen_island_2'];
  const entryway='light.entryway', ceiling='light.entryway_ceiling';
  const rows=[
    entry(island[0],'off',{friendly_name:'Kitchen Island 1',brightness:255,supported_color_modes:['xy']}),
    entry(island[1],'on',{friendly_name:'Kitchen Island 2',brightness:102,supported_color_modes:['xy']}),
    entry(entryway,'off',{friendly_name:'Entryway',entity_id:[ceiling],supported_color_modes:['xy']}),
    entry(ceiling,'off',{friendly_name:'Entryway Ceiling',supported_color_modes:['xy']}),
  ];
  const inventory=rows.map(s=>({entity_id:s.entity_id,name:s.attributes.friendly_name}));
  const posts=[];
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    if(req.method==='POST') posts.push([req.url,JSON.parse(body)]);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(req.url==='/api/states'?rows:req.method==='POST'?[]:rows.find(s=>req.url.endsWith(s.entity_id))));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const previous={HA_URL:process.env.HA_URL,HA_TOKEN:process.env.HA_TOKEN};
  try {
    process.env.HA_URL='http://127.0.0.1:'+server.address().port;
    process.env.HA_TOKEN='test-only';
    const {readDeviceStatus,controlEntity}=await import('./ha.js?light-tests');
    const read=i=>readDeviceStatus(i,inventory);
    const gets=await answerDeviceStatus(parseDeviceStatus('Are the island lights at full brightness?'),read);
    assert.match(gets,/Island 1 is off.*Island 2 is on at 40 percent brightness/);
    assert.match(await runLightCommand(parseLightCommand('Turn on the island lights'),read,inventory,controlEntity),/accepted.*Island 1 and Kitchen Island 2/);
    assert.match(await runLightCommand(parseLightCommand('Turn off the entryway light'),read,inventory,controlEntity),/accepted.*Entryway/);
    assert.match(await runLightCommand(parseLightCommand('Set the island lights to 35 percent'),read,inventory,controlEntity),/accepted.*35 percent/);
    assert.match(await runLightCommand(parseLightCommand('Set the island lights to 105 percent'),read,inventory,controlEntity),/between 0 and 100/);
    assert.match(await runLightCommand(parseLightCommand('Turn off the island light'),read,inventory,controlEntity),/more than one/);
    assert.match(await runLightCommand(parseLightCommand('Turn off the entryway light'),read,inventory.filter(e=>e.entity_id!==ceiling),controlEntity),/can't safely/);
    assert.deepEqual(posts,[
      ...island.map(entity_id=>['/api/services/light/turn_on',{entity_id}]),
      ['/api/services/light/turn_off',{entity_id:entryway}],
      ...island.map(entity_id=>['/api/services/light/turn_on',{entity_id,brightness_pct:35}]),
    ]);
  } finally {
    for (const [k,v] of Object.entries(previous)) if(v===undefined) delete process.env[k]; else process.env[k]=v;
    await new Promise(resolve=>server.close(resolve));
  }
});

test('recovered island light works while the other stays unavailable', async () => {
  const inventory=[{entity_id:'light.kitchen_island_1',name:'Kitchen Island 1'}, {entity_id:'light.kitchen_island_2',name:'Kitchen Island 2'}];
  const states=inventory.map((e,i)=>entry(e.entity_id,i===1?'unavailable':'off',{friendly_name:e.name}));
  const read=async i=>findDeviceMatches(states,i,inventory);
  const submitted=[];
  const act=async args=>{submitted.push(args.entity_id);return {accepted:true};};
  assert.match(await runLightCommand(parseLightCommand('Hey Jasper, turn on the island lights','jasper'),read,inventory,act),
    /accepted.*Kitchen Island 1.*unavailable: Kitchen Island 2/);
  assert.deepEqual(submitted,['light.kitchen_island_1']);
  const alias=parseLightCommand('Hey Jasper, turn on Island 1.','jasper',inventory);
  assert.equal(alias.query,'Island 1');
  assert.equal((await read(alias))[0].entity_id,'light.kitchen_island_1');
  assert.match(await runLightCommand(alias,read,inventory,async()=>({state:'on'})),/could not confirm/);
});

test('unverified model claims never become household command receipts', () => {
 const acceptance=(entity_id,action,result)=>({kind:'control_entity',args:{entity_id,action},result});
 const inventory=[{entity_id:'climate.hall',name:'Hall Thermostat'},{entity_id:'fan.office',name:'Office Fan'}];
 for(const [text,draft] of [
  ['Hey, Jasper, set the thermostat to 71', 'Already set it to 71.'],
  ['Turn on the office fan', 'The fan is on.'],
  ['Turn on Island 1', 'Island 1 is on.'],
  ['Switch it off', 'Done.'],
 ]) {
  assert.equal(deviceOperationRequest(text,inventory),true);
  assert.match(deviceReceiptReply({text,draft,inventory}),/didn't send/);
 }
 const result=deviceReceiptReply({
  text:'Turn on the fan',draft:'The fan is now running; thermostat set.',
  inventory,receipts:[
    acceptance('fan.office','turn_on',{accepted:true,name:'Office Fan',state:'off'}),
    acceptance('climate.hall','set_temperature',{error:'timed out'}),
  ],
 });
 assert.match(result,/accepted the request to turn on Office Fan/);
 assert.match(result,/could not confirm.*Hall Thermostat/);
 assert.doesNotMatch(result,/now running|thermostat set/i);
 assert.equal(deviceOperationRequest('Did you turn on the office fan?',inventory),false);
 assert.equal(deviceQuestion('What is the thermostat set to?',inventory),true);
 assert.match(deviceReceiptReply({text:'Is the fan on?',draft:'The office fan is on.',inventory}),/couldn't verify/);
 const status=deviceReceiptReply({text:'What is the thermostat set to?',draft:'Ninety.',inventory,
  receipts:[{kind:'get_state',result:{matches:[{entity_id:'climate.hall',name:'Hall Thermostat',state:'heat',temperature:71}]}}]});
 assert.match(status,/heat, set point 71/);
 assert.equal(deviceReceiptReply({text:'Tell me a joke',draft:'A joke.',inventory}),'A joke.');
 assert.equal(deviceReceiptReply({draft:'I turned off the fan.',inventory,autonomous:true}),'SKIP');
});

test('HA acceptance survives a failed readback, but a failed write cannot be called accepted', async () => {
  const {createServer}=await import('node:http');
  const requests=[];
  const server=createServer((req,res)=>{
    requests.push([req.method,req.url]);
    res.setHeader('Content-Type','application/json');
    if(req.url==='/api/services/fan/turn_on'){res.end('[]');return;}
    res.statusCode=503;res.end('{}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const previous={HA_URL:process.env.HA_URL,HA_TOKEN:process.env.HA_TOKEN};
  try {
    process.env.HA_URL='http://127.0.0.1:'+server.address().port;
    process.env.HA_TOKEN='test-only';
    const {controlEntity}=await import('./ha.js?receipt-tests');
    assert.deepEqual(await controlEntity({entity_id:'fan.office',action:'turn_on'}),{entity_id:'fan.office',action:'turn_on',accepted:true});
    await assert.rejects(controlEntity({entity_id:'fan.office',action:'turn_off'}));
    assert.deepEqual(requests,[['POST','/api/services/fan/turn_on'],['GET','/api/states/fan.office'],['POST','/api/services/fan/turn_off']]);
  } finally {
    for (const [k,v] of Object.entries(previous)) if(v===undefined) delete process.env[k]; else process.env[k]=v;
    await new Promise(resolve=>server.close(resolve));
  }
});

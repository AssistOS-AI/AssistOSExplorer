import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { openNotificationStore, operation } from '../lib/store.mjs';
import { deliverPending } from '../lib/delivery.mjs';

const app = 'agent:App/site';
const event = { action:'publish',userId:'user:a',key:'published:1',title:'Book published',href:'account/dashboard.html?tab=books' };
const browser = id => 'https://fcm.googleapis.com/fcm/send/' + id;
function subscribe(db, id, userId = event.userId) {
  const client = createECDH('prime256v1');
  return operation(db,app,{ action:'subscribe',userId,endpoint:browser(id),contact:'https://example.test',
    keys:{p256dh:client.generateKeys().toString('base64url'),auth:randomBytes(16).toString('base64url')} });
}

test('one inbox per application and user, with repeat-safe publication and shared read state', () => {
  const db = openNotificationStore(':memory:');
  try {
    const {userId} = event;
    const {id} = operation(db,app,event,1);
    assert.equal(operation(db,app,event,2).id,id);
    assert.equal(operation(db,'agent:Other/site',{action:'summary',userId}).unread,0);
    assert.equal(operation(db,app,{action:'summary',userId:'user:b'}).unread,0);
    operation(db,app,{action:'read',userId:'user:b',id},3);
    assert.equal(operation(db,app,{action:'list',userId}).unread,1);
    operation(db,app,{action:'read',userId,id},4);
    assert.deepEqual(operation(db,app,{action:'list',userId}),{unread:0,items:[]});
    for(const href of ['../other','//example.org','https://example.org','%2e%2e/other']) {
      assert.throws(() => operation(db,app,{...event,href}),/Invalid/);
    }
  } finally { db.close(); }
});

test('same account receives push on each subscribed browser, with independent retry and opt out', async () => {
  const db = openNotificationStore(':memory:');
  try {
    subscribe(db,'one'); subscribe(db,'two');
    operation(db,app,event,1);
    const sent = [];
    let now = 100;
    await deliverPending(db, async (endpoint,{headers,redirect}) => {
      sent.push(endpoint);
      assert.equal(redirect,'error');
      assert.equal(headers['Content-Encoding'],'aes128gcm');
      return {ok:endpoint===browser('one'),status:endpoint===browser('one')?201:503};
    },()=>now);
    assert.deepEqual(sent.sort(),[browser('one'),browser('two')]);
    await deliverPending(db, async () => assert.fail('Retransmitted too early'),()=>now);
    now += 60_000;
    await deliverPending(db, async endpoint => {
      assert.equal(endpoint,browser('two'));
      return {ok:false,status:410};
    },()=>now);
    assert.deepEqual(db.prepare('SELECT endpoint FROM devices').all().map(row=>row.endpoint),[browser('one')]);
    operation(db,app,{action:'unsubscribe',userId:'user:b',endpoint:browser('one')});
    assert.equal(db.prepare('SELECT count(*) AS n FROM devices').get().n,1);
    operation(db,app,{action:'unsubscribe',userId:event.userId,endpoint:browser('one')});
    assert.equal(db.prepare('SELECT count(*) AS n FROM devices').get().n,0);
  } finally { db.close(); }
});

test('a new or reassigned browser does not receive events from a different owner or its previous inbox', async () => {
  const db = openNotificationStore(':memory:');
  try {
    subscribe(db,'shared');
    operation(db,app,event);
    subscribe(db,'shared','user:b');
    let attempts = 0;
    await deliverPending(db, async () => { attempts++; return {ok:true,status:201}; });
    assert.equal(attempts,0);
    assert.equal(operation(db,app,{action:'summary',userId:event.userId}).unread,1);
    assert.throws(() => operation(db,app,{action:'subscribe',userId:event.userId,endpoint:'https://127.0.0.1/push'}),/Invalid/);
  } finally { db.close(); }
});

test('visiting a target clears only its unread notifications within the recipient inbox', () => {
  const db = openNotificationStore(':memory:');
  try {
    const {userId} = event;
    const href = event.href + '&book=bk-example';
    operation(db,app,event,1);
    operation(db,app,{...event,key:'one',href},2);
    operation(db,app,{...event,key:'two',href},3);
    operation(db,'agent:Other/site',{...event,href},4);
    operation(db,app,{...event,userId:'user:b',href},5);
    assert.deepEqual(operation(db,app,{action:'read-target',userId,href},6),{unread:1});
    assert.deepEqual(operation(db,app,{action:'list',userId}).items.map(notice=>notice.href),[event.href]);
    assert.equal(operation(db,'agent:Other/site',{action:'summary',userId}).unread,1);
    assert.equal(operation(db,app,{action:'summary',userId:'user:b'}).unread,1);
    assert.throws(() => operation(db,app,{action:'read-target',userId,href:''}),/Invalid/);
  } finally { db.close(); }
});

test('optional translation data follows the same recipient and duplicate rules as the notice', t => {
  const db = openNotificationStore(':memory:');
  t.after(() => db.close());
  const i18n = {key:'reward',params:{count:5}};
  operation(db,app,{...event,i18n});
  operation(db,app,{...event,i18n:{key:'other'}});
  const list = userId => operation(db,app,{action:'list',userId}).items;
  assert.equal(list('user:b').length,0);
  assert.deepEqual(list(event.userId)[0].i18n,i18n);
  assert.throws(()=>operation(db,app,{...event,i18n:{key:'bad',params:[]}}),/Invalid notification/);
  operation(db,app,{...event,key:'without-translation'});
  assert.equal(Object.hasOwn(list(event.userId)[0],'i18n'),false);
});

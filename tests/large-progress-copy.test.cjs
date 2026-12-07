const test=require('node:test');
const assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
const {createAppContext}=require('./app-vm.cjs');

function browserStores(){
 const files=new Map(),cache=new Map();
 const state={opfsError:null,cacheError:null};
 const opfs={
  async getDirectoryHandle(){return this},
  async getFileHandle(name,{create=false}={}){
   if(!create&&!files.has(name))throw new Error('Missing file');
   return {
    getFile:async()=>files.get(name),
    createWritable:async()=>{
     let pending;
     return {
      async write(blob){pending=blob},
      async close(){if(state.opfsError)throw state.opfsError;files.set(name,pending)},
      async abort(){}
     };
    }
   };
  },
  async removeEntry(name){files.delete(name)}
 };
 const cacheStore={
  async put(key,response){if(state.cacheError)throw state.cacheError;cache.set(key,await response.blob())},
  async match(key){return cache.has(key)?new Response(cache.get(key)):undefined},
  async delete(key){return cache.delete(key)}
 };
 const globals={crypto:webcrypto,Blob,Response,URL,CompressionStream,DecompressionStream,
  location:{origin:'https://kjorelogg.example'},navigator:{storage:{getDirectory:async()=>opfs}},
  caches:{open:async()=>cacheStore}};
 return {state,files,cache,app:()=>createAppContext(globals)};
}

test('Large OPFS copy survives a fresh context with the original seasonal data intact',async()=>{
 const store=browserStores(),first=store.app();
 const record={snap:{geometry:'Nordmøre'.repeat(1024*1024),state:{driven:['FV70']}},extras:[]};
 const pointer=await first.writeLargeProgressCopy(record);
 assert.equal(pointer.backend,'opfs');
 assert.equal(pointer.format,'gzip');
 const data=await store.app().readLargeProgressCopy(pointer);
 assert.equal(data.snap.geometry,record.snap.geometry);
 assert.equal(data.snap.state.driven[0],'FV70');
 assert.equal(store.cache.size,0);
 await first.pruneLargeProgressCopy(pointer);
 assert.equal(store.files.size,0);
});

test('Write errors can fall back to Cache Storage and failed later attempts preserve prior generations',async()=>{
 const store=browserStores(),app=store.app(),record={snap:{state:{driven:['A']}},extras:[{key:'example',value:4}]};
 const first=await app.writeLargeProgressCopy(record);
 store.state.opfsError=new Error('simulated commit failure');
 const second=await app.writeLargeProgressCopy({...record,extras:[]});
 assert.notEqual(second.id,first.id);
 assert.equal(second.backend,'cache');
 store.state.cacheError=new Error('simulated quota error');
 await assert.rejects(app.writeLargeProgressCopy({broken:true}),/Kunne ikke bekrefte/);
 assert.equal((await store.app().readLargeProgressCopy(first)).extras[0].value,4);
 assert.equal((await store.app().readLargeProgressCopy(second)).extras.length,0);
 assert.equal(store.files.size,1);
 assert.equal(store.cache.size,1);
});

test('Reload verifies stored bytes and rejects malformed pointers before deleting anything',async()=>{
 const store=browserStores(),app=store.app();
 const pointer=await app.writeLargeProgressCopy({snap:{state:{}},extras:[]});
 store.files.set(pointer.id,new Blob([new Uint8Array(pointer.bytes)]));
 await assert.rejects(app.readLargeProgressCopy(pointer),/kontroll/);
 await assert.rejects(app.pruneLargeProgressCopy({...pointer,id:'../private'}),/Ugyldig peker/);
 assert.equal(store.files.size,1);
});

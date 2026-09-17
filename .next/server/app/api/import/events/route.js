(()=>{var e={};e.id=79,e.ids=[79],e.modules={775:(e,t,r)=>{"use strict";r.r(t),r.d(t,{patchFetch:()=>l,routeModule:()=>E,serverHooks:()=>c,workAsyncStorage:()=>h,workUnitAsyncStorage:()=>T});var a={};r.r(a),r.d(a,{GET:()=>p,dynamic:()=>u});var i=r(6559),s=r(8088),n=r(7719),d=r(7444),o=r(5006);let u="force-dynamic";async function p(e){return new Response(new ReadableStream({start(e){(0,o.xE)(e),(async()=>{try{let t=d.fD.count({status:"pending"}),r=d.fD.findMany({where:{status:"pending"},orderBy:[{createdAt:"desc"}],take:50}).map(e=>({id:e.id,data:JSON.parse(e.data),status:e.status,createdAt:e.createdAt})),a=`data: ${JSON.stringify({type:"initial",count:t,items:r})}

`;e.enqueue(new TextEncoder().encode(a))}catch(e){console.error("Error sending initial SSE data:",e)}})();let t=setInterval(()=>{try{e.enqueue(new TextEncoder().encode('data: {"type":"heartbeat"}\n\n'))}catch(r){clearInterval(t),(0,o.EY)(e)}},3e4);return()=>{clearInterval(t),(0,o.EY)(e)}},cancel(){}}),{headers:{"Content-Type":"text/event-stream","Cache-Control":"no-cache",Connection:"keep-alive","Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Cache-Control"}})}let E=new i.AppRouteRouteModule({definition:{kind:s.RouteKind.APP_ROUTE,page:"/api/import/events/route",pathname:"/api/import/events",filename:"route",bundlePath:"app/api/import/events/route"},resolvedPagePath:"F:\\Test\\erodeck\\src\\app\\api\\import\\events\\route.ts",nextConfigOutput:"standalone",userland:a}),{workAsyncStorage:h,workUnitAsyncStorage:T,serverHooks:c}=E;function l(){return(0,n.patchFetch)({workAsyncStorage:h,workUnitAsyncStorage:T})}},846:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-page.runtime.prod.js")},3033:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-unit-async-storage.external.js")},3873:e=>{"use strict";e.exports=require("path")},4870:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-route.runtime.prod.js")},5006:(e,t,r)=>{"use strict";r.d(t,{EY:()=>n,kf:()=>i,xE:()=>s});let a=new Set;function i(e){let t=`data: ${JSON.stringify(e)}

`;a.forEach(e=>{try{e.enqueue(new TextEncoder().encode(t))}catch(t){a.delete(e)}})}function s(e){a.add(e)}function n(e){a.delete(e)}},6487:()=>{},6559:(e,t,r)=>{"use strict";e.exports=r(4870)},7444:(e,t,r)=>{"use strict";r.d(t,{fD:()=>N,UK:()=>l});let a=require("better-sqlite3");var i=r.n(a),s=r(9232),n=r(3873),d=r.n(n);let o=require("fs");var u=r.n(o);let p=null;function E(){if(!p){let e=d().join(process.cwd(),"data"),t=d().join(e,"erodeck.db");u().existsSync(e)||u().mkdirSync(e,{recursive:!0}),(p=new(i())(t)).pragma("journal_mode = WAL"),p.pragma("synchronous = NORMAL"),p.pragma("cache_size = 1000000"),p.pragma("temp_store = memory")}return p}!function(){let e=E();e.exec(`
    CREATE TABLE IF NOT EXISTS videos (
      id TEXT PRIMARY KEY,
      threadURL TEXT NOT NULL,
      threadID INTEGER NOT NULL,
      threadSlug TEXT NOT NULL,
      threadName TEXT NOT NULL,
      threadTags TEXT DEFAULT '[]',
      threadPostDate TEXT NOT NULL,
      threadCategory INTEGER NOT NULL,
      threadOPName TEXT NOT NULL,
      threadOPAvatarURL TEXT NOT NULL,
      thumbnailUrl TEXT NOT NULL,
      videoLinks TEXT DEFAULT '{}',
      funscriptLinks TEXT DEFAULT '{}',
      importDate TEXT NOT NULL,
      isFavorite INTEGER DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `),e.exec(`
    CREATE TABLE IF NOT EXISTS import_queue (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `),e.exec(`
    CREATE INDEX IF NOT EXISTS idx_videos_threadID ON videos(threadID);
    CREATE INDEX IF NOT EXISTS idx_videos_isFavorite ON videos(isFavorite);
    CREATE INDEX IF NOT EXISTS idx_videos_threadCategory ON videos(threadCategory);
    CREATE INDEX IF NOT EXISTS idx_videos_importDate ON videos(importDate);
    CREATE INDEX IF NOT EXISTS idx_import_queue_status ON import_queue(status);
    CREATE INDEX IF NOT EXISTS idx_import_queue_createdAt ON import_queue(createdAt);
  `)}();let h=e=>+!!e,T=e=>1===e,c=()=>new Date().toISOString(),l={findMany:(e={})=>{let t="SELECT * FROM videos WHERE 1=1",r=[];if(e.where){if(void 0!==e.where.threadID&&(t+=" AND threadID = ?",r.push(e.where.threadID)),void 0!==e.where.isFavorite&&(t+=" AND isFavorite = ?",r.push(h(e.where.isFavorite))),e.where.threadCategory?.in){let a=e.where.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.where.threadCategory.in)}e.where.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.where.threadName.contains}%`)),e.where.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.where.threadTags.contains}%`))}if(e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),E().prepare(t).all(...r).map(e=>({...e,isFavorite:T(e.isFavorite)}))},count:e=>{let t="SELECT COUNT(*) as count FROM videos WHERE 1=1",r=[];if(e){if(void 0!==e.threadID&&(t+=" AND threadID = ?",r.push(e.threadID)),void 0!==e.isFavorite&&(t+=" AND isFavorite = ?",r.push(h(e.isFavorite))),e.threadCategory?.in){let a=e.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.threadCategory.in)}e.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.threadName.contains}%`)),e.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.threadTags.contains}%`))}return E().prepare(t).get(...r).count},findUnique:e=>{let t,r="SELECT * FROM videos WHERE ";"id"in e?(r+="id = ?",t=[e.id]):(r+="threadID = ?",t=[e.threadID]);let a=E().prepare(r).get(...t);return a?{...a,isFavorite:T(a.isFavorite)}:null},create:e=>{let t=(0,s.Ak)(),r=c();return E().prepare(`
      INSERT INTO videos (
        id, threadURL, threadID, threadSlug, threadName, threadTags,
        threadPostDate, threadCategory, threadOPName, threadOPAvatarURL,
        thumbnailUrl, videoLinks, funscriptLinks, importDate, isFavorite,
        createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(t,e.threadURL,e.threadID,e.threadSlug,e.threadName,e.threadTags,e.threadPostDate,e.threadCategory,e.threadOPName,e.threadOPAvatarURL,e.thumbnailUrl,e.videoLinks,e.funscriptLinks,r,h(e.isFavorite||!1),r,r),l.findUnique({id:t})},update:(e,t)=>{let r=c(),a=[],i=[];Object.entries(t).forEach(([e,t])=>{"isFavorite"===e?(a.push(`${e} = ?`),i.push(h(t))):void 0!==t&&(a.push(`${e} = ?`),i.push(t))}),a.push("updatedAt = ?"),i.push(r),i.push(e.id);let s=`UPDATE videos SET ${a.join(", ")} WHERE id = ?`;return E().prepare(s).run(...i),l.findUnique(e)},delete:e=>E().prepare("DELETE FROM videos WHERE id = ?").run(e.id).changes>0},N={findMany:(e={})=>{let t="SELECT * FROM import_queue WHERE 1=1",r=[];if(e.where?.status&&(t+=" AND status = ?",r.push(e.where.status)),e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),E().prepare(t).all(...r)},count:e=>{let t="SELECT COUNT(*) as count FROM import_queue WHERE 1=1",r=[];return e?.status&&(t+=" AND status = ?",r.push(e.status)),E().prepare(t).get(...r).count},findUnique:e=>E().prepare("SELECT * FROM import_queue WHERE id = ?").get(e.id),create:e=>{let t=(0,s.Ak)(),r=c();return E().prepare(`
      INSERT INTO import_queue (id, data, status, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
    `).run(t,e.data,e.status||"pending",r,r),N.findUnique({id:t})},update:(e,t)=>{let r=c(),a=[],i=[];void 0!==t.status&&(a.push("status = ?"),i.push(t.status)),a.push("updatedAt = ?"),i.push(r),i.push(e.id);let s=`UPDATE import_queue SET ${a.join(", ")} WHERE id = ?`;return E().prepare(s).run(...i),N.findUnique(e)},delete:e=>E().prepare("DELETE FROM import_queue WHERE id = ?").run(e.id).changes>0,clear:(e="pending")=>E().prepare("DELETE FROM import_queue WHERE status = ?").run(e).changes}},7598:e=>{"use strict";e.exports=require("node:crypto")},8335:()=>{},9232:(e,t,r)=>{"use strict";let a,i;r.d(t,{Ak:()=>d});var s=r(7598);function n(e){!a||a.length<e?(a=Buffer.allocUnsafe(128*e),s.webcrypto.getRandomValues(a),i=0):i+e>a.length&&(s.webcrypto.getRandomValues(a),i=0),i+=e}function d(e=21){n(e|=0);let t="";for(let r=i-e;r<i;r++)t+="useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict"[63&a[r]];return t}},9294:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-async-storage.external.js")}};var t=require("../../../../webpack-runtime.js");t.C(e);var r=e=>t(t.s=e),a=t.X(0,[719],()=>r(775));module.exports=a})();
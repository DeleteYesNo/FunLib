(()=>{var e={};e.id=773,e.ids=[773],e.modules={846:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-page.runtime.prod.js")},3033:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-unit-async-storage.external.js")},3295:e=>{"use strict";e.exports=require("next/dist/server/app-render/after-task-async-storage.external.js")},3873:e=>{"use strict";e.exports=require("path")},4870:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-route.runtime.prod.js")},5006:(e,t,r)=>{"use strict";r.d(t,{EY:()=>d,kf:()=>s,xE:()=>i});let a=new Set;function s(e){let t=`data: ${JSON.stringify(e)}

`;a.forEach(e=>{try{e.enqueue(new TextEncoder().encode(t))}catch(t){a.delete(e)}})}function i(e){a.add(e)}function d(e){a.delete(e)}},5725:(e,t,r)=>{"use strict";r.r(t),r.d(t,{patchFetch:()=>l,routeModule:()=>E,serverHooks:()=>N,workAsyncStorage:()=>T,workUnitAsyncStorage:()=>c});var a={};r.r(a),r.d(a,{GET:()=>p,POST:()=>h});var s=r(6559),i=r(8088),d=r(7719),n=r(2190),u=r(7444),o=r(5006);function p(e){try{let{searchParams:t}=new URL(e.url),r=t.get("status")||"pending",a=parseInt(t.get("limit")||"10"),s=u.fD.findMany({where:{status:r},orderBy:[{createdAt:"desc"}],take:a});return n.NextResponse.json(s)}catch(e){return console.error("Error fetching queue items:",e),n.NextResponse.json({error:"Failed to fetch queue items"},{status:500})}}async function h(e){try{let t=await e.json();if(u.fD.findMany({where:{status:"pending"}}).find(e=>{try{return JSON.parse(e.data).threadID===t.threadID}catch{return!1}}))return n.NextResponse.json({error:"Item already in queue"},{status:409});let r=u.fD.create({data:JSON.stringify(t),status:"pending"}),a=u.fD.count({status:"pending"}),s=u.fD.findMany({where:{status:"pending"},orderBy:[{createdAt:"desc"}],take:50});return(0,o.kf)({type:"item_added",count:a,items:s.map(e=>({id:e.id,data:JSON.parse(e.data),status:e.status,createdAt:e.createdAt})),newItem:{id:r.id,data:JSON.parse(r.data),status:r.status,createdAt:r.createdAt}}),n.NextResponse.json(r)}catch(e){return console.error("Error adding item to queue:",e),n.NextResponse.json({error:"Failed to add item to queue"},{status:500})}}let E=new s.AppRouteRouteModule({definition:{kind:i.RouteKind.APP_ROUTE,page:"/api/import/queue/route",pathname:"/api/import/queue",filename:"route",bundlePath:"app/api/import/queue/route"},resolvedPagePath:"F:\\Test\\erodeck\\src\\app\\api\\import\\queue\\route.ts",nextConfigOutput:"standalone",userland:a}),{workAsyncStorage:T,workUnitAsyncStorage:c,serverHooks:N}=E;function l(){return(0,d.patchFetch)({workAsyncStorage:T,workUnitAsyncStorage:c})}},6487:()=>{},7444:(e,t,r)=>{"use strict";r.d(t,{fD:()=>l,UK:()=>N});let a=require("better-sqlite3");var s=r.n(a),i=r(9232),d=r(3873),n=r.n(d);let u=require("fs");var o=r.n(u);let p=null;function h(){if(!p){let e=n().join(process.cwd(),"data"),t=n().join(e,"erodeck.db");o().existsSync(e)||o().mkdirSync(e,{recursive:!0}),(p=new(s())(t)).pragma("journal_mode = WAL"),p.pragma("synchronous = NORMAL"),p.pragma("cache_size = 1000000"),p.pragma("temp_store = memory")}return p}!function(){let e=h();e.exec(`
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
  `)}();let E=e=>+!!e,T=e=>1===e,c=()=>new Date().toISOString(),N={findMany:(e={})=>{let t="SELECT * FROM videos WHERE 1=1",r=[];if(e.where){if(void 0!==e.where.threadID&&(t+=" AND threadID = ?",r.push(e.where.threadID)),void 0!==e.where.isFavorite&&(t+=" AND isFavorite = ?",r.push(E(e.where.isFavorite))),e.where.threadCategory?.in){let a=e.where.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.where.threadCategory.in)}e.where.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.where.threadName.contains}%`)),e.where.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.where.threadTags.contains}%`))}if(e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),h().prepare(t).all(...r).map(e=>({...e,isFavorite:T(e.isFavorite)}))},count:e=>{let t="SELECT COUNT(*) as count FROM videos WHERE 1=1",r=[];if(e){if(void 0!==e.threadID&&(t+=" AND threadID = ?",r.push(e.threadID)),void 0!==e.isFavorite&&(t+=" AND isFavorite = ?",r.push(E(e.isFavorite))),e.threadCategory?.in){let a=e.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.threadCategory.in)}e.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.threadName.contains}%`)),e.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.threadTags.contains}%`))}return h().prepare(t).get(...r).count},findUnique:e=>{let t,r="SELECT * FROM videos WHERE ";"id"in e?(r+="id = ?",t=[e.id]):(r+="threadID = ?",t=[e.threadID]);let a=h().prepare(r).get(...t);return a?{...a,isFavorite:T(a.isFavorite)}:null},create:e=>{let t=(0,i.Ak)(),r=c();return h().prepare(`
      INSERT INTO videos (
        id, threadURL, threadID, threadSlug, threadName, threadTags,
        threadPostDate, threadCategory, threadOPName, threadOPAvatarURL,
        thumbnailUrl, videoLinks, funscriptLinks, importDate, isFavorite,
        createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(t,e.threadURL,e.threadID,e.threadSlug,e.threadName,e.threadTags,e.threadPostDate,e.threadCategory,e.threadOPName,e.threadOPAvatarURL,e.thumbnailUrl,e.videoLinks,e.funscriptLinks,r,E(e.isFavorite||!1),r,r),N.findUnique({id:t})},update:(e,t)=>{let r=c(),a=[],s=[];Object.entries(t).forEach(([e,t])=>{"isFavorite"===e?(a.push(`${e} = ?`),s.push(E(t))):void 0!==t&&(a.push(`${e} = ?`),s.push(t))}),a.push("updatedAt = ?"),s.push(r),s.push(e.id);let i=`UPDATE videos SET ${a.join(", ")} WHERE id = ?`;return h().prepare(i).run(...s),N.findUnique(e)},delete:e=>h().prepare("DELETE FROM videos WHERE id = ?").run(e.id).changes>0},l={findMany:(e={})=>{let t="SELECT * FROM import_queue WHERE 1=1",r=[];if(e.where?.status&&(t+=" AND status = ?",r.push(e.where.status)),e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),h().prepare(t).all(...r)},count:e=>{let t="SELECT COUNT(*) as count FROM import_queue WHERE 1=1",r=[];return e?.status&&(t+=" AND status = ?",r.push(e.status)),h().prepare(t).get(...r).count},findUnique:e=>h().prepare("SELECT * FROM import_queue WHERE id = ?").get(e.id),create:e=>{let t=(0,i.Ak)(),r=c();return h().prepare(`
      INSERT INTO import_queue (id, data, status, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
    `).run(t,e.data,e.status||"pending",r,r),l.findUnique({id:t})},update:(e,t)=>{let r=c(),a=[],s=[];void 0!==t.status&&(a.push("status = ?"),s.push(t.status)),a.push("updatedAt = ?"),s.push(r),s.push(e.id);let i=`UPDATE import_queue SET ${a.join(", ")} WHERE id = ?`;return h().prepare(i).run(...s),l.findUnique(e)},delete:e=>h().prepare("DELETE FROM import_queue WHERE id = ?").run(e.id).changes>0,clear:(e="pending")=>h().prepare("DELETE FROM import_queue WHERE status = ?").run(e).changes}},7598:e=>{"use strict";e.exports=require("node:crypto")},8335:()=>{},9294:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-async-storage.external.js")}};var t=require("../../../../webpack-runtime.js");t.C(e);var r=e=>t(t.s=e),a=t.X(0,[719,873],()=>r(5725));module.exports=a})();
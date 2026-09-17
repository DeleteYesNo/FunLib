(()=>{var e={};e.id=967,e.ids=[967],e.modules={846:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-page.runtime.prod.js")},3033:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-unit-async-storage.external.js")},3295:e=>{"use strict";e.exports=require("next/dist/server/app-render/after-task-async-storage.external.js")},3873:e=>{"use strict";e.exports=require("path")},4870:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-route.runtime.prod.js")},5855:(e,t,r)=>{"use strict";r.r(t),r.d(t,{patchFetch:()=>l,routeModule:()=>h,serverHooks:()=>N,workAsyncStorage:()=>T,workUnitAsyncStorage:()=>c});var a={};r.r(a),r.d(a,{GET:()=>E,dynamic:()=>u,revalidate:()=>p});var s=r(6559),i=r(8088),d=r(7719),o=r(2190),n=r(7444);let u="force-dynamic",p=0;function E(){try{let e=n.UK.findMany({}),t=new Map;e.forEach(e=>{try{JSON.parse(e.threadTags).forEach(e=>{t.set(e,(t.get(e)||0)+1)})}catch(e){console.error("Error parsing tags for video:",e)}});let r=new Map;e.forEach(e=>{r.set(e.threadCategory,(r.get(e.threadCategory)||0)+1)});let a=Array.from(t.entries()).map(([e,t])=>({name:e,count:t})).sort((e,t)=>t.count-e.count),s=Array.from(r.entries()).map(([e,t])=>({id:e,name:`Category ${e}`,count:t})).sort((e,t)=>t.count-e.count);return o.NextResponse.json({tags:a,categories:s})}catch(e){return console.error("Error fetching stats:",e),o.NextResponse.json({error:"Failed to fetch stats"},{status:500})}}let h=new s.AppRouteRouteModule({definition:{kind:i.RouteKind.APP_ROUTE,page:"/api/stats/route",pathname:"/api/stats",filename:"route",bundlePath:"app/api/stats/route"},resolvedPagePath:"F:\\Test\\erodeck\\src\\app\\api\\stats\\route.ts",nextConfigOutput:"standalone",userland:a}),{workAsyncStorage:T,workUnitAsyncStorage:c,serverHooks:N}=h;function l(){return(0,d.patchFetch)({workAsyncStorage:T,workUnitAsyncStorage:c})}},6487:()=>{},7444:(e,t,r)=>{"use strict";r.d(t,{fD:()=>l,UK:()=>N});let a=require("better-sqlite3");var s=r.n(a),i=r(9232),d=r(3873),o=r.n(d);let n=require("fs");var u=r.n(n);let p=null;function E(){if(!p){let e=o().join(process.cwd(),"data"),t=o().join(e,"erodeck.db");u().existsSync(e)||u().mkdirSync(e,{recursive:!0}),(p=new(s())(t)).pragma("journal_mode = WAL"),p.pragma("synchronous = NORMAL"),p.pragma("cache_size = 1000000"),p.pragma("temp_store = memory")}return p}!function(){let e=E();e.exec(`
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
  `)}();let h=e=>+!!e,T=e=>1===e,c=()=>new Date().toISOString(),N={findMany:(e={})=>{let t="SELECT * FROM videos WHERE 1=1",r=[];if(e.where){if(void 0!==e.where.threadID&&(t+=" AND threadID = ?",r.push(e.where.threadID)),void 0!==e.where.isFavorite&&(t+=" AND isFavorite = ?",r.push(h(e.where.isFavorite))),e.where.threadCategory?.in){let a=e.where.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.where.threadCategory.in)}e.where.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.where.threadName.contains}%`)),e.where.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.where.threadTags.contains}%`))}if(e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),E().prepare(t).all(...r).map(e=>({...e,isFavorite:T(e.isFavorite)}))},count:e=>{let t="SELECT COUNT(*) as count FROM videos WHERE 1=1",r=[];if(e){if(void 0!==e.threadID&&(t+=" AND threadID = ?",r.push(e.threadID)),void 0!==e.isFavorite&&(t+=" AND isFavorite = ?",r.push(h(e.isFavorite))),e.threadCategory?.in){let a=e.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.threadCategory.in)}e.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.threadName.contains}%`)),e.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.threadTags.contains}%`))}return E().prepare(t).get(...r).count},findUnique:e=>{let t,r="SELECT * FROM videos WHERE ";"id"in e?(r+="id = ?",t=[e.id]):(r+="threadID = ?",t=[e.threadID]);let a=E().prepare(r).get(...t);return a?{...a,isFavorite:T(a.isFavorite)}:null},create:e=>{let t=(0,i.Ak)(),r=c();return E().prepare(`
      INSERT INTO videos (
        id, threadURL, threadID, threadSlug, threadName, threadTags,
        threadPostDate, threadCategory, threadOPName, threadOPAvatarURL,
        thumbnailUrl, videoLinks, funscriptLinks, importDate, isFavorite,
        createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(t,e.threadURL,e.threadID,e.threadSlug,e.threadName,e.threadTags,e.threadPostDate,e.threadCategory,e.threadOPName,e.threadOPAvatarURL,e.thumbnailUrl,e.videoLinks,e.funscriptLinks,r,h(e.isFavorite||!1),r,r),N.findUnique({id:t})},update:(e,t)=>{let r=c(),a=[],s=[];Object.entries(t).forEach(([e,t])=>{"isFavorite"===e?(a.push(`${e} = ?`),s.push(h(t))):void 0!==t&&(a.push(`${e} = ?`),s.push(t))}),a.push("updatedAt = ?"),s.push(r),s.push(e.id);let i=`UPDATE videos SET ${a.join(", ")} WHERE id = ?`;return E().prepare(i).run(...s),N.findUnique(e)},delete:e=>E().prepare("DELETE FROM videos WHERE id = ?").run(e.id).changes>0},l={findMany:(e={})=>{let t="SELECT * FROM import_queue WHERE 1=1",r=[];if(e.where?.status&&(t+=" AND status = ?",r.push(e.where.status)),e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),E().prepare(t).all(...r)},count:e=>{let t="SELECT COUNT(*) as count FROM import_queue WHERE 1=1",r=[];return e?.status&&(t+=" AND status = ?",r.push(e.status)),E().prepare(t).get(...r).count},findUnique:e=>E().prepare("SELECT * FROM import_queue WHERE id = ?").get(e.id),create:e=>{let t=(0,i.Ak)(),r=c();return E().prepare(`
      INSERT INTO import_queue (id, data, status, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
    `).run(t,e.data,e.status||"pending",r,r),l.findUnique({id:t})},update:(e,t)=>{let r=c(),a=[],s=[];void 0!==t.status&&(a.push("status = ?"),s.push(t.status)),a.push("updatedAt = ?"),s.push(r),s.push(e.id);let i=`UPDATE import_queue SET ${a.join(", ")} WHERE id = ?`;return E().prepare(i).run(...s),l.findUnique(e)},delete:e=>E().prepare("DELETE FROM import_queue WHERE id = ?").run(e.id).changes>0,clear:(e="pending")=>E().prepare("DELETE FROM import_queue WHERE status = ?").run(e).changes}},7598:e=>{"use strict";e.exports=require("node:crypto")},8335:()=>{},9294:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-async-storage.external.js")}};var t=require("../../../webpack-runtime.js");t.C(e);var r=e=>t(t.s=e),a=t.X(0,[719,873],()=>r(5855));module.exports=a})();
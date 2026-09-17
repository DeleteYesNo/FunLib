(()=>{var e={};e.id=964,e.ids=[964],e.modules={846:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-page.runtime.prod.js")},3033:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-unit-async-storage.external.js")},3295:e=>{"use strict";e.exports=require("next/dist/server/app-render/after-task-async-storage.external.js")},3873:e=>{"use strict";e.exports=require("path")},4870:e=>{"use strict";e.exports=require("next/dist/compiled/next-server/app-route.runtime.prod.js")},6182:(e,t,r)=>{"use strict";r.r(t),r.d(t,{patchFetch:()=>c,routeModule:()=>h,serverHooks:()=>N,workAsyncStorage:()=>E,workUnitAsyncStorage:()=>T});var a={};r.r(a),r.d(a,{DELETE:()=>u,PUT:()=>p});var i=r(6559),s=r(8088),d=r(7719),o=r(2190),n=r(7444);async function u(e,{params:t}){let{id:r}=await t;try{if(!n.UK.findUnique({id:r}))return o.NextResponse.json({error:"Video not found"},{status:404});return n.UK.delete({id:r}),o.NextResponse.json({success:!0})}catch(e){return console.error("Error deleting video:",e),o.NextResponse.json({error:"Failed to delete video"},{status:500})}}async function p(e,{params:t}){let{id:r}=await t;try{let t=await e.json(),a={threadURL:t.threadURL,threadID:parseInt(t.threadID.toString()),threadSlug:t.threadSlug,threadName:t.threadName,threadTags:JSON.stringify(t.threadTags||[]),threadPostDate:new Date(t.threadPostDate).toISOString(),threadCategory:parseInt(t.threadCategory.toString()),threadOPName:t.threadOPName,threadOPAvatarURL:t.threadOPAvatarURL,thumbnailUrl:t.thumbnailUrl,videoLinks:JSON.stringify(t.videoLinks||{}),funscriptLinks:JSON.stringify(t.funscriptLinks||{})},i=n.UK.update({id:r},a),s={...i,threadTags:JSON.parse(i.threadTags||"[]"),videoLinks:JSON.parse(i.videoLinks||"{}"),funscriptLinks:JSON.parse(i.funscriptLinks||"{}")};return o.NextResponse.json(s)}catch(e){return console.error("Error updating video:",e),o.NextResponse.json({error:"Failed to update video"},{status:500})}}let h=new i.AppRouteRouteModule({definition:{kind:s.RouteKind.APP_ROUTE,page:"/api/videos/[id]/route",pathname:"/api/videos/[id]",filename:"route",bundlePath:"app/api/videos/[id]/route"},resolvedPagePath:"F:\\Test\\erodeck\\src\\app\\api\\videos\\[id]\\route.ts",nextConfigOutput:"standalone",userland:a}),{workAsyncStorage:E,workUnitAsyncStorage:T,serverHooks:N}=h;function c(){return(0,d.patchFetch)({workAsyncStorage:E,workUnitAsyncStorage:T})}},6487:()=>{},7444:(e,t,r)=>{"use strict";r.d(t,{fD:()=>L,UK:()=>c});let a=require("better-sqlite3");var i=r.n(a),s=r(9232),d=r(3873),o=r.n(d);let n=require("fs");var u=r.n(n);let p=null;function h(){if(!p){let e=o().join(process.cwd(),"data"),t=o().join(e,"erodeck.db");u().existsSync(e)||u().mkdirSync(e,{recursive:!0}),(p=new(i())(t)).pragma("journal_mode = WAL"),p.pragma("synchronous = NORMAL"),p.pragma("cache_size = 1000000"),p.pragma("temp_store = memory")}return p}!function(){let e=h();e.exec(`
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
  `)}();let E=e=>+!!e,T=e=>1===e,N=()=>new Date().toISOString(),c={findMany:(e={})=>{let t="SELECT * FROM videos WHERE 1=1",r=[];if(e.where){if(void 0!==e.where.threadID&&(t+=" AND threadID = ?",r.push(e.where.threadID)),void 0!==e.where.isFavorite&&(t+=" AND isFavorite = ?",r.push(E(e.where.isFavorite))),e.where.threadCategory?.in){let a=e.where.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.where.threadCategory.in)}e.where.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.where.threadName.contains}%`)),e.where.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.where.threadTags.contains}%`))}if(e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),h().prepare(t).all(...r).map(e=>({...e,isFavorite:T(e.isFavorite)}))},count:e=>{let t="SELECT COUNT(*) as count FROM videos WHERE 1=1",r=[];if(e){if(void 0!==e.threadID&&(t+=" AND threadID = ?",r.push(e.threadID)),void 0!==e.isFavorite&&(t+=" AND isFavorite = ?",r.push(E(e.isFavorite))),e.threadCategory?.in){let a=e.threadCategory.in.map(()=>"?").join(",");t+=` AND threadCategory IN (${a})`,r.push(...e.threadCategory.in)}e.threadName?.contains&&(t+=" AND threadName LIKE ?",r.push(`%${e.threadName.contains}%`)),e.threadTags?.contains&&(t+=" AND threadTags LIKE ?",r.push(`%${e.threadTags.contains}%`))}return h().prepare(t).get(...r).count},findUnique:e=>{let t,r="SELECT * FROM videos WHERE ";"id"in e?(r+="id = ?",t=[e.id]):(r+="threadID = ?",t=[e.threadID]);let a=h().prepare(r).get(...t);return a?{...a,isFavorite:T(a.isFavorite)}:null},create:e=>{let t=(0,s.Ak)(),r=N();return h().prepare(`
      INSERT INTO videos (
        id, threadURL, threadID, threadSlug, threadName, threadTags,
        threadPostDate, threadCategory, threadOPName, threadOPAvatarURL,
        thumbnailUrl, videoLinks, funscriptLinks, importDate, isFavorite,
        createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(t,e.threadURL,e.threadID,e.threadSlug,e.threadName,e.threadTags,e.threadPostDate,e.threadCategory,e.threadOPName,e.threadOPAvatarURL,e.thumbnailUrl,e.videoLinks,e.funscriptLinks,r,E(e.isFavorite||!1),r,r),c.findUnique({id:t})},update:(e,t)=>{let r=N(),a=[],i=[];Object.entries(t).forEach(([e,t])=>{"isFavorite"===e?(a.push(`${e} = ?`),i.push(E(t))):void 0!==t&&(a.push(`${e} = ?`),i.push(t))}),a.push("updatedAt = ?"),i.push(r),i.push(e.id);let s=`UPDATE videos SET ${a.join(", ")} WHERE id = ?`;return h().prepare(s).run(...i),c.findUnique(e)},delete:e=>h().prepare("DELETE FROM videos WHERE id = ?").run(e.id).changes>0},L={findMany:(e={})=>{let t="SELECT * FROM import_queue WHERE 1=1",r=[];if(e.where?.status&&(t+=" AND status = ?",r.push(e.where.status)),e.orderBy&&e.orderBy.length>0){let r=e.orderBy.map(e=>{let[t,r]=Object.entries(e)[0];return`${t} ${r.toUpperCase()}`});t+=` ORDER BY ${r.join(", ")}`}return void 0!==e.take&&(t+=" LIMIT ?",r.push(e.take)),void 0!==e.skip&&(t+=" OFFSET ?",r.push(e.skip)),h().prepare(t).all(...r)},count:e=>{let t="SELECT COUNT(*) as count FROM import_queue WHERE 1=1",r=[];return e?.status&&(t+=" AND status = ?",r.push(e.status)),h().prepare(t).get(...r).count},findUnique:e=>h().prepare("SELECT * FROM import_queue WHERE id = ?").get(e.id),create:e=>{let t=(0,s.Ak)(),r=N();return h().prepare(`
      INSERT INTO import_queue (id, data, status, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
    `).run(t,e.data,e.status||"pending",r,r),L.findUnique({id:t})},update:(e,t)=>{let r=N(),a=[],i=[];void 0!==t.status&&(a.push("status = ?"),i.push(t.status)),a.push("updatedAt = ?"),i.push(r),i.push(e.id);let s=`UPDATE import_queue SET ${a.join(", ")} WHERE id = ?`;return h().prepare(s).run(...i),L.findUnique(e)},delete:e=>h().prepare("DELETE FROM import_queue WHERE id = ?").run(e.id).changes>0,clear:(e="pending")=>h().prepare("DELETE FROM import_queue WHERE status = ?").run(e).changes}},7598:e=>{"use strict";e.exports=require("node:crypto")},8335:()=>{},9294:e=>{"use strict";e.exports=require("next/dist/server/app-render/work-async-storage.external.js")}};var t=require("../../../../webpack-runtime.js");t.C(e);var r=e=>t(t.s=e),a=t.X(0,[719,873],()=>r(6182));module.exports=a})();
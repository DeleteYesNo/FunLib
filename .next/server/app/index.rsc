1:"$Sreact.fragment"
3:I[8819,["243","static/chunks/243-04ae6090fe5a918d.js","177","static/chunks/app/layout-cdd3bed8115552c3.js"],"ToastProvider"]
4:I[7555,[],""]
5:I[1295,[],""]
6:I[894,[],"ClientPageRoot"]
7:I[8328,["243","static/chunks/243-04ae6090fe5a918d.js","858","static/chunks/858-9edfba014d5b4fa9.js","974","static/chunks/app/page-56966b99e4fded09.js"],"default"]
a:I[9665,[],"MetadataBoundary"]
c:I[9665,[],"OutletBoundary"]
f:I[4911,[],"AsyncMetadataOutlet"]
11:I[9665,[],"ViewportBoundary"]
13:I[6614,[],""]
:HL["/_next/static/css/f0d5a723553e99bc.css","style"]
2:T164e,
            try {
              const stored = localStorage.getItem('app-storage');
              if (stored) {
                const state = JSON.parse(stored).state;
                if (state) {
                  if (state.isDark) {
                    document.documentElement.classList.add('dark');
                  } else {
                    document.documentElement.classList.remove('dark');
                  }
                  // Set theme CSS variables for the selected theme
                  const themes = {"erodeck":{"name":"EroDeck","colors":{"primary-50":"248 238 252","primary-100":"233 214 246","primary-200":"215 185 239","primary-300":"194 151 231","primary-400":"176 119 223","primary-500":"168 85 247","primary-600":"148 72 219","primary-700":"127 59 190","primary-800":"105 48 158","primary-900":"86 39 129"}},"blue":{"name":"Ocean Blue","colors":{"primary-50":"239 246 255","primary-100":"219 234 254","primary-200":"191 219 254","primary-300":"147 197 253","primary-400":"96 165 250","primary-500":"59 130 246","primary-600":"37 99 235","primary-700":"29 78 216","primary-800":"30 64 175","primary-900":"30 58 138"}},"emerald":{"name":"Forest Emerald","colors":{"primary-50":"236 253 245","primary-100":"209 250 229","primary-200":"167 243 208","primary-300":"110 231 183","primary-400":"52 211 153","primary-500":"16 185 129","primary-600":"5 150 105","primary-700":"4 120 87","primary-800":"6 95 70","primary-900":"6 78 59"}},"rose":{"name":"Sunset Rose","colors":{"primary-50":"255 241 242","primary-100":"255 228 230","primary-200":"254 205 211","primary-300":"253 164 175","primary-400":"251 113 133","primary-500":"244 63 94","primary-600":"225 29 72","primary-700":"190 18 60","primary-800":"159 18 57","primary-900":"136 19 55"}},"orange":{"name":"Sunset Orange","colors":{"primary-50":"255 247 237","primary-100":"255 237 213","primary-200":"254 215 170","primary-300":"253 186 116","primary-400":"251 146 60","primary-500":"249 115 22","primary-600":"234 88 12","primary-700":"194 65 12","primary-800":"154 52 18","primary-900":"124 45 18"}},"teal":{"name":"Tropical Teal","colors":{"primary-50":"240 253 250","primary-100":"204 251 241","primary-200":"153 246 228","primary-300":"94 234 212","primary-400":"45 212 191","primary-500":"20 184 166","primary-600":"13 148 136","primary-700":"15 118 110","primary-800":"17 94 89","primary-900":"19 78 74"}},"gray":{"name":"Modern Gray","colors":{"primary-50":"249 250 251","primary-100":"243 244 246","primary-200":"229 231 235","primary-300":"209 213 219","primary-400":"156 163 175","primary-500":"107 114 128","primary-600":"75 85 99","primary-700":"55 65 81","primary-800":"31 41 55","primary-900":"17 24 39"}},"olive":{"name":"Olive Grove","colors":{"primary-50":"245 247 240","primary-100":"229 232 216","primary-200":"210 219 183","primary-300":"182 196 143","primary-400":"156 175 107","primary-500":"128 143 71","primary-600":"107 120 60","primary-700":"89 100 50","primary-800":"74 83 41","primary-900":"62 69 34"}},"sand":{"name":"Desert Sand","colors":{"primary-50":"252 250 242","primary-100":"245 240 219","primary-200":"237 225 187","primary-300":"224 202 146","primary-400":"210 180 104","primary-500":"194 157 71","primary-600":"168 132 56","primary-700":"140 110 45","primary-800":"112 88 36","primary-900":"89 70 29"}},"moss":{"name":"Moss Green","colors":{"primary-50":"245 250 242","primary-100":"220 236 210","primary-200":"196 221 178","primary-300":"168 201 143","primary-400":"140 181 108","primary-500":"112 161 73","primary-600":"93 134 60","primary-700":"77 111 50","primary-800":"63 91 41","primary-900":"52 75 34"}},"stone":{"name":"River Stone","colors":{"primary-50":"250 250 249","primary-100":"237 237 233","primary-200":"221 221 214","primary-300":"201 201 194","primary-400":"168 168 158","primary-500":"120 120 110","primary-600":"99 99 91","primary-700":"82 82 76","primary-800":"68 68 63","primary-900":"56 56 52"}},"clay":{"name":"Red Clay","colors":{"primary-50":"250 245 242","primary-100":"241 224 213","primary-200":"230 201 178","primary-300":"217 170 133","primary-400":"201 132 80","primary-500":"176 92 37","primary-600":"146 76 31","primary-700":"120 62 25","primary-800":"98 51 20","primary-900":"80 42 16"}},"forest":{"name":"Deep Forest","colors":{"primary-50":"240 246 243","primary-100":"209 227 216","primary-200":"178 208 189","primary-300":"137 181 153","primary-400":"97 154 117","primary-500":"57 127 81","primary-600":"47 105 67","primary-700":"39 87 56","primary-800":"32 71 46","primary-900":"27 60 39"}},"wine":{"name":"Aged Wine","colors":{"primary-50":"250 245 247","primary-100":"241 224 232","primary-200":"230 201 217","primary-300":"217 170 194","primary-400":"201 132 168","primary-500":"176 92 137","primary-600":"146 76 114","primary-700":"120 62 94","primary-800":"98 51 77","primary-900":"80 42 63"}}};
                  if (state.theme && themes[state.theme]) {
                    const colors = themes[state.theme].colors;
                    Object.keys(colors).forEach(function(key) {
                      document.documentElement.style.setProperty('--color-' + key, colors[key]);
                    });
                  }
                  // Optionally set colorHarmony and tingeIntensity as CSS vars if needed
                  if (state.colorHarmony) {
                    document.documentElement.style.setProperty('--color-harmony', state.colorHarmony);
                  }
                  if (typeof state.tingeIntensity !== 'undefined') {
                    document.documentElement.style.setProperty('--tinge-intensity', state.tingeIntensity);
                  }
                }
              }
            } catch {}
          0:{"P":null,"b":"8h3vIqJ_AbHxY3xOLl-Gt","p":"","c":["",""],"i":false,"f":[[["",{"children":["__PAGE__",{}]},"$undefined","$undefined",true],["",["$","$1","c",{"children":[[["$","link","0",{"rel":"stylesheet","href":"/_next/static/css/f0d5a723553e99bc.css","precedence":"next","crossOrigin":"$undefined","nonce":"$undefined"}]],["$","html",null,{"lang":"en","suppressHydrationWarning":true,"children":[["$","head",null,{"children":[null,["$","script",null,{"dangerouslySetInnerHTML":{"__html":"$2"}}]]}],["$","body",null,{"className":"__className_e8ce0c bg-gray-100 dark:bg-gray-900 text-gray-900 dark:text-gray-100 min-h-screen transition-colors duration-200","children":["$","$L3",null,{"children":["$","$L4",null,{"parallelRouterKey":"children","error":"$undefined","errorStyles":"$undefined","errorScripts":"$undefined","template":["$","$L5",null,{}],"templateStyles":"$undefined","templateScripts":"$undefined","notFound":[[["$","title",null,{"children":"404: This page could not be found."}],["$","div",null,{"style":{"fontFamily":"system-ui,\"Segoe UI\",Roboto,Helvetica,Arial,sans-serif,\"Apple Color Emoji\",\"Segoe UI Emoji\"","height":"100vh","textAlign":"center","display":"flex","flexDirection":"column","alignItems":"center","justifyContent":"center"},"children":["$","div",null,{"children":[["$","style",null,{"dangerouslySetInnerHTML":{"__html":"body{color:#000;background:#fff;margin:0}.next-error-h1{border-right:1px solid rgba(0,0,0,.3)}@media (prefers-color-scheme:dark){body{color:#fff;background:#000}.next-error-h1{border-right:1px solid rgba(255,255,255,.3)}}"}}],["$","h1",null,{"className":"next-error-h1","style":{"display":"inline-block","margin":"0 20px 0 0","padding":"0 23px 0 0","fontSize":24,"fontWeight":500,"verticalAlign":"top","lineHeight":"49px"},"children":404}],["$","div",null,{"style":{"display":"inline-block"},"children":["$","h2",null,{"style":{"fontSize":14,"fontWeight":400,"lineHeight":"49px","margin":0},"children":"This page could not be found."}]}]]}]}]],[]],"forbidden":"$undefined","unauthorized":"$undefined"}]}]}]]}]]}],{"children":["__PAGE__",["$","$1","c",{"children":[["$","$L6",null,{"Component":"$7","searchParams":{},"params":{},"promises":["$@8","$@9"]}],["$","$La",null,{"children":"$Lb"}],null,["$","$Lc",null,{"children":["$Ld","$Le",["$","$Lf",null,{"promise":"$@10"}]]}]]}],{},null,false]},null,false],["$","$1","h",{"children":[null,["$","$1","Sn8ClnD1tV2TPTlIKH7EG",{"children":[["$","$L11",null,{"children":"$L12"}],null]}],null]}],false]],"m":"$undefined","G":["$13","$undefined"],"s":false,"S":true}
14:"$Sreact.suspense"
15:I[4911,[],"AsyncMetadata"]
8:{}
9:{}
b:["$","$14",null,{"fallback":null,"children":["$","$L15",null,{"promise":"$@16"}]}]
e:null
12:[["$","meta","0",{"charSet":"utf-8"}],["$","meta","1",{"name":"viewport","content":"width=device-width, initial-scale=1"}]]
d:null
16:{"metadata":[["$","title","0",{"children":"EroDeck"}],["$","meta","1",{"name":"description","content":"A modern video library for EroScripts content"}],["$","link","2",{"rel":"manifest","href":"/favicon/site.webmanifest","crossOrigin":"$undefined"}],["$","link","3",{"rel":"icon","href":"/favicon/light.png","media":"(prefers-color-scheme: light)","type":"image/png","sizes":"512x512"}],["$","link","4",{"rel":"icon","href":"/favicon/dark.png","media":"(prefers-color-scheme: dark)","type":"image/png","sizes":"512x512"}],["$","link","5",{"rel":"apple-touch-icon","href":"/favicon/apple-touch-icon.png","sizes":"180x180","type":"image/png"}],["$","link","6",{"rel":"mask-icon","href":"/favicon/safari-pinned-tab.svg"}]],"error":null,"digest":"$undefined"}
10:{"metadata":"$16:metadata","error":null,"digest":"$undefined"}

import fs from 'fs';
const D=process.argv[2];
for(const k of ['full','samp']){const r=[1,2].map(b=>JSON.parse(fs.readFileSync(`${D}/${k}${b}.json`)));const n=r[0].n+r[1].n;
const g=r.flatMap(x=>x.games);const mx=g.reduce((a,x)=>a+x.pm,0)/g.length,my=g.reduce((a,x)=>a+x.m,0)/g.length;let sxy=0,sxx=0,syy=0;for(const x of g){sxy+=(x.pm-mx)*(x.m-my);sxx+=(x.pm-mx)**2;syy+=(x.m-my)**2}
console.log(`\n${k}: n=${n} blocks, ${g.length} games; slope actual-on-predicted margin ${(sxy/sxx).toFixed(2)} (1=right), corr ${(sxy/Math.sqrt(sxx*syy)).toFixed(2)}, resid sd ${Math.sqrt((syy-sxy*sxy/sxx)/g.length).toFixed(1)}, ties ${(100*g.filter(x=>x.m===0).length/g.length).toFixed(2)}%`);
for(const kind of ['moneyline','spread','total']){const b={};r[0].cands.forEach((c,i)=>{if(c[0]!==kind)return;const w=c[2]+r[1].cands[i][2];const q=Math.min(9,Math.floor(c[1]*10));(b[q]??=[0,0,0]);b[q][0]++;b[q][1]+=c[1];b[q][2]+=w/n});console.log(kind,Object.entries(b).map(([q,[c,p,w]])=>`${q}0s: quoted ${(100*p/c).toFixed(1)} actual ${(100*w/c).toFixed(1)} (${c})`).join(' | '))}
console.log('board',r[0].board.map((o,i)=>`${o[0]}:${o[1]} q${(100*o[2]).toFixed(1)} a${o[1]==='future'?'?':(100*(o[3]+r[1].board[i][3])/n).toFixed(1)}`).join(' | '));
if(k==='full'){console.log('ML only',JSON.stringify(r[0].onlyML));console.log('ML+total+parlay',JSON.stringify(r[0].mlTotParl))}}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleBscript } from '../meshEditor/exporter.js';

// Regenerates examples/3d_arena_demo.bs (Sky Isle Arena, Milestones 5-6).
// Usage: node tools/make-3d-arena-demo.mjs
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'examples', '3d_arena_demo.bs');
const RAM_ROWS = 640;

function sub(a,b){return [a[0]-b[0],a[1]-b[1],a[2]-b[2]];}
function cross(a,b){return [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];}
function dot(a,b){return a[0]*b[0]+a[1]*b[1]+a[2]*b[2];}
function lerp(a,b,t){return a+(b-a)*t;}
function smooth(t){t=Math.max(0,Math.min(1,t)); return t*t*(3-2*t);}
const B = 32768;
const q8 = (v) => Math.round(v*256);
const bq = (v) => (B + q8(v)) & 0xffff;

class MeshBuilder {
  constructor(){ this.verts=[]; this.tris=[]; }
  addVert(x,y,z){ this.verts.push([Math.round(x),Math.round(y),Math.round(z)]); return this.verts.length-1; }
  addTri(a,b,c,color,want){
    if(want){
      const pa=this.verts[a], pb=this.verts[b], pc=this.verts[c];
      const n=cross(sub(pc,pa),sub(pb,pa));
      if(dot(n,want)<0){ const t=b; b=c; c=t; }
    }
    this.tris.push([a,b,c,color[0],color[1],color[2]]);
  }
  addQuad(a,b,c,d,color,want){
    this.addTri(a,b,c,color,want);
    this.addTri(a,c,d,color,want);
  }
  addBox(cx,cy,cz,hx,hy,hz,colors){
    const base=this.verts.length;
    const pts=[
      [-hx,-hy,-hz],[hx,-hy,-hz],[hx,hy,-hz],[-hx,hy,-hz],
      [-hx,-hy,hz],[hx,-hy,hz],[hx,hy,hz],[-hx,hy,hz],
    ];
    for(const p of pts) this.verts.push([Math.round(cx+p[0]),Math.round(cy+p[1]),Math.round(cz+p[2])]);
    const faces=[
      {idx:[1,2,6,5], want:[1,0,0], col:colors[0]},
      {idx:[0,4,7,3], want:[-1,0,0], col:colors[1]},
      {idx:[3,7,6,2], want:[0,1,0], col:colors[2]},
      {idx:[0,1,5,4], want:[0,-1,0], col:colors[3]},
      {idx:[4,5,6,7], want:[0,0,1], col:colors[4]},
      {idx:[0,3,2,1], want:[0,0,-1], col:colors[5]},
    ];
    for(const f of faces){
      const [a,b,c,d]=f.idx.map(i=>base+i);
      this.addQuad(a,b,c,d,f.col,f.want);
    }
  }
  encode(){
    const vb=[], tb=[];
    for(const v of this.verts){
      for(const x of v){ const w=x&0xffff; vb.push(w&255,(w>>8)&255); }
    }
    for(const t of this.tris){
      for(const i of t.slice(0,3)){ const w=i&0xffff; tb.push(w&255,(w>>8)&255); }
      tb.push(t[3],t[4],t[5]);
    }
    return { vb, tb, vcount:this.verts.length, tcount:this.tris.length };
  }
}

// ---------------- terrain heightfield ----------------
const GRID = 12, HALF = 6, NODES = GRID + 1;
function terrainHeight(x,z){
  let h = 0.26 + 0.30*Math.exp(-(x*x + z*z)/18);
  h += 0.88*Math.exp(-(((x-3.8)**2 + (z-1.7)**2)/4.0));
  h += 1.00*Math.exp(-(((x+3.8)**2 + (z+1.3)**2)/4.4));
  const t = Math.max(0, Math.min(1, (-z - 1.2)/3.8));
  h += 0.65 * smooth(t) * (0.8 + 0.2*Math.cos(x*0.9));
  h -= 0.14 * Math.max(0, Math.min(1, (z-2.2)/3.8));
  const plate = smooth((-z - 2.6)/1.4);
  h = lerp(h, 1.08, plate);
  h = Math.max(0.08, Math.min(1.88, h));
  return h;
}
const nodeH8 = [];
for(let j=0;j<NODES;j++){
  nodeH8.push([]);
  for(let i=0;i<NODES;i++){
    const x=i-HALF, z=j-HALF;
    nodeH8[j].push(Math.max(6, Math.min(248, Math.round(terrainHeight(x,z)*128))));
  }
}
function sampleH8(x,z){
  const fx=Math.max(0,Math.min(GRID-1e-6, x+HALF));
  const fz=Math.max(0,Math.min(GRID-1e-6, z+HALF));
  const ix=Math.floor(fx), iz=Math.floor(fz);
  const tx=fx-ix, tz=fz-iz;
  const h00=nodeH8[iz][ix], h10=nodeH8[iz][ix+1];
  const h01=nodeH8[iz+1][ix], h11=nodeH8[iz+1][ix+1];
  const a=Math.round(h00 + (h10-h00)*tx);
  const b=Math.round(h01 + (h11-h01)*tx);
  return Math.round(a + (b-a)*tz);
}
function groundAt(x,z){ return sampleH8(x,z)/128; }

// ---------------- terrain sectors ----------------
const sectorDefs = [
  { slot:0, i0:0, i1:GRID/2, j0:GRID/2, j1:GRID, cx:-3, cz:3, seed:0 },
  { slot:1, i0:GRID/2, i1:GRID, j0:GRID/2, j1:GRID, cx:3, cz:3, seed:1 },
  { slot:2, i0:0, i1:GRID/2, j0:0, j1:GRID/2, cx:-3, cz:-3, seed:2 },
  { slot:3, i0:GRID/2, i1:GRID, j0:0, j1:GRID/2, cx:3, cz:-3, seed:3 },
];
function terrainColor(x,z,h,slope,seed,ix,iz,tri){
  const n=Math.sin((x+6)*12.9898+(z+6)*78.233+seed*37.71+tri*7.3)*43758.5453;
  const rnd=n-Math.floor(n);
  const goal=(z < -3.25 && Math.abs(x) < 2.5);
  let pal;
  if(goal){
    pal=((ix+iz+tri+seed)&1) ? [98,108,140] : [118,128,160];
  } else if(h < 0.30){
    pal=((ix+iz+seed)&1) ? [196,174,116] : [180,158,102];
    if(rnd>0.75) pal=[208,188,132];
  } else if(h > 1.30 || slope > 0.52){
    pal=((ix+iz+seed)&1) ? [112,120,136] : [96,104,122];
    if(rnd>0.72) pal=[134,142,158];
  } else {
    const g=((ix*3+iz*5+tri+seed)&3);
    pal=[[70,126,78],[60,114,72],[82,140,86],[52,102,68]][g];
    if(rnd>0.82) pal=[104,152,92];
  }
  return pal;
}
const terrainSectors = sectorDefs.map(def=>{
  const mb=new MeshBuilder();
  const map=new Map();
  for(let j=def.j0;j<=def.j1;j++){
    for(let i=def.i0;i<=def.i1;i++){
      const x=(i-HALF)*256, z=(j-HALF)*256;
      const y=nodeH8[j][i]*2;
      map.set(i+'/'+j, mb.addVert(x,y,z));
    }
  }
  for(let j=def.j0;j<def.j1;j++){
    for(let i=def.i0;i<def.i1;i++){
      const a=map.get(i+'/'+j), b=map.get((i+1)+'/'+j), c=map.get(i+'/'+(j+1)), d=map.get((i+1)+'/'+(j+1));
      const x0=i-HALF, x1=i+1-HALF, z0=j-HALF, z1=j+1-HALF;
      const hA=nodeH8[j][i]/128, hB=nodeH8[j][i+1]/128, hC=nodeH8[j+1][i]/128, hD=nodeH8[j+1][i+1]/128;
      const triList = ((i+j)&1)===0
        ? [ {v:[a,b,c], pts:[[x0,z0,hA],[x1,z0,hB],[x0,z1,hC]]},
            {v:[b,d,c], pts:[[x1,z0,hB],[x1,z1,hD],[x0,z1,hC]]} ]
        : [ {v:[a,b,d], pts:[[x0,z0,hA],[x1,z0,hB],[x1,z1,hD]]},
            {v:[a,d,c], pts:[[x0,z0,hA],[x1,z1,hD],[x0,z1,hC]]} ];
      triList.forEach((tr,ti)=>{
        const [p0,p1,p2]=tr.pts;
        const u=[p1[0]-p0[0],p1[2]-p0[2],p1[1]-p0[1]];
        const v=[p2[0]-p0[0],p2[2]-p0[2],p2[1]-p0[1]];
        const nx=u[1]*v[2]-u[2]*v[1];
        const ny=u[2]*v[0]-u[0]*v[2];
        const nz=u[0]*v[1]-u[1]*v[0];
        const up=Math.abs(ny)/Math.hypot(nx,ny,nz);
        const cx=(p0[0]+p1[0]+p2[0])/3, cz=(p0[1]+p1[1]+p2[1])/3, ch=(p0[2]+p1[2]+p2[2])/3;
        const col=terrainColor(cx,cz,ch,1-up,def.seed,i,j,ti);
        mb.addTri(tr.v[0],tr.v[1],tr.v[2],col,[0,1,0]);
      });
    }
  }
  return mb;
});

// ---------------- water ----------------
const water = new MeshBuilder();
{
  const N=4, EXT=14;
  const grid=[];
  for(let j=0;j<=N;j++) for(let i=0;i<=N;i++){
    const x=Math.round((-EXT + i*2*EXT/N)*256);
    const z=Math.round((-EXT + j*2*EXT/N)*256);
    grid.push(water.addVert(x,-90,z));
  }
  for(let j=0;j<N;j++) for(let i=0;i<N;i++){
    const a=grid[j*(N+1)+i], b=grid[j*(N+1)+i+1], c=grid[(j+1)*(N+1)+i], d=grid[(j+1)*(N+1)+i+1];
    const col=((i+j)&1) ? [24,66,106] : [30,78,120];
    water.addQuad(a,b,d,c,col,[0,1,0]);
  }
}

// ---------------- player capsule ----------------
const capsule = new MeshBuilder();
{
  const SEG=8, RAD=88, BODY_H=108, APEX=160;
  const botRing=[], topRing=[];
  for(let i=0;i<SEG;i++){
    const ang=i/SEG*Math.PI*2;
    const x=Math.round(Math.cos(ang)*RAD), z=Math.round(Math.sin(ang)*RAD);
    botRing.push(capsule.addVert(x,-BODY_H,z));
    topRing.push(capsule.addVert(x,BODY_H,z));
  }
  const apexTop=capsule.addVert(0,APEX,0);
  const apexBot=capsule.addVert(0,-APEX,0);
  for(let i=0;i<SEG;i++){
    const j=(i+1)%SEG;
    const midAng=(i+0.5)/SEG*Math.PI*2;
    const ox=Math.cos(midAng), oz=Math.sin(midAng);
    const bodyCol=(i&1)?[78,202,232]:[98,222,244];
    capsule.addQuad(botRing[i],botRing[j],topRing[j],topRing[i],bodyCol,[ox,0,oz]);
    capsule.addTri(topRing[i],topRing[j],apexTop,[158,246,255],[ox,1,oz]);
    capsule.addTri(botRing[j],botRing[i],apexBot,[58,148,186],[ox,-1,oz]);
  }
}

// ---------------- enemy spiky orb ----------------
const enemy = new MeshBuilder();
{
  const RING=8, RAD=84;
  const ring=[];
  for(let i=0;i<RING;i++){
    const a=i/RING*Math.PI*2;
    ring.push(enemy.addVert(Math.cos(a)*RAD, 0, Math.sin(a)*RAD));
  }
  const top=enemy.addVert(0,100,0), bot=enemy.addVert(0,-100,0);
  for(let i=0;i<RING;i++){
    const j=(i+1)%RING;
    const ma=(i+0.5)/RING*Math.PI*2;
    const ox=Math.cos(ma), oz=Math.sin(ma);
    const cTop=(i&1)?[148,84,188]:[122,66,166];
    const cBot=(i&1)?[88,46,130]:[106,58,150];
    enemy.addTri(top,ring[i],ring[j],cTop,[ox,1.1,oz]);
    enemy.addTri(bot,ring[i],ring[j],cBot,[ox,-1.1,oz]);
  }
  for(let i=0;i<RING;i++){
    const j=(i+1)%RING;
    const ma=(i+0.5)/RING*Math.PI*2;
    const tip=enemy.addVert(Math.cos(ma)*156, 0, Math.sin(ma)*156);
    const col=(i&1)?[226,92,192]:[196,66,166];
    enemy.addTri(ring[i],ring[j],tip,col,[Math.cos(ma),0,Math.sin(ma)]);
  }
  const e1=enemy.addVert(-38,26,80), e2=enemy.addVert(-10,26,80), e3=enemy.addVert(-24,2,80);
  const e4=enemy.addVert(10,26,80), e5=enemy.addVert(38,26,80), e6=enemy.addVert(24,2,80);
  enemy.addTri(e1,e2,e3,[255,232,104],[0,0,1]);
  enemy.addTri(e4,e5,e6,[255,232,104],[0,0,1]);
}

// ---------------- coin / gem ----------------
const coin = new MeshBuilder();
{
  const R=68, H=105;
  const t=coin.addVert(0,H,0), b=coin.addVert(0,-H,0);
  const ring=[];
  for(let i=0;i<4;i++){
    const a=i/4*Math.PI*2+Math.PI/4;
    ring.push(coin.addVert(Math.cos(a)*R,0,Math.sin(a)*R));
  }
  for(let i=0;i<4;i++){
    const j=(i+1)%4;
    coin.addTri(t,ring[i],ring[j],(i&1)?[255,216,84]:[238,172,46],[0,1,0]);
    coin.addTri(b,ring[i],ring[j],(i&1)?[214,148,38]:[236,178,56],[0,-1,0]);
  }
}

// ---------------- tree billboard (local XY plane, normal -Z) ----------------
const tree = new MeshBuilder();
{
  const t0=tree.addVert(-28,0,8), t1=tree.addVert(28,0,8), t2=tree.addVert(28,165,8), t3=tree.addVert(-28,165,8);
  tree.addQuad(t0,t1,t2,t3,[108,72,40],[0,0,-1]);
  const layers=[
    {w:158, base:120, notch:90, apex:325, z:2, cols:[[50,116,70],[68,144,88]]},
    {w:128, base:230, notch:200, apex:430, z:-3, cols:[[56,128,78],[82,160,96]]},
    {w:96, base:340, notch:310, apex:515, z:-8, cols:[[68,142,88],[96,178,108]]},
  ];
  for(const L of layers){
    const bl=tree.addVert(-L.w,L.base,L.z);
    const m=tree.addVert(0,L.notch,L.z);
    const top=tree.addVert(0,L.apex,L.z);
    const br=tree.addVert(L.w,L.base,L.z);
    tree.addTri(bl,m,top,L.cols[0],[0,0,-1]);
    tree.addTri(m,br,top,L.cols[1],[0,0,-1]);
  }
}

// ---------------- rock ----------------
const rock = new MeshBuilder();
{
  const RING=5, RAD=108;
  const ring=[], low=[];
  for(let i=0;i<RING;i++){
    const a=i/RING*Math.PI*2+0.3;
    const rr=RAD + ((i%2)?12:-8);
    ring.push(rock.addVert(Math.cos(a)*rr, 20 + ((i%3)*10-10), Math.sin(a)*rr));
    low.push(rock.addVert(Math.cos(a)*(rr*0.82), -78, Math.sin(a)*(rr*0.82)));
  }
  const top=rock.addVert(0,116,0), bot=rock.addVert(0,-96,0);
  for(let i=0;i<RING;i++){
    const j=(i+1)%RING;
    const ma=(i+0.5)/RING*Math.PI*2;
    const ox=Math.cos(ma), oz=Math.sin(ma);
    rock.addTri(top,ring[i],ring[j],(i&1)?[126,132,144]:[108,116,130],[ox,1,oz]);
    rock.addTri(ring[i],low[i],low[j],(i&1)?[92,100,116]:[104,112,128],[ox,0.2,oz]);
    rock.addTri(ring[i],low[j],ring[j],(i&1)?[104,112,128]:[92,100,116],[ox,0.2,oz]);
    rock.addTri(ring[j],low[j],low[i],(i&1)?[82,90,106]:[94,102,118],[ox,0.2,oz]);
    rock.addTri(bot,low[i],low[j],(i&1)?[74,82,98]:[84,92,108],[ox,-1,oz]);
  }
}

// ---------------- exit gate ----------------
const gate = new MeshBuilder();
{
  const stone=[ [112,120,138], [90,98,116], [156,164,182], [70,76,92], [126,134,152], [100,108,126] ];
  const bronze=[ [202,166,88], [168,132,66], [238,202,116], [118,90,50], [212,176,94], [180,144,76] ];
  gate.addBox(-185,100,0,28,100,28,stone);
  gate.addBox(185,100,0,28,100,28,stone);
  gate.addBox(0,224,0,225,26,34,bronze);
}

// ---------------- jump pad ----------------
const pad = new MeshBuilder();
{
  const RING=8, R=120, TOP=18, BOT=-8;
  const c=pad.addVert(0,TOP,0);
  const top=[], bot=[];
  for(let i=0;i<RING;i++){
    const a=i/RING*Math.PI*2;
    top.push(pad.addVert(Math.cos(a)*R,TOP,Math.sin(a)*R));
    bot.push(pad.addVert(Math.cos(a)*R,BOT,Math.sin(a)*R));
  }
  for(let i=0;i<RING;i++){
    const j=(i+1)%RING;
    const ma=(i+0.5)/RING*Math.PI*2;
    const ox=Math.cos(ma), oz=Math.sin(ma);
    pad.addTri(c,top[i],top[j],(i&1)?[70,210,228]:[236,200,84],[0,1,0]);
    pad.addQuad(top[i],bot[i],bot[j],top[j],(i&1)?[38,116,138]:[28,94,116],[ox,0,oz]);
  }
}

// ---------------- moving crate ----------------
const crate = new MeshBuilder();
{
  const CH=102;
  crate.addBox(0,0,0,CH,CH,CH,[
    [236,144,72],[214,118,58],[250,206,96],[170,104,52],[226,130,64],[196,108,54]
  ]);
}

// ---------------- checkpoint flag billboard (normal -Z) ----------------
const flag = new MeshBuilder();
{
  const p0=flag.addVert(-10,0,0), p1=flag.addVert(10,0,0), p2=flag.addVert(10,285,0), p3=flag.addVert(-10,285,0);
  flag.addQuad(p0,p1,p2,p3,[142,104,56],[0,0,-1]);
  const f0=flag.addVert(10,280,0), f1=flag.addVert(148,254,0), f2=flag.addVert(128,216,0), f3=flag.addVert(10,196,0);
  flag.addQuad(f0,f1,f2,f3,[66,196,242],[0,0,-1]);
  const g0=flag.addVert(10,238,0), g1=flag.addVert(96,236,0), g2=flag.addVert(82,216,0), g3=flag.addVert(10,216,0);
  flag.addQuad(g0,g1,g2,g3,[250,208,88],[0,0,-1]);
}

// ---------------- exit portal billboard (normal -Z) ----------------
const portal = new MeshBuilder();
{
  const RING=8, RO=126, RI=54;
  const c=portal.addVert(0,0,0);
  const ring=[];
  for(let i=0;i<RING;i++){
    const a=i/RING*Math.PI*2;
    const r=(i&1)?RI:RO;
    ring.push(portal.addVert(Math.cos(a)*r,Math.sin(a)*r,0));
  }
  for(let i=0;i<RING;i++){
    const j=(i+1)%RING;
    const cols=[[92,238,255],[255,228,112],[160,248,255],[255,188,84]];
    portal.addTri(c,ring[i],ring[j],cols[i%cols.length],[0,0,-1]);
  }
}

const meshes = [
  { name:'sectorSW', slot:0, mb:terrainSectors[0] },
  { name:'sectorSE', slot:1, mb:terrainSectors[1] },
  { name:'sectorNW', slot:2, mb:terrainSectors[2] },
  { name:'sectorNE', slot:3, mb:terrainSectors[3] },
  { name:'water', slot:4, mb:water },
  { name:'player', slot:5, mb:capsule },
  { name:'enemy', slot:6, mb:enemy },
  { name:'coin', slot:7, mb:coin },
  { name:'tree', slot:8, mb:tree },
  { name:'rock', slot:9, mb:rock },
  { name:'gate', slot:10, mb:gate },
  { name:'pad', slot:11, mb:pad },
  { name:'crate', slot:12, mb:crate },
  { name:'flag', slot:13, mb:flag },
  { name:'portal', slot:14, mb:portal },
];
const encoded = meshes.map(m=>({ ...m, enc:m.mb.encode() }));

// ---------------- gameplay data ----------------
const START = { x:0, z:3.2 };
const PAD = { x:-2.0, z:2.2 };
const CP = { x:3.6, z:1.4 };
const GATE = { x:0, z:-5.0 };
const padGround = groundAt(PAD.x, PAD.z);
const cpGround = groundAt(CP.x, CP.z);
const gateGround = groundAt(GATE.x, GATE.z);
const PADY = q8(padGround) + 8;
const CPY = q8(cpGround);
const GATEY = q8(gateGround);

const trees = [
  [-3.2, 4.0, 80], [2.8, 4.3, 80], [-4.7, 0.6, 80], [4.8, 3.2, 80],
  [2.7, -1.3, 80], [-2.7, -2.9, 80], [4.6, -3.2, 80], [-4.6, -4.3, 80],
  [1.7, 0.3, 80], [-4.9, 2.8, 80],
];
const rocks = [
  [-4.2, 2.8], [4.4, 4.2], [-3.8, -1.4], [2.2, -4.4],
];
const props = [];
for(const [x,z,r] of trees) props.push({ x, z, y:groundAt(x,z), kind:0, rad:r });
for(const [x,z] of rocks) props.push({ x, z, y:groundAt(x,z)+85/256, kind:1, rad:155 });
props.push({ x:GATE.x-185/256, z:GATE.z, y:gateGround, kind:2, rad:90 });
props.push({ x:GATE.x+185/256, z:GATE.z, y:gateGround, kind:2, rad:90 });

const coins = [
  [0.0, 1.0], [-3.5, 3.1], [3.3, 3.4],
  [-4.1, -1.6], [4.2, -1.0], [-2.2, -4.8],
].map(([x,z])=>({ x, z, y:groundAt(x,z)+0.85, active:1, pad:0 }));

const enemies = [
  { x:-2.5, z:0.0, vx:8, vz:0 },
  { x:3.2, z:-0.8, vx:0, vz:8 },
  { x:0.0, z:-2.0, vx:-8, vz:0 },
];
const crates = [
  { x:-2.8, z:-0.9, vx:6, vz:0 },
  { x:2.2, z:0.4, vx:0, vz:5 },
];

const HUD_TMPL = 'C0/6 HP0 W0/3 F0';
const STAT_TMPL = 'T090 S000 R:RST ';
const CTRL = 'WASD <> SPACE R ';
const BANNERS = [
  '                ',
  'CHECKPOINT!     ',
  'STOMP!          ',
  'OUCH!           ',
  'GATE OPEN!      ',
  'ISLAND CLEAR!   ',
  'GO!             ',
  'WAVE 2!         ',
  'WAVE 3!         ',
  'TIME UP!        ',
  'SKY ISLE ARENA  ',
  'SPACE TO START  ',
  'R TO RACE AGAIN ',
  'WAVES CLEAR!    ',
];
// One 16-byte record per effect: four notes of channel/note/octave/duration.
// A zero duration marks an unused slot (SNDC ignores it).
const SFX = [
  { name:'none',       notes: [] },
  { name:'jump',       notes: [[0,12,4,12]] },
  { name:'gem',        notes: [[2,12,5,10],[4,16,5,12]] },
  { name:'stomp',      notes: [[3,6,3,10],[1,1,3,8]] },
  { name:'hurt',       notes: [[1,4,3,18],[3,8,2,12]] },
  { name:'checkpoint', notes: [[2,9,5,20],[4,16,5,22]] },
  { name:'gate',       notes: [[0,12,5,28],[2,16,5,30],[4,21,5,34],[1,24,5,36]] },
  { name:'win',        notes: [[0,12,5,50],[2,16,5,52],[1,21,5,54],[4,24,5,58]] },
  { name:'wave',       notes: [[2,7,5,16],[4,12,5,20]] },
  { name:'timeup',     notes: [[1,2,3,25],[3,4,2,20]] },
  { name:'go',         notes: [[0,9,5,10],[2,16,5,14]] },
  { name:'respawn',    notes: [[4,9,4,18],[2,12,4,20]] },
];
if(HUD_TMPL.length !== 16) throw new Error('HUD_TMPL length '+HUD_TMPL.length);
if(STAT_TMPL.length !== 16) throw new Error('STAT_TMPL length '+STAT_TMPL.length);
if(CTRL.length !== 16) throw new Error('CTRL length '+CTRL.length);
if(BANNERS.some(s=>s.length!==16)) throw new Error('banner length');
if(SFX.some(fx=>fx.notes.length>4)) throw new Error('SFX note count');

// ---------------- payload layout ----------------
function buildLayout(base){
  const data=[];
  const off={};
  function pushBytes(arr){ const at=data.length; for(const b of arr) data.push(b&255); return at; }
  function pushU16(v){ data.push(v&255,(v>>8)&255); }
  const meshMeta=[];
  for(const m of encoded){
    off[m.name+'_V'] = data.length;
    pushBytes(m.enc.vb);
    off[m.name+'_T'] = data.length;
    pushBytes(m.enc.tb);
    meshMeta.push({ vaddr: base + off[m.name+'_V'], taddr: base + off[m.name+'_T'], vcount:m.enc.vcount, tcount:m.enc.tcount });
  }
  off.HT = data.length;
  for(let j=0;j<NODES;j++) for(let i=0;i<NODES;i++) data.push(nodeH8[j][i]);

  off.SECTOR = data.length;
  for(const def of sectorDefs){ pushU16(bq(def.cx)); pushU16(bq(def.cz)); }

  off.PROP = data.length;
  for(const p of props){
    pushU16(bq(p.x)); pushU16(bq(p.z)); data.push(p.rad&255, p.kind&255); pushU16(bq(p.y));
  }

  off.COIN = data.length;
  for(const c of coins){
    pushU16(bq(c.x)); pushU16(bq(c.z)); pushU16(bq(c.y)); data.push(c.active&255, c.pad&255);
  }

  const pushEntity = (e)=>{
    pushU16(bq(e.x)); pushU16(bq(e.z)); pushU16(e.vx & 0xffff); pushU16(e.vz & 0xffff);
    data.push(1,0,0,0);
  };
  const pushCrate = (c)=>{
    pushU16(bq(c.x)); pushU16(bq(c.z)); pushU16(c.vx & 0xffff); pushU16(c.vz & 0xffff);
  };
  off.INIT = data.length;
  for(const e of enemies) pushEntity(e);
  for(const c of crates) pushCrate(c);
  off.STATE = data.length;
  for(const e of enemies) pushEntity(e);
  for(const c of crates) pushCrate(c);

  off.FIX = data.length;
  for(const t of [[PAD.x,PAD.z,PADY],[CP.x,CP.z,CPY],[GATE.x,GATE.z,GATEY]]){
    pushU16(bq(t[0])); pushU16(bq(t[1])); pushU16((B + t[2]) & 0xffff);
  }
  off.META = data.length;
  for(const m of meshMeta){
    pushU16(m.vaddr); pushU16(m.vcount); pushU16(m.taddr); pushU16(m.tcount);
  }

  off.HUD = data.length;
  for(const ch of HUD_TMPL) data.push(ch.charCodeAt(0));
  off.CTRL = data.length;
  for(const ch of CTRL) data.push(ch.charCodeAt(0));
  off.STAT = data.length;
  for(const ch of STAT_TMPL) data.push(ch.charCodeAt(0));
  off.BANNER = data.length;
  for(const s of BANNERS) for(const ch of s) data.push(ch.charCodeAt(0));
  off.SFX = data.length;
  for(const fx of SFX){
    for(let i=0;i<4;i++){
      const n=fx.notes[i] || [0,0,0,0];
      data.push(n[0]&255, n[1]&255, n[2]&255, n[3]&255);
    }
  }

  return {
    base, data, offsets: off, meshMeta,
    META: base+off.META, HT: base+off.HT, SECTOR: base+off.SECTOR, PROP: base+off.PROP,
    COIN: base+off.COIN, INIT: base+off.INIT, STATE: base+off.STATE,
    FIX: base+off.FIX, HUD: base+off.HUD, CTRL: base+off.CTRL, STAT: base+off.STAT,
    BANNER: base+off.BANNER, SFX: base+off.SFX,
    PADADDR: base+off.FIX, CPADDR: base+off.FIX+6, GATEADDR: base+off.FIX+12,
    CRATESTATE: base+off.STATE+36,
  };
}

// ---------------- Bscript emission ----------------
function makeSource(L){
  const lines=[];
  const out=(s)=>lines.push(s);
  const lbl=(n)=>lines.push(`loc:${n}`);
  const mov16=(src,dst)=>out(`cpy16(${src}, ${dst})`);

  out('; 3d_arena_demo.bs - generated by tools/make-3d-arena-demo.mjs');
  out('; Sky Isle Arena - a simplified Bomb-Omb-Battlefield-style 30 fps level.');
  out('; Flat-shaded low-poly terrain in 4 cullable sectors, static trees/rocks,');
  out('; BILLB trees/checkpoint flag, fog toward the sky color, a jump-pad trigger,');
  out('; 6 collectible gems, 3 waves of stompable/chasing enemies, 2 moving crates,');
  out('; a terrain heightfield for player/camera/enemy/crate ground height, and a');
  out('; coin-gated exit arch with portal trigger, timed score flow, title/win cards,');
  out('; HUD and five-channel SNDC/WAVE sound effects.');
  out(';');
  out('; Controls: WASD move (camera-relative), Left/Right orbit camera,');
  out(';           Space start/jump, R restart.  Target: 30 Hz via FPS16(30) + SYN.');
  out('');
  out('oclk(1)');
  out('fps16(30)');
  out(`ramh16(${RAM_ROWS})`);
  out('font(5)');
  out('');
  out('var oldrst = 0');
  lbl('restart');
  out('; --- mesh/table addresses (patched after EXT) ---');
  const bases = [
    ['METABASE',L.META],['HTBASE',L.HT],['SECTORBASE',L.SECTOR],['PROPBASE',L.PROP],
    ['COINBASE',L.COIN],['INITBASE',L.INIT],['STATEBASE',L.STATE],['CRATESTATE',L.CRATESTATE],
    ['HUDBASE',L.HUD],['BANNERBASE',L.BANNER],['CTRLBASE',L.CTRL],['SFXBASE',L.SFX],
    ['PADADDR',L.PADADDR],['CPADDR',L.CPADDR],['GATEADDR',L.GATEADDR],
  ];
  for(const [n,v] of bases) out(`var ${n}:u16 = ${v}u16`);
  out('');
  out('; --- fixed-point constants ---');
  const consts = [
    ['NEG127',65409],['NEG1',65535],['C32767',32767],['K2',2],['K4',4],['K5',5],['K7',7],
    ['K8',8],['K12',12],['K13',13],['CORR2',49152],['CORR5',63488],['CORR7',65024],
    ['K91',91],['SPEED',18],['JUMPV',36],['NEGGRAV',65533],['BIAS',32768],['CAMD',800],
    ['CAMH',480],['TARGET',140],['PLAYER_Y',160],['CRATE_Y',102],['ENEMY_Y',90],
    ['MINPOS',31450],['MAXPOS',34086],['MINCAM',31104],['MAXCAM',34432],
    ['CRATEMIN',31618],['CRATEMAX',33918],['COLL',190],['GRIDMIN',31232],['CULLDOT',64000],
    ['JUMPPAD',58],['HURTV',24],['ENEMYCOLL',120],['PROPFAR',2048],
    ['LEN16',16],
  ];
  for(const [name,val] of consts) out(`var ${name}:u16 = ${val}u16`);
  out('');
  out('; --- input / gameplay state ---');
  const bytes = [
    ['kf',0],['kb',0],['kl',0],['kr',0],['ksp',0],['klf',0],['krt',0],['oldsp',0],
    ['krst',0],['camA',0],['yawCam',0],['flag',0],['sgn',0],['hit',0],['tmp8',0],
    ['hp',3],['coins',0],['foes',0],['exitOpen',0],['phase',0],['invuln',0],['msgId',0],['msgTimer',0],
    ['spin',0],['chk',0],['cnt',0],
    ['waveNo',1],['tick',0],['timeLeft',90],['scoreH',0],['scoreT',0],['scoreO',0],
    ['sfxReq',0],['waveReq',0],
  ];
  for(const [name,val] of bytes) out(`var ${name} = ${val}`);
  out('');
  out('; --- player / camera / scratch (biased Q8.8; BIAS = origin) ---');
  const u16vars = [
    ['px',bq(START.x)],['pz',bq(START.z)],['py',0],['pvy',0],['groundH',0],
    ['sinC',0],['cosC',0],['nsinC',0],['ncosC',0],['dxstep',0],['dzstep',0],
    ['cand',0],['qx',0],['qz',0],['cflag',0],['camXb',0],['camZb',0],['camY',0],
    ['sA',0],['sB',0],['sC',0],['sD',0],['sE',0],['sF',0],
    ['spawnX',bq(START.x)],['spawnZ',bq(START.z)],
  ];
  for(const [name,val] of u16vars) out(`var ${name}:u16 = ${val}u16`);
  out('');
  out('; --- explicit reset for runtime state (needed on R restart) ---');
  for(const n of ['camA','oldsp','coins','foes','exitOpen','phase','invuln','msgId','msgTimer','spin','chk','tick','scoreH','scoreT','scoreO','sfxReq','waveReq']) out(`${n} = 0`);
  out('waveNo = 1');
  out('timeLeft = 90');
  out('clr16(py)');
  out('clr16(pvy)');
  out('');

  // ---- helpers ----
  const signedShift=(v,n,corr)=>{
    out(`gth16(${v}, C32767, sgn)`);
    out(`bsr16(${v}, K${n})`);
    out('clr16(cflag)');
    out('cpy(sgn, cflag)');
    out(`mlt16(cflag, ${corr}, cflag)`);
    out(`add16(${v}, cflag, ${v})`);
  };
  const clamp=(v,mn,mx,p)=>{
    out(`lth16(${v}, ${mn}, flag)`); out(`eql(flag, 1, to:${p}_min)`);
    out(`gth16(${v}, ${mx}, flag)`); out(`eql(flag, 1, to:${p}_max)`);
    out(`jmp(to:${p}_done)`);
    lbl(`${p}_min`); out(`cpy16(${mn}, ${v})`); out(`jmp(to:${p}_done)`);
    lbl(`${p}_max`); out(`cpy16(${mx}, ${v})`);
    lbl(`${p}_done`);
  };
  const readU16=(ptr,dst,tmp)=>{
    out(`clr16(${dst})`);
    out(`ret16(${ptr}, ${dst})`);
    out(`inc16(${ptr})`);
    out(`clr16(${tmp})`);
    out(`ret16(${ptr}, ${tmp})`);
    out(`bsl16(${tmp}, K8)`);
    out(`add16(${dst}, ${tmp}, ${dst})`);
    out(`inc16(${ptr})`);
  };
  const writeU16=(v,ptr,tmp)=>{
    out(`put16(${v}, ${ptr})`);
    out(`cpy16(${v}, ${tmp})`);
    out(`bsr16(${tmp}, K8)`);
    out(`inc16(${ptr})`);
    out(`put16(${tmp}, ${ptr})`);
    out(`inc16(${ptr})`);
  };
  let lerpId=0;
  const emitLerp=(a,b,frac,dst)=>{
    const p=`lp${lerpId++}`;
    out(`gth16(${a}, ${b}, flag)`);
    out(`eql(flag, 0, to:${p}_up)`);
    out(`sub16(${a}, ${b}, cflag)`);
    out(`mlt16(cflag, ${frac}, cflag)`);
    out('bsr16(cflag, K8)');
    out(`sub16(${a}, cflag, ${dst})`);
    out(`jmp(to:${p}_end)`);
    lbl(`${p}_up`);
    out(`sub16(${b}, ${a}, cflag)`);
    out(`mlt16(cflag, ${frac}, cflag)`);
    out('bsr16(cflag, K8)');
    out(`add16(${a}, cflag, ${dst})`);
    lbl(`${p}_end`);
  };
  const absDiff=(a,b,dst,p)=>{
    out(`gth16(${a}, ${b}, flag)`);
    out(`eql(flag, 0, to:${p}_gt)`);
    out(`sub16(${a}, ${b}, ${dst})`);
    out(`jmp(to:${p}_d)`);
    lbl(`${p}_gt`);
    out(`sub16(${b}, ${a}, ${dst})`);
    lbl(`${p}_d`);
  };

  // ---------------- init ----------------
  out('; --- define all 15 mesh slots from the RAM metadata table ---');
  mov16('METABASE','sA');
  out('cnt = 0');
  lbl('mesh_loop');
  readU16('sA','sB','sF'); // vaddr
  readU16('sA','sC','sF'); // vcount
  readU16('sA','sD','sF'); // taddr
  readU16('sA','sE','sF'); // tcount
  out('meshdef(cnt, sB, sC, sD, sE)');
  out('inc(cnt)');
  out('lth(cnt, 15, to:mesh_loop)');
  out('');
  out('; --- reset mutable enemy/crate state and coin active flags ---');
  out('psh(3)'); out('jmp(to:reset_state)');
  mov16('COINBASE','sA');
  out('cnt = 0');
  out('tmp8 = 1');
  lbl('reset_coins');
  out('add16(sA, K2, sA)'); out('add16(sA, K2, sA)'); out('add16(sA, K2, sA)');
  out('put16(tmp8, sA)');
  out('add16(sA, K2, sA)');
  out('inc(cnt)');
  out('lth(cnt, 6, to:reset_coins)');
  out('');
  out('; --- explicit waveform assignments for the five SFX channels ---');
  out('wave(0, 0)'); // square: jump / start / gate
  out('wave(1, 1)'); // sawtooth: hurt / time up
  out('wave(2, 2)'); // triangle: gems / chimes
  out('wave(3, 3)'); // noise: stomp / impacts
  out('wave(4, 4)'); // sine: respawn / win chord
  out('');
  out('; --- linear fog matching the sky clear color (3.0 to 8.0 world units) ---');
  out('fog(16, 32, 64, 768, 2048)');
  out('');

  // ---------------- frame loop ----------------
  lbl('frame');
  out('');
  out('; --- input ---');
  out('btn(87, kf)'); out('btn(83, kb)'); out('btn(65, kl)'); out('btn(68, kr)');
  out('btn(32, ksp)'); out('btn(37, klf)'); out('btn(39, krt)'); out('btn(82, krst)');
  out('eql(krst, 0, to:no_rst)');
  out('eql(oldrst, 0, to:do_rst)');
  out('jmp(to:no_rst)');
  lbl('do_rst');
  out('oldrst = 1');
  out('jmp(to:restart)');
  lbl('no_rst');
  out('cpy(krst, oldrst)');
  out('');
  out('; --- phase state machine: ready/title card, playing, won/time-up cards ---');
  out('eql(phase, 0, to:phase_ready)');
  out('eql(phase, 1, to:phase_play)');
  out('jmp(to:after_gameplay)');
  lbl('phase_ready');
  out('; title-card preview camera (also lets Left/Right orbit before starting)');
  out('eql(klf, 0, to:ready_no_l)'); out('add(camA, 2, camA)'); lbl('ready_no_l');
  out('eql(krt, 0, to:ready_no_r)'); out('add(camA, 254, camA)'); lbl('ready_no_r');
  out('sin(camA, tmp8)'); out('clr16(sinC)'); out('cpy(tmp8, sinC)'); out('add16(sinC, NEG127, sinC)');
  out('cos(camA, tmp8)'); out('clr16(cosC)'); out('cpy(tmp8, cosC)'); out('add16(cosC, NEG127, cosC)');
  out('mlt16(sinC, NEG1, nsinC)');
  out('mlt16(cosC, NEG1, ncosC)');
  mov16('px','qx'); mov16('pz','qz');
  out('psh(3)'); out('jmp(to:ground_height)');
  out('add16(groundH, py, sA)');
  out('add16(sA, TARGET, sA)');
  out('add16(sA, CAMH, camY)');
  mov16('sinC','sA'); signedShift('sA', 2, 'CORR2'); out('mlt16(sA, CAMD, sA)'); signedShift('sA', 5, 'CORR5');
  mov16('cosC','sB'); signedShift('sB', 2, 'CORR2'); out('mlt16(sB, CAMD, sB)'); signedShift('sB', 5, 'CORR5');
  out('add16(px, sA, camXb)');
  clamp('camXb','MINCAM','MAXCAM','rcx');
  out('add16(pz, sB, camZb)');
  clamp('camZb','MINCAM','MAXCAM','rcz');
  out('add(camA, 128, yawCam)');
  out('');
  out('eql(ksp, 0, to:ready_wait)');
  out('eql(oldsp, 0, to:ready_start)');
  out('jmp(to:ready_wait)');
  lbl('ready_start');
  out('phase = 1');
  out('msgId = 6');
  out('msgTimer = 30');
  out('sfxReq = 10');
  out('oldsp = 1');
  out('jmp(to:after_gameplay)');
  lbl('ready_wait');
  out('cpy(ksp, oldsp)');
  out('jmp(to:after_gameplay)');
  lbl('phase_play');
  out('');
  out('; --- orbit camera yaw ---');
  out('eql(klf, 0, to:no_look_l)'); out('add(camA, 2, camA)'); lbl('no_look_l');
  out('eql(krt, 0, to:no_look_r)'); out('add(camA, 254, camA)'); lbl('no_look_r');
  out('');
  out('; --- signed trig in Q7 ---');
  out('sin(camA, tmp8)'); out('clr16(sinC)'); out('cpy(tmp8, sinC)'); out('add16(sinC, NEG127, sinC)');
  out('cos(camA, tmp8)'); out('clr16(cosC)'); out('cpy(tmp8, cosC)'); out('add16(cosC, NEG127, cosC)');
  out('mlt16(sinC, NEG1, nsinC)');
  out('mlt16(cosC, NEG1, ncosC)');
  out('');
  out('; --- camera-relative movement ---');
  out('clr16(dxstep)'); out('clr16(dzstep)');
  out('eql(kf, 0, to:no_f)'); out('add16(dxstep, nsinC, dxstep)'); out('add16(dzstep, ncosC, dzstep)'); lbl('no_f');
  out('eql(kb, 0, to:no_b)'); out('add16(dxstep, sinC, dxstep)'); out('add16(dzstep, cosC, dzstep)'); lbl('no_b');
  out('eql(kr, 0, to:no_r)'); out('add16(dxstep, ncosC, dxstep)'); out('add16(dzstep, sinC, dzstep)'); lbl('no_r');
  out('eql(kl, 0, to:no_l)'); out('add16(dxstep, cosC, dxstep)'); out('add16(dzstep, nsinC, dzstep)'); lbl('no_l');
  out('or(kf, kb, tmp8)'); out('or(kl, kr, sgn)'); out('and(tmp8, sgn, tmp8)');
  out('eql(tmp8, 0, to:no_diag)');
  out('mlt16(dxstep, K91, dxstep)'); signedShift('dxstep', 7, 'CORR7');
  out('mlt16(dzstep, K91, dzstep)'); signedShift('dzstep', 7, 'CORR7');
  lbl('no_diag');
  out('mlt16(dxstep, SPEED, dxstep)'); signedShift('dxstep', 7, 'CORR7');
  out('mlt16(dzstep, SPEED, dzstep)'); signedShift('dzstep', 7, 'CORR7');
  out('');
  out('; --- move X / clamp / static-prop + crate collision ---');
  out('add16(px, dxstep, cand)');
  clamp('cand','MINPOS','MAXPOS','cx');
  mov16('cand','qx'); mov16('pz','qz');
  out('psh(3)'); out('jmp(to:check_props)');
  out('eql(hit, 1, to:px_blocked)');
  out('psh(3)'); out('jmp(to:check_crates)');
  out('eql(hit, 1, to:px_blocked)');
  mov16('cand','px');
  lbl('px_blocked');
  out('');
  out('; --- move Z ---');
  out('add16(pz, dzstep, cand)');
  clamp('cand','MINPOS','MAXPOS','cz');
  mov16('px','qx'); mov16('cand','qz');
  out('psh(3)'); out('jmp(to:check_props)');
  out('eql(hit, 1, to:pz_blocked)');
  out('psh(3)'); out('jmp(to:check_crates)');
  out('eql(hit, 1, to:pz_blocked)');
  mov16('cand','pz');
  lbl('pz_blocked');
  out('');
  out('; --- jump edge (ground-relative py) ---');
  out('eql(ksp, 0, to:no_ksp)');
  out('eql(oldsp, 0, to:jump_edge)');
  out('jmp(to:no_ksp)');
  lbl('jump_edge');
  out('clr16(cand)');
  out('eql16(py, cand, flag)');
  out('eql(flag, 0, to:no_ksp)');
  mov16('JUMPV','pvy');
  out('sfxReq = 1');
  lbl('no_ksp');
  out('cpy(ksp, oldsp)');
  out('');

  // ---------------- enemy update ----------------
  out('; --- enemies: chase, bounce, stomp/damage, write state back ---');
  mov16('STATEBASE','sA');
  out('cnt = 0');
  lbl('enemy_upd_loop');
  readU16('sA','sB','sF'); // ex
  readU16('sA','sC','sF'); // ez
  readU16('sA','sD','sF'); // evx
  readU16('sA','sE','sF'); // evz
  out('ret16(sA, tmp8)'); // active at +8
  out('eql(tmp8, 0, to:enemy_upd_adv)');
  absDiff('px','sB','qx','eu_x');
  absDiff('pz','sC','qz','eu_z');
  out('lth16(qx, 768u16, flag)'); out('eql(flag, 0, to:enemy_patrol)');
  out('lth16(qz, 768u16, flag)'); out('eql(flag, 0, to:enemy_patrol)');
  out('gth16(qx, qz, flag)');
  out('eql(flag, 0, to:enemy_chase_z)');
  out('clr16(sD)'); out('clr16(sE)');
  out('gth16(px, sB, flag)'); out('eql(flag, 0, to:enemy_chase_xneg)');
  mov16('K12','sD'); out('jmp(to:enemy_patrol)');
  lbl('enemy_chase_xneg'); out('mlt16(K12, NEG1, sD)'); out('jmp(to:enemy_patrol)');
  lbl('enemy_chase_z');
  out('clr16(sD)'); out('clr16(sE)');
  out('gth16(pz, sC, flag)'); out('eql(flag, 0, to:enemy_chase_zneg)');
  mov16('K12','sE'); out('jmp(to:enemy_patrol)');
  lbl('enemy_chase_zneg'); out('mlt16(K12, NEG1, sE)');
  lbl('enemy_patrol');
  out('add16(sB, sD, sB)');
  out('add16(sC, sE, sC)');
  out('lth16(sB, CRATEMIN, flag)'); out('eql(flag, 0, to:eu_xmin_ok)');
  mov16('CRATEMIN','sB'); out('mlt16(sD, NEG1, sD)');
  lbl('eu_xmin_ok');
  out('gth16(sB, CRATEMAX, flag)'); out('eql(flag, 0, to:eu_xmax_ok)');
  mov16('CRATEMAX','sB'); out('mlt16(sD, NEG1, sD)');
  lbl('eu_xmax_ok');
  out('lth16(sC, CRATEMIN, flag)'); out('eql(flag, 0, to:eu_zmin_ok)');
  mov16('CRATEMIN','sC'); out('mlt16(sE, NEG1, sE)');
  lbl('eu_zmin_ok');
  out('gth16(sC, CRATEMAX, flag)'); out('eql(flag, 0, to:eu_zmax_ok)');
  mov16('CRATEMAX','sC'); out('mlt16(sE, NEG1, sE)');
  lbl('eu_zmax_ok');
  absDiff('px','sB','qx','eu_colx');
  out('lth16(qx, ENEMYCOLL, flag)'); out('eql(flag, 0, to:enemy_upd_store)');
  absDiff('pz','sC','qz','eu_colz');
  out('lth16(qz, ENEMYCOLL, flag)'); out('eql(flag, 0, to:enemy_upd_store)');
  out('gth16(py, 150u16, flag)'); out('eql(flag, 0, to:enemy_hurt)');
  out('gth16(pvy, C32767, flag)'); out('eql(flag, 0, to:enemy_hurt)');
  // stomp
  out('tmp8 = 0');
  out('put16(tmp8, sA)');
  out('inc(foes)');
  out('sgn = 15');
  out('psh(3)'); out('jmp(to:add_score)');
  out('sfxReq = 3');
  mov16('JUMPV','pvy');
  out('msgId = 2');
  out('msgTimer = 45');
  out('eql(foes, 3, to:enemy_wave_clear)');
  out('jmp(to:enemy_upd_store)');
  lbl('enemy_wave_clear');
  out('eql(waveNo, 3, to:enemy_all_waves)');
  out('inc(waveNo)');
  out('foes = 0');
  out('waveReq = 1');
  out('eql(waveNo, 2, to:enemy_wave2_msg)');
  out('msgId = 8');
  out('jmp(to:enemy_wave_msg_done)');
  lbl('enemy_wave2_msg');
  out('msgId = 7');
  lbl('enemy_wave_msg_done');
  out('msgTimer = 60');
  out('sgn = 15');
  out('psh(3)'); out('jmp(to:add_score)');
  out('sfxReq = 8');
  out('jmp(to:enemy_upd_store)');
  lbl('enemy_all_waves');
  out('sgn = 30');
  out('psh(3)'); out('jmp(to:add_score)');
  out('msgId = 13');
  out('msgTimer = 70');
  out('sfxReq = 8');
  out('jmp(to:enemy_upd_store)');
  lbl('enemy_hurt');
  out('eql(invuln, 0, to:eu_do_hurt)');
  out('jmp(to:enemy_upd_store)');
  lbl('eu_do_hurt');
  out('dec(hp)');
  out('invuln = 45');
  out('msgId = 3');
  out('msgTimer = 45');
  out('sfxReq = 4');
  mov16('HURTV','pvy');
  out('eql(hp, 0, to:eu_respawn)');
  out('jmp(to:enemy_upd_store)');
  lbl('eu_respawn');
  out('hp = 3');
  out('invuln = 60');
  out('sfxReq = 11');
  mov16('spawnX','px');
  mov16('spawnZ','pz');
  out('clr16(py)');
  out('clr16(pvy)');
  lbl('enemy_upd_store');
  // write back x,z,vx,vz; sA at +8 active byte, entry start = sA-8
  out('sub16(sA, K8, qx)');
  writeU16('sB','qx','qz');
  writeU16('sC','qx','qz');
  writeU16('sD','qx','qz');
  writeU16('sE','qx','qz');
  lbl('enemy_upd_adv');
  out('add16(sA, K4, sA)');
  out('inc(cnt)');
  out('lth(cnt, 3, to:enemy_upd_loop)');
  out('');
  out('; --- respawn next enemy wave after a cleared wave ---');
  out('eql(waveReq, 0, to:no_wave_spawn)');
  out('waveReq = 0');
  out('psh(3)'); out('jmp(to:reset_state)');
  lbl('no_wave_spawn');
  out('');

  // ---------------- crate update ----------------
  out('; --- moving crates: bounce at bounds/player ---');
  mov16('CRATESTATE','sA');
  out('cnt = 0');
  lbl('crate_upd_loop');
  readU16('sA','sB','sF'); // x
  readU16('sA','sC','sF'); // z
  readU16('sA','sD','sF'); // vx
  readU16('sA','sE','sF'); // vz
  out('add16(sB, sD, sB)');
  out('add16(sC, sE, sC)');
  out('lth16(sB, CRATEMIN, flag)'); out('eql(flag, 0, to:cu_xmin_ok)');
  mov16('CRATEMIN','sB'); out('mlt16(sD, NEG1, sD)');
  lbl('cu_xmin_ok');
  out('gth16(sB, CRATEMAX, flag)'); out('eql(flag, 0, to:cu_xmax_ok)');
  mov16('CRATEMAX','sB'); out('mlt16(sD, NEG1, sD)');
  lbl('cu_xmax_ok');
  out('lth16(sC, CRATEMIN, flag)'); out('eql(flag, 0, to:cu_zmin_ok)');
  mov16('CRATEMIN','sC'); out('mlt16(sE, NEG1, sE)');
  lbl('cu_zmin_ok');
  out('gth16(sC, CRATEMAX, flag)'); out('eql(flag, 0, to:cu_zmax_ok)');
  mov16('CRATEMAX','sC'); out('mlt16(sE, NEG1, sE)');
  lbl('cu_zmax_ok');
  absDiff('px','sB','qx','cu_colx');
  out('lth16(qx, COLL, flag)'); out('eql(flag, 0, to:crate_upd_store)');
  absDiff('pz','sC','qz','cu_colz');
  out('lth16(qz, COLL, flag)'); out('eql(flag, 0, to:crate_upd_store)');
  out('mlt16(sD, NEG1, sD)'); out('add16(sB, sD, sB)');
  out('mlt16(sE, NEG1, sE)'); out('add16(sC, sE, sC)');
  lbl('crate_upd_store');
  out('sub16(sA, K8, qx)');
  writeU16('sB','qx','qz');
  writeU16('sC','qx','qz');
  writeU16('sD','qx','qz');
  writeU16('sE','qx','qz');
  out('inc(cnt)');
  out('lth(cnt, 2, to:crate_upd_loop)');
  out('');

  // ---------------- coin collision ----------------
  out('; --- collectible gems: pickup check ---');
  mov16('COINBASE','sA');
  out('cnt = 0');
  lbl('coin_col_loop');
  readU16('sA','sB','sF'); // x
  readU16('sA','sC','sF'); // z
  out('add16(sA, K2, sA)'); // skip y -> +6 active
  out('ret16(sA, tmp8)');
  out('eql(tmp8, 0, to:coin_col_next)');
  absDiff('px','sB','qx','cc_x');
  out('lth16(qx, COLL, flag)'); out('eql(flag, 0, to:coin_col_next)');
  absDiff('pz','sC','qz','cc_z');
  out('lth16(qz, COLL, flag)'); out('eql(flag, 0, to:coin_col_next)');
  out('tmp8 = 0');
  out('put16(tmp8, sA)');
  out('inc(coins)');
  out('sgn = 10');
  out('psh(3)'); out('jmp(to:add_score)');
  out('sfxReq = 2');
  out('eql(coins, 6, to:coin_open)');
  out('jmp(to:coin_col_next)');
  lbl('coin_open');
  out('exitOpen = 1');
  out('msgId = 4');
  out('msgTimer = 90');
  out('sfxReq = 6');
  lbl('coin_col_next');
  out('add16(sA, K2, sA)'); // +6 -> +8
  out('inc(cnt)');
  out('lth(cnt, 6, to:coin_col_loop)');
  out('');

  // ---------------- triggers ----------------
  out('; --- level triggers: jump pad, checkpoint, exit arch ---');
  // jump pad: py==0 && pvy==0 && inside radius
  out('clr16(cand)');
  out('eql16(py, cand, flag)'); out('eql(flag, 0, to:no_pad)');
  out('eql16(pvy, cand, flag)'); out('eql(flag, 0, to:no_pad)');
  mov16('PADADDR','sA');
  readU16('sA','sB','sF');
  readU16('sA','sC','sF');
  absDiff('px','sB','qx','pad_x');
  out('lth16(qx, COLL, flag)'); out('eql(flag, 0, to:no_pad)');
  absDiff('pz','sC','qz','pad_z');
  out('lth16(qz, COLL, flag)'); out('eql(flag, 0, to:no_pad)');
  mov16('JUMPPAD','pvy');
  out('sfxReq = 1');
  lbl('no_pad');
  // checkpoint (one shot)
  out('eql(chk, 1, to:no_chk)');
  mov16('CPADDR','sA');
  readU16('sA','sB','sF');
  readU16('sA','sC','sF');
  absDiff('px','sB','qx','chk_x');
  out('lth16(qx, COLL, flag)'); out('eql(flag, 0, to:no_chk)');
  absDiff('pz','sC','qz','chk_z');
  out('lth16(qz, COLL, flag)'); out('eql(flag, 0, to:no_chk)');
  out('chk = 1');
  mov16('sB','spawnX');
  mov16('sC','spawnZ');
  out('sgn = 15');
  out('psh(3)'); out('jmp(to:add_score)');
  out('msgId = 1');
  out('msgTimer = 70');
  out('sfxReq = 5');
  lbl('no_chk');
  // exit
  out('eql(exitOpen, 0, to:no_exit)');
  mov16('GATEADDR','sA');
  readU16('sA','sB','sF');
  readU16('sA','sC','sF');
  absDiff('px','sB','qx','exit_x');
  out('lth16(qx, COLL, flag)'); out('eql(flag, 0, to:no_exit)');
  absDiff('pz','sC','qz','exit_z');
  out('lth16(qz, COLL, flag)'); out('eql(flag, 0, to:no_exit)');
  out('phase = 2');
  out('msgId = 5');
  out('msgTimer = 0');
  out('sfxReq = 7');
  out('sgn = timeLeft');
  out('psh(3)'); out('jmp(to:add_score)');
  lbl('no_exit');
  out('');

  out('; --- vertical physics (only while airborne; pvy stays 0 on ground) ---');
  out('clr16(cand)');
  out('eql16(py, cand, flag)');
  out('eql(flag, 0, to:vert_air)');
  out('eql16(pvy, cand, flag)');
  out('eql(flag, 1, to:vert_done)');
  lbl('vert_air');
  out('add16(py, pvy, py)');
  out('gth16(py, C32767, flag)');
  out('eql(flag, 0, to:vert_alive)');
  out('clr16(py)'); out('clr16(pvy)');
  out('jmp(to:vert_done)');
  lbl('vert_alive');
  out('add16(pvy, NEGGRAV, pvy)');
  lbl('vert_done');
  out('');

  // ---------------- player ground + camera ----------------
  out('; --- player ground height + third-person camera ---');
  mov16('px','qx'); mov16('pz','qz');
  out('psh(3)'); out('jmp(to:ground_height)');
  out('add16(groundH, py, sA)');
  out('add16(sA, TARGET, sA)');
  out('add16(sA, CAMH, camY)');
  mov16('sinC','sA'); signedShift('sA', 2, 'CORR2'); out('mlt16(sA, CAMD, sA)'); signedShift('sA', 5, 'CORR5');
  mov16('cosC','sB'); signedShift('sB', 2, 'CORR2'); out('mlt16(sB, CAMD, sB)'); signedShift('sB', 5, 'CORR5');
  out('add16(px, sA, camXb)');
  clamp('camXb','MINCAM','MAXCAM','camx');
  out('add16(pz, sB, camZb)');
  clamp('camZb','MINCAM','MAXCAM','camz');
  out('add(camA, 128, yawCam)');
  out('');

  // ---------------- timers ----------------
  out('; --- timers / 90-second objective countdown ---');
  out('eql(invuln, 0, to:no_invuln)');
  out('dec(invuln)');
  lbl('no_invuln');
  out('eql(phase, 1, to:timer_playing)');
  out('jmp(to:skip_msg_dec)');
  lbl('timer_playing');
  out('eql(msgTimer, 0, to:timer_skip_msg)');
  out('dec(msgTimer)');
  out('eql(msgTimer, 0, to:timer_clear_msg)');
  out('jmp(to:timer_skip_msg)');
  lbl('timer_clear_msg');
  out('msgId = 0');
  lbl('timer_skip_msg');
  out('inc(tick)');
  out('eql(tick, 30, to:sec_tick)');
  out('jmp(to:skip_msg_dec)');
  lbl('sec_tick');
  out('tick = 0');
  out('dec(timeLeft)');
  out('eql(timeLeft, 0, to:time_up)');
  out('jmp(to:skip_msg_dec)');
  lbl('time_up');
  out('phase = 3');
  out('msgId = 9');
  out('msgTimer = 0');
  out('sfxReq = 9');
  lbl('skip_msg_dec');
  out('');
  out('; --- play one pending SFX per frame (clobbers scratch after gameplay) ---');
  lbl('after_gameplay');
  out('eql(sfxReq, 0, to:no_sfx)');
  out('psh(3)'); out('jmp(to:play_sfx)');
  lbl('no_sfx');
  out('');

  // ---------------- render ----------------
  out('; --- render 3D scene ---');
  out('rgb(16, 32, 64)');
  out('add16(camXb, BIAS, sA)');
  out('add16(camZb, BIAS, sB)');
  out('scene(sA, camY, sB, yawCam, 233, 62)');
  out('mesh(4, 0, 0, 0, 0, 0, 0, 256)');
  out('');
  out('; cull terrain sectors behind the camera using dot(center-camera, forward)');
  mov16('SECTORBASE','sA');
  out('cnt = 0');
  lbl('sector_draw_loop');
  readU16('sA','sB','sF'); // sector cx (biased)
  readU16('sA','sC','sF'); // sector cz (biased)
  out('mlt16(camXb, NEG1, sD)');
  out('add16(sB, sD, sD)'); // dx = cx - camXb
  out('mlt16(camZb, NEG1, sE)');
  out('add16(sC, sE, sE)'); // dz = cz - camZb
  out('mlt16(sD, nsinC, sD)');
  out('mlt16(sE, ncosC, sE)');
  out('add16(sD, sE, sD)');
  signedShift('sD', 7, 'CORR7');
  out('lth16(sD, BIAS, flag)');
  out('eql(flag, 1, to:sector_draw_visible)');
  out('gth16(sD, CULLDOT, flag)');
  out('eql(flag, 0, to:sector_draw_skip)');
  lbl('sector_draw_visible');
  out('mesh(cnt, 0, 0, 0, 0, 0, 0, 256)');
  lbl('sector_draw_skip');
  out('inc(cnt)');
  out('lth(cnt, 4, to:sector_draw_loop)');
  out('');

  // gate (and optional portal), jump pad, checkpoint flag
  out('; --- static gate, jump pad, checkpoint flag + portal ---');
  mov16('GATEADDR','sA'); readU16('sA','sB','sF'); readU16('sA','sC','sF'); readU16('sA','sD','sF');
  out('add16(sB, BIAS, sB)'); out('add16(sC, BIAS, sC)'); out('add16(sD, BIAS, sD)');
  out('mesh(10, sB, sD, sC, 0, 0, 0, 256)');
  out('eql(exitOpen, 0, to:no_portal_draw)');
  out('add16(sD, 130u16, sD)');
  out('mesh(14, sB, sD, sC, yawCam, 0, spin, 256)');
  lbl('no_portal_draw');
  mov16('PADADDR','sA'); readU16('sA','sB','sF'); readU16('sA','sC','sF'); readU16('sA','sD','sF');
  out('add16(sB, BIAS, sB)'); out('add16(sC, BIAS, sC)'); out('add16(sD, BIAS, sD)');
  out('mesh(11, sB, sD, sC, 0, 0, 0, 256)');
  mov16('CPADDR','sA'); readU16('sA','sB','sF'); readU16('sA','sC','sF'); readU16('sA','sD','sF');
  out('add16(sB, BIAS, sB)'); out('add16(sC, BIAS, sC)'); out('add16(sD, BIAS, sD)');
  out('billb(13, sB, sD, sC, 256)');
  out('');

  // prop draw loop
  out('; --- static props: billboard trees + rocks (distance-culled) ---');
  mov16('PROPBASE','sA');
  out('cnt = 0');
  lbl('prop_draw_loop');
  readU16('sA','sB','sF'); // x
  readU16('sA','sC','sF'); // z
  out('inc16(sA)'); // skip rad
  out('ret16(sA, tmp8)'); // kind
  out('inc16(sA)'); // now +6
  readU16('sA','sD','sF'); // y, ptr -> +8
  absDiff('px','sB','qx','pd_x');
  out('gth16(qx, PROPFAR, flag)'); out('eql(flag, 1, to:prop_draw_skip)');
  absDiff('pz','sC','qz','pd_z');
  out('gth16(qz, PROPFAR, flag)'); out('eql(flag, 1, to:prop_draw_skip)');
  out('eql(tmp8, 2, to:prop_draw_skip)');
  out('eql(tmp8, 3, to:prop_draw_skip)');
  out('add16(sB, BIAS, sE)');
  out('add16(sC, BIAS, sF)');
  out('add16(sD, BIAS, sD)');
  out('eql(tmp8, 0, to:prop_draw_tree)');
  out('mesh(9, sE, sD, sF, 0, 0, 0, 256)');
  out('jmp(to:prop_draw_skip)');
  lbl('prop_draw_tree');
  out('billb(8, sE, sD, sF, 256)');
  lbl('prop_draw_skip');
  out('inc(cnt)');
  out('lth(cnt, 16, to:prop_draw_loop)');
  out('');

  // coin draw loop
  out('; --- collectible gems ---');
  mov16('COINBASE','sA');
  out('cnt = 0');
  lbl('coin_draw_loop');
  readU16('sA','sB','sF'); // x
  readU16('sA','sC','sF'); // z
  readU16('sA','sD','sF'); // y
  out('ret16(sA, tmp8)'); // active at +6
  out('add16(sA, K2, sA)'); // -> +8
  out('eql(tmp8, 0, to:coin_draw_skip)');
  out('add16(sB, BIAS, sB)');
  out('add16(sC, BIAS, sC)');
  out('add16(sD, BIAS, sD)');
  out('mesh(7, sB, sD, sC, spin, 0, 0, 256)');
  lbl('coin_draw_skip');
  out('inc(cnt)');
  out('lth(cnt, 6, to:coin_draw_loop)');
  out('');

  // enemy draw loop
  out('; --- active enemies ---');
  mov16('STATEBASE','dxstep');
  out('cnt = 0');
  lbl('enemy_draw_loop');
  readU16('dxstep','qx','sF');
  readU16('dxstep','qz','sF');
  out('add16(dxstep, K4, dxstep)');
  out('ret16(dxstep, tmp8)');
  out('add16(dxstep, K4, dxstep)');
  out('eql(tmp8, 0, to:enemy_draw_skip)');
  out('psh(3)'); out('jmp(to:ground_height)');
  out('add16(groundH, ENEMY_Y, sD)');
  out('add16(qx, BIAS, sE)');
  out('add16(qz, BIAS, sF)');
  out('mesh(6, sE, sD, sF, spin, 0, 0, 256)');
  lbl('enemy_draw_skip');
  out('inc(cnt)');
  out('lth(cnt, 3, to:enemy_draw_loop)');
  out('');

  // crate draw loop
  out('; --- moving crates ---');
  mov16('CRATESTATE','dxstep');
  out('cnt = 0');
  lbl('crate_draw_loop');
  readU16('dxstep','qx','sF');
  readU16('dxstep','qz','sF');
  out('add16(dxstep, K4, dxstep)');
  out('psh(3)'); out('jmp(to:ground_height)');
  out('add16(groundH, CRATE_Y, sD)');
  out('add16(qx, BIAS, sE)');
  out('add16(qz, BIAS, sF)');
  out('mesh(12, sE, sD, sF, spin, 0, 0, 256)');
  out('inc(cnt)');
  out('lth(cnt, 2, to:crate_draw_loop)');
  out('');

  // player draw
  out('; --- player capsule ---');
  out('add16(groundH, py, sB)');
  out('add16(sB, PLAYER_Y, sB)');
  out('add16(px, BIAS, sA)');
  out('add16(pz, BIAS, sC)');
  out('mesh(5, sA, sB, sC, 0, 0, 0, 256)');
  out('mshow()');
  out('');

  // HUD
  out('; --- 2D HUD after MSHOW ---');
  out('; top line: C0/6 HP0 W0/3 F0 (digits patched in place)');
  mov16('HUDBASE','sB');
  out('inc16(sB)'); // offset 1: coins
  out('add(48, coins, tmp8)'); out('put16(tmp8, sB)');
  for(let i=0;i<6;i++) out('inc16(sB)'); // offset 7: hp
  out('add(48, hp, tmp8)'); out('put16(tmp8, sB)');
  for(let i=0;i<3;i++) out('inc16(sB)'); // offset 10: wave
  out('add(48, waveNo, tmp8)'); out('put16(tmp8, sB)');
  for(let i=0;i<5;i++) out('inc16(sB)'); // offset 15: foes
  out('add(48, foes, tmp8)'); out('put16(tmp8, sB)');
  out('; status line: T090 S000 R:RST (digits patched in place)');
  out('add16(CTRLBASE, LEN16, sC)'); // STATBASE = CTRLBASE + 16
  out('inc16(sC)'); out('inc16(sC)'); // offset 2: time tens
  out('div(timeLeft, 10, tmp8)'); out('add(48, tmp8, tmp8)'); out('put16(tmp8, sC)');
  out('inc16(sC)'); // offset 3: time ones
  out('mod(timeLeft, 10, tmp8)'); out('add(48, tmp8, tmp8)'); out('put16(tmp8, sC)');
  for(let i=0;i<3;i++) out('inc16(sC)'); // offset 6: score hundreds
  out('add(48, scoreH, tmp8)'); out('put16(tmp8, sC)');
  out('inc16(sC)'); // offset 7: score tens
  out('add(48, scoreT, tmp8)'); out('put16(tmp8, sC)');
  out('inc16(sC)'); // offset 8: score ones
  out('add(48, scoreO, tmp8)'); out('put16(tmp8, sC)');
  out('rgb(10, 16, 28)');
  out('rect(0, 0, 255, 15)');
  out('rect(0, 236, 255, 255)');
  out('rgb(255, 255, 255)');
  out('txt16(8, 4, HUDBASE, LEN16)');
  out('eql(phase, 0, to:hud_ctrl)');
  out('add16(CTRLBASE, LEN16, sA)');
  out('txt16(8, 241, sA, LEN16)');
  out('jmp(to:hud_lines)');
  lbl('hud_ctrl');
  out('txt16(8, 241, CTRLBASE, LEN16)');
  lbl('hud_lines');
  out('; banner cards: title / short message / win or time-up + replay hint');
  out('eql(phase, 0, to:banner_ready)');
  out('eql(phase, 1, to:banner_play)');
  out('jmp(to:banner_gameover)');
  lbl('banner_ready');
  out('rgb(10, 16, 28)'); out('rect(0, 24, 255, 46)'); out('rgb(255, 255, 255)');
  out('tmp8 = 10');
  out('clr16(sA)'); out('cpy(tmp8, sA)'); out('bsl16(sA, K4)'); out('add16(BANNERBASE, sA, sA)');
  out('txt16(8, 29, sA, LEN16)');
  out('rgb(10, 16, 28)'); out('rect(0, 48, 255, 64)'); out('rgb(255, 255, 255)');
  out('tmp8 = 11');
  out('clr16(sA)'); out('cpy(tmp8, sA)'); out('bsl16(sA, K4)'); out('add16(BANNERBASE, sA, sA)');
  out('txt16(8, 52, sA, LEN16)');
  out('jmp(to:no_banner)');
  lbl('banner_play');
  out('eql(msgId, 0, to:no_banner)');
  out('rgb(10, 16, 28)'); out('rect(0, 24, 255, 46)'); out('rgb(255, 255, 255)');
  out('clr16(sA)'); out('cpy(msgId, sA)'); out('bsl16(sA, K4)'); out('add16(BANNERBASE, sA, sA)');
  out('txt16(8, 29, sA, LEN16)');
  out('jmp(to:no_banner)');
  lbl('banner_gameover');
  out('rgb(10, 16, 28)'); out('rect(0, 24, 255, 46)'); out('rgb(255, 255, 255)');
  out('clr16(sA)'); out('cpy(msgId, sA)'); out('bsl16(sA, K4)'); out('add16(BANNERBASE, sA, sA)');
  out('txt16(8, 29, sA, LEN16)');
  out('rgb(10, 16, 28)'); out('rect(0, 48, 255, 64)'); out('rgb(255, 255, 255)');
  out('tmp8 = 12');
  out('clr16(sA)'); out('cpy(tmp8, sA)'); out('bsl16(sA, K4)'); out('add16(BANNERBASE, sA, sA)');
  out('txt16(8, 52, sA, LEN16)');
  lbl('no_banner');
  out('syn()');
  out('add(spin, 2, spin)');
  out('jmp(to:frame)');
  out('');

  // ---------------- subroutines ----------------
  out('; --- subroutines ---');
  lbl('check_props');
  out('hit = 0');
  mov16('PROPBASE','sA');
  out('cnt = 0');
  lbl('cp_loop');
  readU16('sA','sB','sF'); // prop x
  readU16('sA','sC','sF'); // prop z
  out('clr16(sD)');
  out('ret16(sA, sD)'); // rad at +4
  out('add16(sA, K4, sA)'); // next entry +8
  absDiff('qx','sB','sE','cp_x');
  out('lth16(sE, sD, flag)'); out('eql(flag, 0, to:cp_next)');
  absDiff('qz','sC','sE','cp_z');
  out('lth16(sE, sD, flag)'); out('eql(flag, 0, to:cp_next)');
  out('hit = 1');
  out('jmp(to:cp_done)');
  lbl('cp_next');
  out('inc(cnt)');
  out('lth(cnt, 16, to:cp_loop)');
  lbl('cp_done');
  out('pop()');
  out('');

  lbl('check_crates');
  out('hit = 0');
  mov16('CRATESTATE','sA');
  out('cnt = 0');
  lbl('ccr_loop');
  readU16('sA','sB','sF'); // x
  readU16('sA','sC','sF'); // z
  out('add16(sA, K4, sA)'); // skip velocities
  absDiff('qx','sB','sE','ccr_x');
  out('lth16(sE, COLL, flag)'); out('eql(flag, 0, to:ccr_next)');
  absDiff('qz','sC','sE','ccr_z');
  out('lth16(sE, COLL, flag)'); out('eql(flag, 0, to:ccr_next)');
  out('hit = 1');
  out('jmp(to:ccr_done)');
  lbl('ccr_next');
  out('inc(cnt)');
  out('lth(cnt, 2, to:ccr_loop)');
  lbl('ccr_done');
  out('pop()');
  out('');

  lbl('ground_height');
  out('; input: qx,qz biased Q8.8 inside the 13x13 grid; output: groundH Q8.8');
  out('; scratch: sA..sF, cflag (qx,qz preserved)');
  out('sub16(qx, GRIDMIN, cflag)');
  out('mod16(cflag, 256u16, sA)'); // fracX
  out('bsr16(cflag, K8)'); // col
  out('sub16(qz, GRIDMIN, sC)');
  out('mod16(sC, 256u16, sB)'); // fracZ
  out('bsr16(sC, K8)'); // row
  out('mlt16(sC, K13, sC)');
  out('add16(sC, cflag, sC)');
  out('add16(HTBASE, sC, cflag)'); // table pointer
  out('clr16(sC)'); out('ret16(cflag, sC)'); // h00
  out('inc16(cflag)');
  out('clr16(sD)'); out('ret16(cflag, sD)'); // h10
  out('add16(cflag, K12, cflag)');
  out('clr16(sE)'); out('ret16(cflag, sE)'); // h01
  out('inc16(cflag)');
  out('clr16(sF)'); out('ret16(cflag, sF)'); // h11
  emitLerp('sC','sD','sA','sC');
  emitLerp('sE','sF','sA','sE');
  emitLerp('sC','sE','sB','groundH');
  out('bsl16(groundH, 1)');
  out('pop()');
  out('');

  lbl('reset_state');
  out('; copy mutable enemy/crate state from INIT to STATE (52 bytes)');
  mov16('INITBASE','sA');
  mov16('STATEBASE','sB');
  out('cnt = 0');
  lbl('reset_copy');
  out('ret16(sA, tmp8)');
  out('put16(tmp8, sB)');
  out('inc16(sA)'); out('inc16(sB)');
  out('inc(cnt)');
  out('lth(cnt, 52, to:reset_copy)');
  out('pop()');
  out('');

  lbl('add_score');
  out('; input: sgn = points to add (0..255); updates scoreH/T/O decimal digits');
  lbl('score_loop');
  out('eql(sgn, 0, to:score_done)');
  out('dec(sgn)');
  out('inc(scoreO)');
  out('lth(scoreO, 10, to:score_loop)');
  out('scoreO = 0');
  out('inc(scoreT)');
  out('lth(scoreT, 10, to:score_loop)');
  out('scoreT = 0');
  out('inc(scoreH)');
  out('lth(scoreH, 10, to:score_loop)');
  out('scoreH = 0');
  out('jmp(to:score_loop)');
  lbl('score_done');
  out('pop()');
  out('');

  lbl('play_sfx');
  out('; input: sfxReq = 1..11; reads a 16-byte 4-note record from SFXBASE');
  out('; scratch: sA and the SNDC argument bytes sgn/hit/tmp8/flag');
  out('clr16(sA)');
  out('cpy(sfxReq, sA)');
  out('bsl16(sA, K4)');
  out('add16(SFXBASE, sA, sA)');
  for(let i=0;i<4;i++){
    out('ret16(sA, sgn)'); out('inc16(sA)');
    out('ret16(sA, hit)'); out('inc16(sA)');
    out('ret16(sA, tmp8)'); out('inc16(sA)');
    out('ret16(sA, flag)'); out('inc16(sA)');
    out('sndc(sgn, hit, tmp8, flag)');
  }
  out('sfxReq = 0');
  out('pop()');
  out('');
  out('ext()');
  out('bmp(1, 8, ' + L.data.join(', ') + ')');
  return lines.join('\n') + '\n';
}

// ---------------- bootstrap address convergence ----------------
let base=9000, res, source, layout;
for(let i=0;i<20;i++){
  layout=buildLayout(base);
  source=makeSource(layout);
  try {
    res=await assembleBscript(source);
  } catch(e) {
    fs.writeFileSync('C:/Users/robin/AppData/Local/Temp/opencode/arena-m5-fail.bs', source, 'utf8');
    console.error('compile failed:', e.message);
    process.exit(1);
  }
  const measured=res.bytes.length-layout.data.length;
  if(measured===base) break;
  base=measured;
}
if(base !== res.bytes.length - layout.data.length) throw new Error('base did not converge');
if(res.bytes.length > RAM_ROWS * 32) throw new Error('program does not fit in ramh16(' + RAM_ROWS + ')');
fs.writeFileSync(OUT, source, 'utf8');
console.log(JSON.stringify({
  base, programBytes: res.bytes.length, payloadBytes: layout.data.length,
  ramBytes: RAM_ROWS*32,
  meshes: encoded.map(m=>({name:m.name, v:m.enc.vcount, t:m.enc.tcount, bytes:m.enc.vb.length+m.enc.tb.length})),
  props: props.length, coins: coins.length, enemies: enemies.length, crates: crates.length,
  layout: layout.offsets,
}));

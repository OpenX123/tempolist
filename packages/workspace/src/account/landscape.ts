// 同一幅纸面插画按固定种子生成。只让云和飞鸟独立移动，切换表单时保留原画面。
function landscape(){
 let seed=61
 const rnd=()=>((seed=seed*16807%2147483647)/2147483647)
 const int=Math.round
 const scatter=(n:number,fn:(i:number)=>string)=>Array.from({length:n},(_,i)=>fn(i)).join('')
 const brush=(x:number,y:number,r:number,a:number,fill:string)=>`<ellipse cx="${x}" cy="${y}" rx="${r}" ry="${int(r*.33)}" transform="rotate(${a} ${x} ${y})" fill="${fill}"/>`
 const foliage=(x:number,y:number,w:number,h:number,n:number)=>scatter(n,()=>{
  const a=rnd()*6.28,k=Math.sqrt(rnd()),px=int(x+w*k*Math.cos(a)),py=int(y+h*k*Math.sin(a))
  return brush(px,py,8+int(rnd()*10),int(-48+rnd()*82),['#175444','#31835b','#157557','#489967','#74b878','#91c471'][Math.min(5,Math.max(0,Math.floor((y-py)/h*2+rnd()*3+1.3)))])
 })
 const grass=(y:number,n:number,c:string,s:number)=>`<g stroke="${c}" stroke-width="1.8" fill="none" stroke-linecap="round">${scatter(n,()=>{
  const x=int(rnd()*720-20),yy=int(y+rnd()*158-x*.1),h=int(3+s*rnd())
  return `<path d="M${x} ${yy}l-3 -${h}m3 ${h}l5 -${int(h*.76)}"/>`
 })}</g>`
 const pines=(x:number,y:number,n:number,size:number)=>scatter(n,i=>`<path d="M-1 0v-17Q-11-11-8-33Q-6-53 0-64Q6-58 8-31Q10-12 1-16V0Z" transform="translate(${x+i*size*16} ${y-int(rnd()*9)}) scale(${(size*(.6+rnd()*.65)).toFixed(2)})" fill="#285f4e"/>`)
 const sprig=(x:number,y:number,scale:number,angle:number)=>`<g transform="translate(${x} ${y}) rotate(${angle}) scale(${scale})" fill="#123e37"><path d="M0 0Q7-46-14-122Q2-89 4-58Q7-27 3 0Z"/>${scatter(5,i=>`<path d="M0 -${i*18+18}q-29-6-31-34q31 6 31 34M1 -${i*18+10}q25-3 30-31Q9 -${i*18+42} 1 -${i*18+10}"/>`)}</g>`
 return `<svg class="sprout-world" aria-hidden="true" viewBox="0 0 680 840" preserveAspectRatio="xMidYMid slice">
 <rect width="680" height="840" fill="var(--sky)"/>
 <circle cx="204" cy="255" r="67" fill="var(--daylight)"/>
 <g class="breeze" fill="var(--clouds)">
 <path d="M-35 196q26-17 58-11 22-38 69-26 26-46 73-29 26 8 35 35 47-8 76 31Z"/>
 <path d="M275 313q16-19 44-17 17-33 52-18 16 6 22 22 22-7 52 13Z"/>
 </g>
 <g class="fly" fill="none" stroke="var(--bird)" stroke-width="2.6" stroke-linecap="round">
 <path d="M260 211q9-3 17 5 4-12 16-14M202 267q10-4 20 4 4-12 15-14M257 251q7-3 11 1 3-7 9-8"/>
 </g>
 <g class="pasture">
 <path d="M0 416q52 5 140-28t152 8Q485 327 680 346v354H0Z" fill="#c8dcb5"/>
 <path d="M0 438q181-56 337-14 174 41 343-21v243H0Z" fill="#accb9b"/>
 <path d="M0 502q84-61 258-46 110-45 177-35 90 12 245-52v260H0Z" fill="#75b18a"/>
 <path d="M0 508Q167 425 368 474T680 452v220H0Z" fill="#559a75"/>
 ${pines(63,467,4,.64)}${pines(231,474,5,.43)}${pines(365,443,5,.32)}
 <g transform="translate(131 432)" stroke="#284439" stroke-width="1.6" stroke-linejoin="round">
 <path fill="#fffcdf" d="M0 15 17 0h41l17 15v27H0Z"/><path fill="#25443c" d="M-4 16 16-3h48l16 19H32L16 2 2 16Z"/>
 <path d="M32 16v25M13 42V26h7v16" fill="#25443c"/><path d="M43 24v9m13-9v9m10-9v9" stroke-width="4"/>
 </g>
 <path d="M0 464q100-10 222 8t238-8q65-15 220-17v260H0Z" fill="#a8cf80"/>
 <path d="M0 511q136-18 310 16 190-60 370-38v256H0Z" fill="#83bb70"/>
 <path d="M153 472C125 483 296 470 246 494S15 494 52 527s211 15 232 58l-100 20c-12-37-244-34-189-92 41-27 318-21 181-33q-37-4-23-8" fill="#f6e8b5"/>
 <path d="M0 604Q239 624 422 554T680 493V840H0Z" fill="#39986d"/>
 <path d="M0 577Q135 531 333 593T680 656V840H0Z" fill="#60ad68"/>
 <path d="M0 683Q160 636 310 586Q502 521 680 548V840H0Z" fill="#28845b"/>
 ${grass(664,120,'#78b978',8)}
 <path d="M627 563Q391 630 219 616L380 587 538 546Z" fill="#14503e" opacity=".7"/>
 <path fill="#182e29" d="M511 579q25-22 30-56c12-89-1-133-30-198q-12-24-58-58l-35-7-50-45 57 33 52 6 40 31-21-109 21 16q6 68 37 115l11 23 9-57 16-43 17-9-10 53-7 54 51-86 39-22v17q-85 89-94 170-8 104 32 147l34 14q-49-6-81 10Z"/>
 <path d="M573 530Q550 416 568 370M551 466q7-83-15-121m50 183 16 29" fill="none" stroke="#4a6650" stroke-width="3" stroke-linecap="round"/>
 <path d="M466 248q-93 43-117-22-60-9-34-65-6-36 39-49 13-62 76-51 58-80 151-32 50-30 110-12v267q-33 32-78-9-53 22-83-14Z" fill="#277b52"/>
 ${foliage(427,167,112,94,137)+foliage(523,101,105,97,110)+foliage(636,117,140,145,165)+foliage(360,206,55,48,32)}
 <path d="M431 250C397 326 336 297 302 356" stroke="#2e5d3c" stroke-width="2" fill="none"/>
 ${scatter(8,i=>brush(317+i*13,Math.round(336-i*7+Math.sin(i)*5),11,(i%2?-57:10),'#245437'))}
 <g transform="translate(407 553)" stroke-linecap="round" stroke-linejoin="round">
 <path d="M-96 46Q4-4 92 21L76 28-51 49Z" fill="#143c31"/>
 <path d="M-57-15q-6-34-20-20l-39 63 26 8 28-30 26 29 74-5-15-42Z" fill="#121e1c"/>
 <path d="M-109 15l-17 17 15 8 17-18Z" fill="#f8ecca"/>
 <path d="m-120 25-26 3q-12 5 0 12l34 5 6-9Z" fill="#151e1b"/>
 <path d="M-151 38l37 6" stroke="#f9f4da" stroke-width="3"/>
 <path d="M30-85q22 1 29 39l7 49q-38 24-80-5l8-41Z" fill="#fff9e6" stroke="#17271f" stroke-width="3"/>
 <path d="M8-92 5-75 21-67 29-86l-7-16Z" fill="#edba81" stroke="#16231e" stroke-width="2.5"/>
 <path d="M-7-126q-5 17-13 23l7 4q0 17 17 10l18-12 3-27Z" fill="#fac88c" stroke="#16231e" stroke-width="2.8"/>
 <path d="M-10-116q-14-6-1-18 13-16 37 0 26-9 39 3-19-1-19 16t-28 23l0-13q-1-9-8-3l-6 1-2-16Z" fill="#121e1c"/>
 <circle cx="-7" cy="-110" r="1.9"/>
 <path d="m-71-71 20 4 19-6 14 34-19 7-21-4Z" fill="#f9c956" stroke="#171e1a" stroke-width="2.8"/><path d="M-51-67l13 34" stroke="#171e1a" stroke-width="2"/>
 <path d="M13-61-8-33l-28-17-6 10 33 27c17 7 28-6 41-26" fill="#fffaed" stroke="#1b2820" stroke-width="2.8"/>
 <path d="M-36-50q-22-14-14 1l10 9Z" fill="#f3b984" stroke="#171e1a" stroke-width="2"/>
 <path d="m37 0-40-4-45-19q-16-4-24 17l-16 49 18 3 22-38 39 26q49 12 62-9Z" fill="#1b2726"/>
 <path d="m-62 2-15 35m45-25 33 16" stroke="#687762" stroke-width="2.4"/>
 <path d="M-89 40l-9 7-20 1q-12 5 1 11h40l7-16" fill="#151e1b"/><path d="M-119 57h40" stroke="#f9f4da" stroke-width="3"/>
 </g>
 <path d="M-50 720Q136 629 355 704T700 689V860H0Z" fill="#1b674e"/>
 ${grass(759,74,'#47976c',17)}
 ${scatter(19,i=>sprig(i*45-45,int(845-rnd()*24),.7+rnd(),int(rnd()*54-27)))}
 ${scatter(34,i=>{const x=int(rnd()*684),y=int(650+rnd()*141);return `<g transform="translate(${x} ${y})"><path d="M0 0q10 21 5 39" fill="none" stroke="#133b31" stroke-width="1.8"/><path d="M-5 0q-8-9 2-7 4-10 8 1 11 0 3 7 2 8-7 5-11 4-6-6" fill="${i%3?'#fff9e4':'#f3bd4c'}"/><circle r="2" fill="#e2a630"/></g>`})}
 </g></svg>`
}
export const worldHTML=landscape()

import type { ReactNode } from 'react';
import { useEffect, useId, useRef } from 'react';
import { getMotionLevel } from '@/motion/level';
import { MotionSurface } from '@/motion/MotionSurface';
import { SportsIcon } from '@/components/roster/SportsPresentation';
import { useDialog } from '@/components/useDialog';
import { GameDayMasthead } from '@/design/GameDayMasthead';
import { GdPage } from '@/design/GdPage';
import { useStore } from '@/state/store';
import { viewerTeamCode } from '@/state/selectors';
import type { DecisionRow, DecisionSort } from './decision-view';
import './decisions.css';
import '@/design/gameday.css';
import '@/design/gameday-blocks.css';
import './decisions-gameday.css';
/**
 * The page shell for every decision screen (free agency, trade, the draft
 * rooms): the gameday system's light page in the team's colours. The screens
 * keep their own markup inside; decisions-gameday.css restyles it.
 */
export function DecisionFrame({children,kind,code,focused=false}:{children:ReactNode;focused?:boolean;kind:'draft'|'market'|'trade';code?:string|null}) {
 const mine=useStore(s=>viewerTeamCode(s));
 return <GdPage code={code||mine||''} className={'decision-gd decision-workspace decision-'+kind} data-team={code??''} data-focused={focused}>{children}</GdPage>;
}
/** The screen's masthead: the team, its stadium, what the screen is and where it stands. */
export function DecisionHeading({code,title,subtitle,children}:{code?:string|null;title:string;subtitle:string;children?:ReactNode}) {
 const mine=useStore(s=>viewerTeamCode(s));
 return <GameDayMasthead code={code||mine||''} title={title} sub={subtitle} actions={children}/>;
}
export function DecisionSortControl({value,onChange,ratingLabel='Rating',scouted=false}:{value:DecisionSort;onChange:(value:DecisionSort)=>void;ratingLabel?:string;scouted?:boolean}) {
 return <label className="decision-sort">Sort board <select value={value} onChange={e=>onChange(e.target.value as DecisionSort)}><option value="board">Board order</option><option value="name">Name A–Z</option><option value="rating">{ratingLabel} — highest</option><option value="age">Age — youngest</option>{scouted&&<option value="scouted">Scouted projections</option>}</select></label>;
}
export function CompareToggle({row,selected,onToggle}:{row:DecisionRow;selected:readonly string[];onToggle:(id:string)=>void}) {
 const on=selected.includes(row.id);
 return <button type="button" className="decision-compare-toggle" aria-label={`${on?'Remove from comparison':'Compare'} ${row.name}`} aria-pressed={on} disabled={!on&&selected.length>=2} onClick={()=>onToggle(row.id)}>{on?'Comparing':'Compare'}</button>;
}
export function DecisionComparison({rows,ids,onClear,title='Player comparison',empty='Choose up to two players to compare their public ratings, age and scouting information.'}:{rows:readonly DecisionRow[];ids:readonly string[];onClear:()=>void;title?:string;empty?:string}) {
 const chosen=ids.map(id=>rows.find(p=>p.id===id)).filter((p):p is DecisionRow=>!!p);
 // the Clear button goes away when pressed; without this a keyboard user is sent back to the top of the page
 const heading=useRef<HTMLHeadingElement>(null);
 const clear=()=>{heading.current?.focus({preventScroll:true});onClear();};
 // `decision-tray`: where the panel sits under the board (one column), a comparison in progress stays along the bottom of the screen
 return <MotionSurface className={'decision-context'+(chosen.length?' decision-tray':'')}><div className="decision-section-title"><h2 ref={heading} tabIndex={-1}><SportsIcon name="roster"/>{title}</h2>{ids.length>0&&<button type="button" className="btnlink" onClick={clear}>Clear comparison</button>}</div>{chosen.length===0?<p className="decision-muted">{empty}</p>:<div className="decision-comparison">{chosen.map(p=><article key={p.id} data-player-id={p.id}><h3>{p.name}</h3><p>{p.position}{p.age>0?` · Age ${p.age}`:''}</p><strong>{p.rating} <small>{p.ratingLabel}</small></strong>{p.context&&<p>{p.context}</p>}</article>)}</div>}</MotionSurface>;
}
export function ConfirmDecision({title,children,onCancel,onConfirm,disabled=false}:{title:string;children:ReactNode;onCancel:()=>void;onConfirm:()=>void;disabled?:boolean}) {
 const ref=useDialog(onCancel);const id=useId();
 return <div className="modal-scrim" onClick={onCancel}><div ref={ref} className="modal-card decision-confirm" role="dialog" aria-modal="true" aria-labelledby={id} onClick={e=>e.stopPropagation()}><div className="modal-head"><h2 id={id}>{title}</h2></div><div className="modal-body">{children}</div><div className="modal-foot"><button type="button" onClick={onCancel}>Cancel</button><button type="button" className="btn-primary" disabled={disabled} onClick={onConfirm}>Confirm pick</button></div></div></div>;
}
export function toggleComparison(ids:readonly string[],id:string):string[] {
 return ids.includes(id)?ids.filter(x=>x!==id):ids.length<2?[...ids,id]:[...ids];
}

/** Keep a rejected action visible even when its form is below a mobile board. */
export function DecisionError({message}:{message:string|null}) {
 const ref=useRef<HTMLDivElement>(null);
 useEffect(()=>{if(message){ref.current?.focus({preventScroll:true});ref.current?.scrollIntoView({block:'center',behavior:getMotionLevel()==='off'?'auto':'smooth'});}},[message]);
 return message?<div ref={ref} className="notice bad" role="status" tabIndex={-1}>{message}</div>:null;
}

export function FocusedOfferPanel({title,children}:{title:string;children:ReactNode}) {
 const ref=useRef<HTMLElement>(null);
 useEffect(()=>{const previous=document.activeElement as HTMLElement|null;ref.current?.scrollIntoView({block:'nearest',behavior:getMotionLevel()==='off'?'auto':'smooth'});ref.current?.querySelector<HTMLInputElement>('input')?.focus({preventScroll:true});return()=>{if(previous?.isConnected)previous.focus({preventScroll:true});};},[]);
 return <section ref={ref} className="decision-context" aria-label={`Offer to ${title}`}><h2>{title}</h2>{children}</section>;
}

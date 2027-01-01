import { normalizeRaceSetup, DEFAULT_RACE_SETUP, ACTION, ROLE, PROTOCOL_STATE, LINE_FOLLOW_MODE, TRACK_LANE } from './race-plan.js';
import { LineManager } from './line-manager.js';
import { TenkaiPredictor } from './tenkai-predictor.js';
import { KeirinProtocolController } from './keirin-protocol-controller.js';
import { ScenarioPhaseManager } from './scenario-phase-manager.js';
import { RaceAI } from './race-ai.js';
import { pathFactor } from './track.js';
import { RaceRecorder, buildStory } from './race-story.js';

// RACE_MODE.AUTONOMOUS: every rider decides from its own sensors, profile and line role.
// RACE_MODE.TEACHER: the fixed CR-0013 teaching script (kept for reference only).
export const RACE_MODE=Object.freeze({AUTONOMOUS:'AUTONOMOUS',TEACHER:'TEACHER'});

const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const PACE_FLOOR=9;
const PACER_STATE=Object.freeze({LEADING:'LEADING',EXITING:'EXITING',EXITED:'EXITED'});
const CAR_STYLES=Object.freeze({
1:{background:'#ffffff',text:'#111111'},2:{background:'#222222',text:'#ffffff'},3:{background:'#e60012',text:'#ffffff'},
4:{background:'#0068b7',text:'#ffffff'},5:{background:'#ffd400',text:'#111111'},6:{background:'#00a651',text:'#ffffff'},
7:{background:'#f08300',text:'#111111'},8:{background:'#ff69b4',text:'#111111'},9:{background:'#7f3fbf',text:'#ffffff'}});

// バンクの周長ごとの設定。レースは最後の2周を走らせる (赤板=残り2周の手前 / 打鐘=残り1周半 / 最終周 / バック)
const bankProfile=L=>Object.freeze({TRACK_LENGTH:L,RACE_DISTANCE:2*L,FORMATION_SPEED:10.5,Bell:1.5*L,FinalLap:L,FinalBack:L/2,Finish:0});
export const RACE_PROFILES=Object.freeze({
 PROFILE_400:bankProfile(400),
 PROFILE_333:bankProfile(333),
 PROFILE_500:bankProfile(500)
});

class RaceClock{
 constructor(config){this.config=config;this.reset();}
 reset(){this.owner='PACER';this.referenceDistance=0;this.remainingDistance=this.config.RACE_DISTANCE;this.currentLap=2;this.firedEventSequence=[];this.events={Bell:false,FinalLap:false,FinalBack:false,Finish:false};}
 update(pacerDistance,leaderDistance,engine){
  if(engine.pacer.state===PACER_STATE.EXITED)this.owner='LEADER';
  const candidate=this.owner==='PACER'?pacerDistance:leaderDistance;
  this.referenceDistance=Math.max(this.referenceDistance,candidate);
  this.remainingDistance=Math.max(0,this.config.RACE_DISTANCE-this.referenceDistance);
  this.currentLap=this.remainingDistance>this.config.TRACK_LENGTH?2:1;
  const out=[];
  for(const [name,threshold] of [['Bell',this.config.Bell],['FinalLap',this.config.FinalLap],['FinalBack',this.config.FinalBack],['Finish',0]]){
   if(!this.events[name]&&this.remainingDistance<=threshold){this.events[name]=true;this.firedEventSequence.push(name);out.push(name);}
  }
  return out;
 }
}

export class PhysicsEngine{
 constructor(setup=DEFAULT_RACE_SETUP){
  this.timeScale=1;this.onBellCallback=null;this.onFinishCallback=null;
  this.fixedStep=1/120;this.accumulator=0;
  this.tenkaiPredictor=new TenkaiPredictor();
  this.keirinProtocol=new KeirinProtocolController();
  this.scenarioPhaseManager=new ScenarioPhaseManager();
  this.raceAI=new RaceAI();
  this.recorder=new RaceRecorder();
  this.applyRaceSetup(setup);
 }

 applyRaceSetup(setup){
  this.setup=normalizeRaceSetup(setup);
  this.mode=setup?.mode===RACE_MODE.TEACHER?RACE_MODE.TEACHER:RACE_MODE.AUTONOMOUS;
  // 車間 (m)。実際の競輪は前の車輪にほぼ付いて走るので、自律モードは詰めた隊列にする。
  // min: 同じ走路でこれ以上は近づけない / follow: 追走するときの車間 / cutIn: 前に割り込める差 / start: スタート時の間隔
  // 自律モードの車間は実際に近い値 (自転車の長さ約1.75m + すき間)。画面では見やすいように広げて描く (ui.js)。
  // unit = 「1台分の車間」の倍率。AIや物理の「前後に何台分」という判断は、すべてこの倍率で伸び縮みする
  const T=globalThis.KF_TUNE??{};
  // 実際の追走は前の後輪に前輪がほぼ付く (すき間20〜40cm)。自転車の長さ約1.75m なので、車輪の中心どうしで約2.1m
  const follow=T.spf??2.15;
  this.spacing=this.mode===RACE_MODE.TEACHER?{min:13.5,follow:17,cutIn:9,start:17}:{min:T.spm??1.8,follow,cutIn:T.spc??1.6,start:T.sps??2.4};
  // AIの「何台分」という判断の物差しは、車間を詰める前の値 (2.6m) のまま (仕掛けや捲りの判断の調整を崩さない)
  this.unit=this.mode===RACE_MODE.TEACHER?1:2.6/7.8;
  this.setup.mode=this.mode;
  this.profile=RACE_PROFILES[this.setup.trackProfile]??RACE_PROFILES.PROFILE_400;
  // 400バンクを基準にした距離の倍率。AIや展開の文章は「400バンクに直した残り距離」で判断する
  this.lapScale=this.profile.TRACK_LENGTH/400;
  // 計算の時計を実際の時計に直す倍率 (realSpeed・realTime)。S級を1として、A級・チャレンジ・ガールズは少し遅い
  const CLS={S:1,A:.97,C:.95,L:.93},fam=this.setup.rules?.girls?'L':this.setup.rules?.family;
  this.clockScale=(T.vs??.87)*(CLS[fam]??1);
  this.totalDistance=this.profile.RACE_DISTANCE;
  this.lineManager=new LineManager(this.setup);
  this.raceClock=new RaceClock(this.profile);
  this.prediction=this.tenkaiPredictor.predict(this.setup,this.lineManager);
  this._buildRiders();
  this.reset();
 }

 _buildRiders(){
  const ordered=[];
  for(const line of this.lineManager.linesArray())ordered.push(...line.members);
  // Solo riders take their place in the formation order when it is given, otherwise go to the back.
  const formation=(this.setup.formation??[]).flat();
  if(formation.length){ordered.length=0;for(const n of formation)if(this.setup.riders[n]&&!ordered.includes(n))ordered.push(n);}
  for(const number of Object.keys(this.setup.riders).map(Number).sort((a,b)=>a-b))if(!ordered.includes(number))ordered.push(number);

  this.riders=ordered.map((number,index)=>{
   const ctx=this.lineManager.context(number);
   const profile=this.setup.riders[number];
   return {number,globalIndex:index,style:CAR_STYLES[number],profile,mindset:profile.mindset,soloMindset:profile.soloMindset,
    lineId:ctx.lineId,role:ctx.role,linePosition:ctx.linePosition,leaderNumber:ctx.leaderNumber,frontLineMate:ctx.frontLineMate,rearLineMate:ctx.rearLineMate,
    initialDistance:-14-index*this.spacing.start,distance:-14-index*this.spacing.start,speed:this._startSpeed(),acceleration:0,laneOffset:-18,action:ACTION.FORMATION,
    followTargetNumber:null,energy:1,finished:false,finishTime:null,history:[]};
  });
 }

 reset(setup=null){
  if(setup){this.applyRaceSetup(setup);return;}
  this.isStarted=false;this.elapsedTime=0;this.accumulator=0;this.ranking=[];this.raceEvents=[];this.decisionLogs=[];this.bellRung=false;this.establishedFrontLineId=null;this.settlingLineId=null;this.raceClock.reset();
  this.pacer={distance:0,speed:this._startSpeed(),state:PACER_STATE.LEADING,laneOffset:-18,exitProgress:0};
  for(const r of this.riders){r.distance=r.initialDistance;r.speed=this._startSpeed();r.acceleration=0;r.laneOffset=-18;r.action=ACTION.FORMATION;r.followTargetNumber=null;r.energy=1;r.finished=false;r.finishTime=null;r.coastDistance=0;r.boxedBy=null;r.boxedFor=0;r.history=[];r.raceIntent=null;r.laneMotion=null;r.laneVelocity=0;r.visualAngleOffset=0;r.lastDecisionAction=null;r.lastDecisionLogTime=null;}
  this.keirinProtocol.initialize(this,this.prediction);
  this.raceAI.reset();
  this.recorder.reset();
  if(this.mode===RACE_MODE.TEACHER)this.scenarioPhaseManager.initialize(this);
  else this.emitDecision({category:'RACE',message:'自律モード: 各選手が能力・脚の残り・ライン内の役割から判断します'});
 }

 start(){if(this.riders.every(r=>r.finished))this.reset();this.isStarted=true;}
 pause(){this.isStarted=false;}
 setSpeedScale(v){this.timeScale=clamp(Number(v)||1,.5,3);}
 onBell(cb){this.onBellCallback=cb;}
 onFinish(cb){this.onFinishCallback=cb;}
 rider(n){return this.riders.find(r=>r.number===n)??null;}
 emitRaceEvent(type,data={}){this.raceEvents.push({time:this.elapsedTime,remaining:this.raceClock.remainingDistance,type,...data});}
 emitDecision(entry={}){
  const item={
   id:this.decisionLogs.length+1,
   time:this.elapsedTime,
   remaining:this.raceClock.remainingDistance,
   rem400:this.raceClock.remainingDistance/(this.lapScale??1),
   riderNumber:entry.riderNumber??null,
   category:entry.category??'AI_DECISION',
   action:entry.action??null,
   protocolState:entry.protocolState??this.keirinProtocol?.state??null,
   message:entry.message??''
  };
  const previous=this.decisionLogs[this.decisionLogs.length-1];
  if(previous&&previous.riderNumber===item.riderNumber&&previous.category===item.category&&previous.message===item.message&&Math.abs(previous.time-item.time)<.35)return;
  this.decisionLogs.push(item);
  if(this.decisionLogs.length>160)this.decisionLogs.shift();
 }
 getPrediction(){return structuredClone(this.prediction);}

 findNearestAhead(rider){
  return [...this.riders].filter(r=>!r.finished&&r.number!==rider.number&&r.distance>rider.distance)
   .sort((a,b)=>(a.distance-rider.distance)-(b.distance-rider.distance))[0]??null;
 }
 findNearestBehind(rider){
  return [...this.riders].filter(r=>!r.finished&&r.number!==rider.number&&r.distance<rider.distance)
   .sort((a,b)=>(rider.distance-a.distance)-(rider.distance-b.distance))[0]??null;
 }
 positionRank(rider){return [...this.riders].filter(r=>!r.finished).sort((a,b)=>b.distance-a.distance).findIndex(r=>r.number===rider.number)+1;}
 getRaceLeader(){return [...this.riders].filter(r=>!r.finished).sort((a,b)=>b.distance-a.distance)[0]??null;}
 hasClearedField(rider,clearance=6){
  const active=[...this.riders].filter(r=>!r.finished).sort((a,b)=>b.distance-a.distance);
  if(active[0]?.number!==rider.number)return false;
  const nearestOpponent=active.find(other=>other.number!==rider.number&&other.lineId!==rider.lineId);
  if(!nearestOpponent)return true;
  return rider.distance-nearestOpponent.distance>=clearance;
 }
 detectEstablishedFrontLine(){
  const leader=this.getRaceLeader();
  if(!leader?.lineId)return null;
  if(Math.abs(leader.laneOffset-TRACK_LANE.INNER)>3)return null;
  if(!this.hasClearedField(leader,5))return null;
  if(this.measureLineIntegrity(leader.lineId)<.55)return null;
  return leader.lineId;
 }
 findSettleTargetForLine(lineId){
  const myLeader=this.rider(this.lineManager.leaderNumber(lineId));
  if(!myLeader||myLeader.finished)return null;
  const candidates=this.lineManager.linesArray().filter(line=>line.id!==lineId).map(line=>{
   const members=line.members.map(n=>this.rider(n)).filter(r=>r&&!r.finished);
   if(!members.length)return null;
   const tail=[...members].sort((a,b)=>a.distance-b.distance)[0];
   return {tail,gap:tail.distance-myLeader.distance};
  }).filter(item=>item&&item.gap>6*this.unit).sort((a,b)=>a.gap-b.gap);
  return candidates[0]?.tail??null;
 }
 getLineFollowMode(rider){
  if([ACTION.ATTACK,ACTION.LINE_ATTACK,ACTION.CONTEST,ACTION.FULL_CONTEST,ACTION.BLOCK,ACTION.SWITCH_TO_SELF_POWER,ACTION.FINAL_SPRINT].includes(rider.action))return LINE_FOLLOW_MODE.FREE;
  const frontNumber=rider.frontLineMate;
  if(!frontNumber)return LINE_FOLLOW_MODE.FREE;
  const front=this.rider(frontNumber);
  if(!front||front.finished)return LINE_FOLLOW_MODE.FREE;
  const gap=front.distance-rider.distance;
  if(gap>28*this.unit||gap<=0)return LINE_FOLLOW_MODE.FREE;
  if(rider.lineId===this.settlingLineId||Math.abs(front.laneOffset-rider.laneOffset)>6)return LINE_FOLLOW_MODE.SETTLING;
  return LINE_FOLLOW_MODE.LOCKED_FOLLOW;
 }
 laneDensityAround(rider,lane){
  let score=0;
  for(const other of this.riders){if(other.number===rider.number||other.finished)continue;const longitudinal=Math.abs(other.distance-rider.distance),lateral=Math.abs(other.laneOffset-lane);if(longitudinal<28*this.unit&&lateral<9)score+=1-(longitudinal/(28*this.unit))*.55;}
  return score;
 }
 measureLineIntegrity(lineId){
  if(!lineId)return 0;
  const members=this.lineManager.members(lineId).map(n=>this.rider(n)).filter(Boolean);
  if(members.length<=1)return 1;
  let error=0,count=0;
  for(let i=1;i<members.length;i++){error+=Math.abs((members[i-1].distance-members[i].distance)-this.spacing.follow);count++;}
  return clamp(1-(error/Math.max(1,count))/(24*this.unit),0,1);
 }

 findNearestAttacker(rider){
  const candidates=this.riders.filter(other=>{
   if(other.finished||other.number===rider.number)return false;
   if(other.lineId&&rider.lineId&&other.lineId===rider.lineId)return false;
   return [ACTION.ATTACK,ACTION.LINE_ATTACK,ACTION.CONTEST,ACTION.FULL_CONTEST,ACTION.SWITCH_TO_SELF_POWER].includes(other.action);
  });
  const other=candidates.sort((a,b)=>Math.abs(a.distance-rider.distance)-Math.abs(b.distance-rider.distance))[0];
  if(!other)return null;
  return {rider:other,distanceGap:rider.distance-other.distance,outside:other.laneOffset>rider.laneOffset+5,closingSpeed:other.speed-rider.speed};
 }

 measureOutsidePressure(rider){
  let pressure=0;
  for(const other of this.riders){
   if(other.finished||other.number===rider.number||other.laneOffset<=rider.laneOffset+5)continue;
   const gap=rider.distance-other.distance;
   const U=this.unit;if(gap>-8*U&&gap<30*U)pressure+=clamp((30*U-gap)/(30*U),0,1)*clamp((other.speed-rider.speed+4)/8,0,1);
  }
  return clamp(pressure,0,1);
 }

 findIncomingThreat(rider){
  const threats=this.riders.filter(other=>{
   if(other.finished||other.number===rider.number)return false;
   if(other.lineId&&rider.lineId&&other.lineId===rider.lineId)return false;
   const distance=rider.distance-other.distance,closing=other.speed-rider.speed;
   return distance>-6*this.unit&&distance<34*this.unit&&closing>.8;
  }).map(other=>({rider:other,distance:rider.distance-other.distance,closingSpeed:other.speed-rider.speed}));
  return threats.sort((a,b)=>a.distance-b.distance)[0]??null;
 }

 chooseOvertakeLane(rider){
  const candidates=[];
  for(let lane=-18;lane<=42;lane+=10){const density=this.laneDensityAround(rider,lane),movement=Math.abs(lane-rider.laneOffset)/60;candidates.push({lane,score:density+movement*.35});}
  candidates.sort((a,b)=>a.score-b.score);
  return candidates[0]?.lane??rider.laneOffset;
 }

 scoreBestAttachTarget(rider){
  let best=null;
  for(const line of this.lineManager.linesArray()){
   const members=line.members.map(n=>this.rider(n)).filter(r=>r&&!r.finished);
   if(!members.length)continue;
   const leader=this.rider(line.leader),tail=members[members.length-1];
   const positionScore=1-clamp(this.positionRank(tail)/9,0,1),density=this.laneDensityAround(rider,tail.laneOffset),stability=this.measureLineIntegrity(line.id);
   const score=(leader?.energy??0)*.25+(leader?.speed??0)/30*.20+positionScore*.25+stability*.15-density*.15;
   if(!best||score>best.score)best={score,targetNumber:tail.number,laneOffset:tail.laneOffset};
  }
  return best;
 }

 followDesiredSpeed(rider,target,modeOverride=null){
  const gap=target.distance-rider.distance,desiredGap=rider.profile.idealGap??17,gapError=gap-desiredGap,relative=target.speed-rider.speed;
  const mode=modeOverride??this.getLineFollowMode(rider);
  let kp=.23,kd=.75,minAccel=-2.6,maxAccel=3;
  if(mode===LINE_FOLLOW_MODE.SETTLING){kp=.32;kd=.88;minAccel=-3;maxAccel=3.5;}
  else if(mode===LINE_FOLLOW_MODE.LOCKED_FOLLOW){kp=.38;kd=.94;minAccel=-3.2;maxAccel=3.8;}
  const acceleration=clamp(gapError*kp+relative*kd,minAccel,maxAccel);
  // 車間が詰まりすぎても、前の選手より急に大きく遅くはならない (実際は少し脚を緩めて車間を戻す。急ブレーキはしない)
  const floor=this.mode===RACE_MODE.TEACHER?0:Math.max(0,target.speed-(globalThis.KF_TUNE?.ffl??2.2));
  return clamp(Math.max(rider.speed+acceleration,Math.min(floor,rider.speed)),0,rider.profile.topSpeed+2.5);
 }

 _canPacerExit(){
  if(this.mode===RACE_MODE.TEACHER)return this.scenarioPhaseManager?.canPacerExit(this) ?? false;
  // Autonomous: the pacer leaves once a pacer-cut attacker has actually reached
  // the front line, or at the latest before the bell (safety fallback).
  return this.raceAI.pacerCanExit(this);
 }
 _updatePacer(dt){
  if(this.pacer.state===PACER_STATE.EXITED)return;
  // 誘導員は赤板から少しずつペースを上げる (周回中の約38km/hから、退避する頃には約45km/hへ)
  if(this.pacer.state===PACER_STATE.LEADING&&this.mode!==RACE_MODE.TEACHER){
   const T=globalThis.KF_TUNE??{},r4=this.raceClock.remainingDistance/(this.lapScale??1),to=this.profile.TRACK_LENGTH>=450?450:640;
   const k=clamp((800-r4)/(800-to),0,1),v0=this._startSpeed(),want=v0+((T.pv??14)-v0)*k;
   this.pacer.speed+=clamp(want-this.pacer.speed,-.6*dt,.6*dt);
  }
  this.pacer.distance+=this.pacer.speed*dt;

  if(this.pacer.state===PACER_STATE.LEADING&&this._canPacerExit()){
   this.pacer.state=PACER_STATE.EXITING;
   this.emitRaceEvent('PACER_EXIT_START',{attacker:this.keirinProtocol.pacerCutLeaderNumber,defender:this.keirinProtocol.frontLeaderNumber});
   this.emitDecision({category:'PACER',message:'誘導切り攻防が成立したため誘導員が退避開始'});
  }

  if(this.pacer.state===PACER_STATE.EXITING){
   this.pacer.exitProgress=Math.min(1,this.pacer.exitProgress+.85*dt);
   const e=this.pacer.exitProgress*this.pacer.exitProgress*(3-2*this.pacer.exitProgress);
   this.pacer.laneOffset=-18-72*e;
   if(this.pacer.exitProgress>=1){
    this.pacer.state=PACER_STATE.EXITED;
    this.emitRaceEvent('PACER_EXIT_COMPLETE',{});
    this.emitDecision({category:'PACER',message:'誘導員の退避完了。先頭選手基準へ移行'});
   }
  }
 }
 _applyEnergy(rider,plan,dt){
  // 自律モードでは、脚の減りは「実際に出ている速さ(+加速の余裕)」で決める。
  // 前を塞がれて進めないのに、出そうとしている速さの分まで脚を減らすことはない
  const effort=this.mode!==RACE_MODE.TEACHER?Math.min(plan.targetSpeed,rider.speed+(globalThis.KF_TUNE?.eh??2)):plan.targetSpeed;
  // 脚の減り: 一定のペースより速いぶんだけ減る。赤板〜打鐘のペースを実際の速さ (50〜58km/h) にしたので、
  //   そこで減りすぎないよう「減り始める速さ」と「減り方の幅」を、以前の減り方 (中盤と最後のもがきの比) に合わせてある
  const T0=globalThis.KF_TUNE??{},Fe=this.mode===RACE_MODE.TEACHER?this.profile.FORMATION_SPEED:(T0.fe??12),Dd=this.mode===RACE_MODE.TEACHER?this.profile.FORMATION_SPEED:(T0.dd??9);
  const demand=Math.max(0,effort-Fe)/Dd;
  let factor=1;
  if([ACTION.ATTACK,ACTION.LINE_ATTACK,ACTION.CONTEST,ACTION.FULL_CONTEST,ACTION.DEFEND,ACTION.SWITCH_TO_SELF_POWER].includes(plan.action))factor=1.55;
  if(plan.action===ACTION.BLOCK)factor=1.30;
  if(Number.isFinite(plan.effortFactor))factor=plan.effortFactor; // AIが「一定のペースで踏んでいるだけ」と伝えたとき
  if(this.mode!==RACE_MODE.TEACHER){
   // 自律モード: 脚の減り方は「何をしているか(行動の名前)」ではなく、実際の速度と加速で決める。
   // 同じ速度で走れば先頭も番手も同じだけ踏んでいて、差は風よけ(下の draft)だけ。
   const T=globalThis.KF_TUNE??{};
   factor=1+(T.acc??.35)*clamp((rider.acceleration??0)/3,0,1.5);
   // ブロック(外へ張って牽制)は体ごと相手にぶつけにいく動き。そのぶん脚を使う
   if(plan.action===ACTION.BLOCK)factor*=1+(T.bce??0);
   // 並走の踏み合い: 別のラインの選手と横に並んで競っているあいだは、どちらも余計に脚を使う
   // 先頭で外から並ばれて合わせて踏んでいる側 (内で張る先行) は、風も受けながら踏むので、さらに脚を使う
   if((T.sbcL??0)>0&&[ACTION.ATTACK,ACTION.DEFEND,ACTION.CONTROL_PACE].includes(plan.action)&&this.riders.some(o=>o!==rider&&!o.finished&&(!o.lineId||o.lineId!==rider.lineId)&&o.distance<=rider.distance&&rider.distance-o.distance<1.5&&o.laneOffset>rider.laneOffset+6&&o.laneOffset-rider.laneOffset<26&&[ACTION.ATTACK,ACTION.FULL_CONTEST].includes(o.action)))factor*=1+T.sbcL;
   if((T.sbc??0)>0&&[ACTION.ATTACK,ACTION.DEFEND,ACTION.FULL_CONTEST,ACTION.CONTROL_PACE].includes(plan.action)&&this.riders.some(o=>o!==rider&&!o.finished&&(!o.lineId||o.lineId!==rider.lineId)&&Math.abs(o.distance-rider.distance)<1.5*this.unit*3&&Math.abs(o.laneOffset-rider.laneOffset)<22&&[ACTION.ATTACK,ACTION.DEFEND,ACTION.FULL_CONTEST].includes(o.action)))factor*=1+T.sbc;
  }
  if([ACTION.SAVE_ENERGY,ACTION.YIELD,ACTION.RETREAT].includes(plan.action))factor=.55;
  // Slipstream: riding close behind someone in the same corridor saves energy.
  let draft=1;
  if(this.mode!==RACE_MODE.TEACHER){
   // 風よけは前の選手にぴったり付いているときに一番効き、車間が空くほど弱くなる (口が空くと一気に脚を使い、さらに離れる=千切れ)
   const T=globalThis.KF_TUNE??{},near=this.spacing.follow+(T.dn??2)*this.unit,fade=(T.df??10)*this.unit;
   let best=0;
   for(const o of this.riders){if(o===rider||o.finished)continue;const g=o.distance-rider.distance;if(g>0&&g<near+fade&&Math.abs(o.laneOffset-rider.laneOffset)<11){
     // 他のラインの選手の後ろは、仲間の後ろほどぴったりとは付けない (締められる・車間が空く)。単騎はさらに付けにくい
     const mate=rider.lineId&&o.lineId===rider.lineId,k=mate?1:rider.role==='SOLO'&&!this.setup?.rules?.girls?(T.sd??.7):(T.xd??1);
     best=Math.max(best,(g<=near?1:1-(g-near)/fade)*k);}}
   draft=1-(T.draft??.4)*(rider.profile.draftSkill??.75)*best;
  }
  const load=(.0022+(this.mode===RACE_MODE.TEACHER?.0105:(globalThis.KF_TUNE?.k??.020))*demand*demand)*factor*draft/Math.max(.55,rider.profile.endurance);
  // 周長が違っても「残り2周で使える脚」は同じ: 長いバンクほど1mあたりの脚の減りを小さくする
  // (333バンクはそのまま = 短い直線で逃げが残りやすい。実データでも333は逃げの1着が多い)
  const scaleK=this.lapScale??1;
  const bankK=this.mode===RACE_MODE.TEACHER?1:scaleK>1?Math.pow(scaleK,-(globalThis.KF_TUNE?.bankE??.85)):Math.pow(scaleK,-(globalThis.KF_TUNE?.bank3??.75));
  rider.energy=clamp(rider.energy-load*bankK*dt,0,1);
 }

 _updateLaneMotion(rider, targetLane, plan, dt){
  const EPS=.02;
  const target=Number.isFinite(targetLane)?targetLane:rider.laneOffset;
  const delta=target-rider.laneOffset;
  if(Math.abs(delta)<EPS){
   rider.laneOffset=target;rider.laneVelocity=0;rider.visualAngleOffset*=Math.max(0,1-8*dt);rider.laneMotion=null;return;
  }

  // A target change creates one deterministic S-curve. We never LERP the
  // current position toward the target every frame; progress advances on the
  // fixed simulation clock and is mapped by cubic smoothstep.
  if(!rider.laneMotion || Math.abs(rider.laneMotion.target-target)>.25){
   const rate=Math.max(.75,plan.laneRate??2.2);
   // 横へ動く速さ: 実際の選手は1車分 (約0.7m) 横へ動くのに0.5〜1秒くらいかける (横の速さ 1〜1.5m/s)
   const T=globalThis.KF_TUNE??{},teach=this.mode===RACE_MODE.TEACHER;
   const duration=clamp(Math.abs(delta)/(rate*(teach?12:(T.lr??8))),teach?.28:(T.lmin??.28),teach?1.35:(T.lmax??2));
   rider.laneMotion={start:rider.laneOffset,target,elapsed:0,duration};
  }
  const m=rider.laneMotion;
  const prev=rider.laneOffset;
  m.elapsed=Math.min(m.duration,m.elapsed+dt);
  const t=clamp(m.elapsed/m.duration,0,1);
  const e=t*t*(3-2*t); // cubic ease-in-out / S curve
  rider.laneOffset=m.start+(m.target-m.start)*e;
  rider.laneVelocity=(rider.laneOffset-prev)/Math.max(dt,1e-6);
  rider.visualAngleOffset=clamp(rider.laneVelocity*.012,-.22,.22);
  if(t>=1){rider.laneOffset=m.target;rider.laneMotion=null;rider.laneVelocity=0;}
 }

 _resolveExclusiveSlot(rider,next){
  // Bounding slot: longitudinal 13.5m applies only to the same running
  // corridor. Parallel riders remain legal when lateral separation is clear.
  const MIN_GAP=this.spacing.min, SAME_CORRIDOR=11.0;
  let safe=next;
  for(const other of this.riders){
   if(other.number===rider.number||other.finished)continue;
   if(Math.abs(other.laneOffset-rider.laneOffset)>=SAME_CORRIDOR)continue;
   if(other.distance<=rider.distance)continue;
   const cap=other.distance-MIN_GAP;
   if(safe>cap)safe=Math.max(rider.distance,cap); // never reverse
  }
  return safe;
 }

 _laneBlocked(rider,laneBefore){
  const MIN_GAP=this.spacing.min,SAME_CORRIDOR=11.0,CUT_IN_GAP=this.spacing.cutIn;
  for(const other of this.riders){
   if(other.number===rider.number||other.finished)continue;
   if(Math.abs(other.distance-rider.distance)>=MIN_GAP)continue;
   // Cutting in front of someone is allowed once we are clearly ahead of him (CUT_IN_GAP);
   // he then simply cannot close up below the follow spacing.
   if(other.distance<=rider.distance-CUT_IN_GAP){
    // ...but not between a rider and the wheel he is following (that would split someone else's line).
    const wheel=other.followTargetNumber?this.rider(other.followTargetNumber):null;
    const splitting=wheel&&!wheel.finished&&wheel.number!==rider.number&&wheel.distance>rider.distance&&wheel.distance-other.distance<this.spacing.follow*2.2
      &&Math.abs(wheel.laneOffset-rider.laneOffset)<SAME_CORRIDOR&&!(rider.lineId&&rider.lineId===other.lineId);
    if(!splitting)continue;
   }
   const wasClear=Math.abs(other.laneOffset-laneBefore)>=SAME_CORRIDOR;
   const nowInside=Math.abs(other.laneOffset-rider.laneOffset)<SAME_CORRIDOR;
   const closer=Math.abs(other.laneOffset-rider.laneOffset)<Math.abs(other.laneOffset-laneBefore);
   if(nowInside&&(wasClear||closer))return other;
  }
  return null;
 }

 _getOuterLaneLoad(rider){
  const outside=Math.max(0,rider.laneOffset-TRACK_LANE.INNER);
  return clamp(outside/900,0,.065);
 }

 _getBlockResistance(rider){
  if(this.mode!==RACE_MODE.TEACHER){
   // Any rider of another line that is actively BLOCKing nearby slows this rider.
   let resistance=0;
   for(const blocker of this.riders){
    if(blocker.finished||blocker.number===rider.number||blocker.action!==ACTION.BLOCK)continue;
    if(blocker.lineId&&blocker.lineId===rider.lineId)continue;
    // ブロックが効くのは、すぐ横に並んできた相手だけ (前後1台分ほど・外側)
    const longitudinal=Math.abs(blocker.distance-rider.distance),lateral=Math.abs(blocker.laneOffset-rider.laneOffset),reach=(globalThis.KF_TUNE?.br??9)*this.unit;
    if(longitudinal>reach||lateral>26)continue;
    // closer (both along and across the track) = harder check
    const along=1-clamp(longitudinal/reach,0,1),across=1-clamp((lateral-11)/15,0,1);
    resistance=Math.max(resistance,along*across*(blocker.profile?.blockSkill??.75)*(globalThis.KF_TUNE?.blk??3.6));
   }
   return resistance;
  }
  if(!this.scenarioPhaseManager?.phase4BlockActive)return 0;
  const d=this.scenarioPhaseManager.definition;
  const attackLeader=this.rider(this.lineManager.leaderNumber(d.middleLineId));
  if(!attackLeader||rider.number!==attackLeader.number)return 0;
  const frontMembers=this.lineManager.members(d.frontLineId);
  const blocker=this.rider(frontMembers[1]);
  if(!blocker)return 0;
  const longitudinal=Math.abs(blocker.distance-rider.distance);
  const lateral=Math.abs(blocker.laneOffset-rider.laneOffset);
  if(longitudinal>22||lateral>26)return 0;
  const proximity=1-clamp(longitudinal/22,0,1);
  return proximity*(blocker.profile?.blockSkill??.75)*1.15;
 }

 _move(rider,plan,dt){
  rider.action=plan.action;rider.followTargetNumber=plan.followTargetNumber??null;
  let desired=Math.max(0,plan.targetSpeed);
  if([ACTION.ATTACK,ACTION.LINE_ATTACK].includes(plan.action) && rider.laneOffset>TRACK_LANE.ATTACK){
   desired*=1-this._getOuterLaneLoad(rider);
  }
  desired=Math.max(0,desired-this._getBlockResistance(rider));
  // 牽制した側も、横へ振ったぶん前へ進む勢いを失う
  if(this.mode!==RACE_MODE.TEACHER&&plan.action===ACTION.BLOCK)desired=Math.max(0,desired-(globalThis.KF_TUNE?.bsp??0));
  // Boxed in by a rider slightly ahead of us: ease off so we can slip behind him and change lanes.
  // (Without this two riders can lock each other side by side forever.)
  // ただし前の選手に付いている(追走中で、その車輪がすぐ前にある)なら下げない: 横に並ばれても今の走路で車輪に付いて粘る
  // (下げると、並んできた選手に位置を奪われる。3番手が他のラインに割り込まれて最後尾まで下がる原因だった)
  const wheel=plan.action===ACTION.FOLLOW&&plan.followTargetNumber?this.rider(plan.followTargetNumber):null;
  const holdingWheel=wheel&&!wheel.finished&&wheel.distance>rider.distance&&wheel.distance-rider.distance<this.spacing.follow*1.8&&(globalThis.KF_TUNE?.hw2??1);
  // (最後の直線では下げて外へ回り直す時間がない。包まれても、その場で踏み続ける)
  if(this.mode!==RACE_MODE.TEACHER&&rider.boxedFor>.6&&!holdingWheel&&!(plan.action===ACTION.FINAL_SPRINT&&(globalThis.KF_TUNE?.fsbox??1))){
   const box=this.rider(rider.boxedBy);
   if(box&&!box.finished&&box.distance>=rider.distance&&box.action!==ACTION.YIELD)desired=Math.min(desired,Math.max(PACE_FLOOR,box.speed-1.5));
  }
  // 自律モードでは、誘導員が外れたあとに歩くような速度まで落ちることはない (下げるときを除く)
  if(this.mode!==RACE_MODE.TEACHER&&this.pacer.state==='EXITED'&&plan.action!==ACTION.RETREAT)desired=Math.max(desired,PACE_FLOOR);
  if(!plan.scenarioControlled && rider.energy<.18)
    desired=Math.min(desired,rider.profile.topSpeed*(.72+1.2*rider.energy));
  const prev=rider.speed;
  const naturalAccel=(rider.profile.baseAcceleration??4)*(.65+.55*rider.profile.acceleration);
  const accelBase=Math.min(plan.maxAccel??naturalAccel,naturalAccel*1.55);
  // 競輪の自転車にブレーキはない。脚でペダルを押さえて緩めるだけなので、急には遅くならない (実際の時計で1.5〜2m/s²くらいまで)
  const T_=globalThis.KF_TUNE??{},naturalBrake=this.mode===RACE_MODE.TEACHER?(plan.action===ACTION.RETREAT?2.4:plan.action===ACTION.YIELD?2.0:3.7):(plan.action===ACTION.RETREAT?(T_.brR??1.8):plan.action===ACTION.YIELD?(T_.brY??1.6):plan.action===ACTION.FOLLOW?(T_.brF??3.2):(T_.brN??2.4));
  const braking=Math.min(plan.maxBrake??naturalBrake,4.4);
  if(rider.speed<desired)rider.speed=Math.min(desired,rider.speed+accelBase*dt);
  else rider.speed=Math.max(desired,rider.speed-braking*dt);
  rider.speed=Math.max(0,rider.speed); // reverse is impossible

  const laneBefore=rider.laneOffset;
  this._updateLaneMotion(rider,plan.laneTarget,plan,dt);
  const blockedBy=this.mode!==RACE_MODE.TEACHER?this._laneBlocked(rider,laneBefore):null;
  if(blockedBy){
   // Cannot move sideways into a rider who is right next to us: hold the line.
   rider.laneOffset=laneBefore;rider.laneMotion=null;rider.laneVelocity=0;
   rider.boxedBy=blockedBy.number;rider.boxedFor=(rider.boxedFor??0)+dt;
  }else{rider.boxedBy=null;rider.boxedFor=0;}

  // コーナーで外を回ると遠回りになる (捲りは脚を使う)
  const geo=this.mode!==RACE_MODE.TEACHER?pathFactor(rider.distance,rider.laneOffset,TRACK_LANE.INNER,this.profile.TRACK_LENGTH):1;
  let next=rider.distance+rider.speed*dt*geo;
  const target=rider.followTargetNumber?this.rider(rider.followTargetNumber):null;
  if(target&&!target.finished&&target.distance>rider.distance&&plan.action===ACTION.FOLLOW){
   next=Math.min(next,target.distance-this.spacing.min);
  }
  next=this._resolveExclusiveSlot(rider,next);
  // 前に止められて進めなかった分は、速度も前に合わせて落とす (壁の後ろで空回りしない)
  if(this.mode!==RACE_MODE.TEACHER&&(globalThis.KF_TUNE?.sc??1)){const moved=Math.max(0,next-rider.distance)/Math.max(dt*geo,1e-6);if(moved<rider.speed-.05)rider.speed=Math.max(moved,rider.speed-(globalThis.KF_TUNE?.scr??6)*dt);}
  rider.distance=Math.max(rider.distance,next);
  rider.acceleration=(rider.speed-prev)/Math.max(dt,1e-6);
 }

 // 実際の時間・速さ: レースの計算 (AIの判断・脚の減り・位置) はそのままで、時計だけを実際の競輪に合わせて読み替える。
 // 計算の中の1秒 = 実際の 1/speedScale 秒、計算の中の速さ×speedScale = 実際の速さ (どちらで見ても同じ場所・同じ着順)。
 // これで最終周が約23秒・最高速が70km/h台前半・上がり200mが11秒台になる。ガールズ・A級はクラスの分だけ遅い
 // 再生の始まり (残り2周=赤板の手前) の速さ。実際はこのあたりで誘導員がペースを上げていて40km/h前後
 _startSpeed(){return this.mode===RACE_MODE.TEACHER?this.profile.FORMATION_SPEED:(globalThis.KF_TUNE?.fs??11.5);}
 realSpeed(v){return this.mode===RACE_MODE.TEACHER?v:v*this.clockScale;}
 realTime(t){return this.mode===RACE_MODE.TEACHER?t:t/this.clockScale;}
 _recordFinish(rider){rider.coastDistance=rider.distance-this.totalDistance;rider.distance=this.totalDistance+rider.coastDistance;rider.finished=true;
  // 写真判定: 同じ計算の刻みでゴールした選手は、線を越えた正確な時刻で着順を決める
  rider.finishTime=this.elapsedTime-(rider.coastDistance/Math.max(rider.speed,1));this.ranking.push({rank:0,number:rider.number,lineId:rider.lineId,time:rider.finishTime,margin:''});}
 _finalizeRanking(){
  this.ranking.sort((a,b)=>a.time-b.time||a.number-b.number);
  // 着差: 前の選手とのゴールの時間差を、自転車1台分(約1.8m)の長さに直して表す
  this.ranking.forEach((item,index)=>{
   item.rank=index+1;
   if(index===0){item.margin='';return;}
   const len=(item.time-this.ranking[index-1].time)*18/1.8;
   item.margin=len<0.08?'同着に近い':len<0.25?'タイヤ差':len<0.5?'1/2車輪':len<0.8?'1/2車身':len<1.3?'1車身':len<1.8?'1車身半':len<2.6?'2車身':len<4?`${Math.round(len)}車身`:'大差';
  });
 }

 _step(dt){
  this.elapsedTime+=dt;
  const teacher=this.mode===RACE_MODE.TEACHER;
  if(teacher)this.scenarioPhaseManager.update(this,dt);
    this._updatePacer(dt);
  const plans=new Map();
  for(const rider of this.riders)if(!rider.finished)plans.set(rider.number,teacher?this.scenarioPhaseManager.plan(rider,this):this.raceAI.plan(rider,this,dt));
  for(const rider of this.riders){
   if(rider.finished){
    // After the line: keep rolling and ease off instead of stacking everyone on the finish line.
    rider.speed=Math.max(6,rider.speed-2.2*dt);rider.coastDistance=(rider.coastDistance??0)+rider.speed*dt;
    rider.distance=this.totalDistance+rider.coastDistance;rider.action=ACTION.FADE;continue;
   }
   const plan=plans.get(rider.number);this._applyEnergy(rider,plan,dt);const before=rider.distance;this._move(rider,plan,dt);
   if(before<this.totalDistance&&rider.distance>=this.totalDistance)this._recordFinish(rider);
  }
  const leaderDistance=this.riders.reduce((m,r)=>Math.max(m,r.distance),0),triggered=this.raceClock.update(this.pacer.distance,leaderDistance,this);
  this.recorder.observe(this);
  if(triggered.includes('Bell')){this.bellRung=true;this.emitDecision({category:'BELL',message:teacher?'打鐘。教材シナリオを継続':'打鐘！ 鐘が鳴って、ここから一気にペースが上がる'});this.onBellCallback?.();}
 }

 update(dt){
  if(!this.isStarted)return;
  // Rendering FPS and playback speed never change the simulation quantum.
  // 0.5x/1x/2x/3x only changes how quickly fixed 1/120s ticks are consumed.
  this.accumulator+=clamp(Number(dt)||0,0,.1)*this.timeScale;
  const maxTicks=48;
  let ticks=0;
  while(this.accumulator+1e-12>=this.fixedStep && ticks<maxTicks){
   this._step(this.fixedStep);
   this.accumulator-=this.fixedStep;
   ticks++;
  }
  if(this.riders.every(r=>r.finished)){this.isStarted=false;this.accumulator=0;this._finalizeRanking();this.onFinishCallback?.(this.ranking.map(x=>({...x})));}
 }

 // 「赤板から見る」などのため、表示せずに指定の残り距離まで一気に進める
 fastForwardTo(remaining){
  if(!this.isStarted)this.start();
  let guard=0;
  while(this.raceClock.remainingDistance>remaining&&!this.riders.every(r=>r.finished)&&guard<200000){this._step(this.fixedStep);guard++;}
  this.accumulator=0;
 }

 getDiagnostics(){
  const gaps=[];
  for(const rider of this.riders){
   if(rider.finished)continue;
   const target=rider.followTargetNumber?this.rider(rider.followTargetNumber):null;
   if(target&&!target.finished&&target.distance>rider.distance){
    gaps.push({number:rider.number,frontNumber:target.number,gap:target.distance-rider.distance});
   }
  }
  return {gaps,minGap:gaps.length?Math.min(...gaps.map(x=>x.gap)):null,maxGap:gaps.length?Math.max(...gaps.map(x=>x.gap)):null};
 }

 // 展開の文章と決まり手 (レース後、または途中までの内容で)
 getStory(){
  const ranking=[...this.ranking].sort((a,b)=>a.time-b.time||a.number-b.number);
  return buildStory({setup:this.setup,prediction:this.prediction,snapshots:this.recorder.snapshots,logs:this.decisionLogs,ranking,names:this.setup.meta?.names??{}});
 }

 getState(){return{trackLength:this.profile.TRACK_LENGTH,lapScale:this.lapScale,snapshots:this.recorder.snapshots,riders:this.riders,pacer:this.pacer,ranking:this.ranking,isStarted:this.isStarted,elapsedTime:this.elapsedTime,totalDistance:this.totalDistance,bellRung:this.bellRung,diagnostics:this.getDiagnostics(),raceClock:this.raceClock,raceEvents:this.raceEvents,decisionLogs:this.decisionLogs,prediction:this.prediction,mode:this.mode,scenario:this.mode===RACE_MODE.TEACHER?this.scenarioPhaseManager.state():null,protocol:{state:this.keirinProtocol.state,pacerCutLineId:this.keirinProtocol.pacerCutLineId,frontLineId:this.keirinProtocol.frontLineId,pacerCutLeaderNumber:this.keirinProtocol.pacerCutLeaderNumber,frontLeaderNumber:this.keirinProtocol.frontLeaderNumber,frontResponse:this.keirinProtocol.frontResponse},setup:this.setup,lines:this.lineManager.linesArray()};}
}

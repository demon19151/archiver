import { randomBytes } from './compression.js';

// Generated without TestFile: binary dumps, repeated records and case/tails.
export function representationFixtures(seed=0x41729abc){
  const block=randomBytes(14000,seed),data=Buffer.concat([block,block,randomBytes(4000,seed^0x5a5a5a5a)]);
  const lines=(bytes,upper=false)=>bytes.toString('hex').match(/.{1,128}/g).map(line=>upper?line.toUpperCase():line).join('\r\n');
  return [
    ['hex-dump',Buffer.from('BEGIN payload\r\n'+lines(data)+'\r\nEND payload\r\n')],
    ['hex-upper-records',Buffer.from(Array.from({length:50},(_,i)=>`record ${i}\n${lines(block.subarray((i%10)*128,(i%10)*128+256),true)}\n`).join(''))],
    ['hex-mixed-case-tail',Buffer.concat([Buffer.from('header\0\xff','latin1'),Buffer.from(lines(data)),Buffer.from('\n'+ 'aB'.repeat(50)+'\n'+ 'f'.repeat(33)+'\ntail')])]
  ];
}

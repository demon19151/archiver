// Separate long hexadecimal runs from surrounding bytes. The map preserves
// their positions and letter case; mixed-case runs stay in the literal lane.
function put(value,out){do{out.push((value&127)|(value>=128?128:0));value=Math.floor(value/128);}while(value);}
function get(input,state){let value=0;for(let shift=0;shift<=28;shift+=7){if(state.at>=input.length)throw new Error('Truncated hex map');const b=input[state.at++];value+=(b&127)*2**shift;if(!(b&128))return value;}throw new Error('Invalid hex map');}
export function splitHexLanes(input){
  const text=[],binary=[],map=[];let position=0,count=0,total=0;
  for(const match of input.toString('latin1').matchAll(/[0-9a-fA-F]{32,}/g)){
    const run=match[0];
    if((run.length&1)||(/[a-f]/.test(run)&&/[A-F]/.test(run)))continue;
    const gap=match.index-position;
    text.push(input.subarray(position,match.index));binary.push(Buffer.from(run,'hex'));
    put(gap,map);put(run.length+Number(/[A-F]/.test(run)),map);
    total+=run.length;count++;position=match.index+run.length;
  }
  if(!count||total<1024||total<input.length/8)return null;
  text.push(input.subarray(position));
  return {text:Buffer.concat(text),binary:Buffer.concat(binary),map:Buffer.from(map),count};
}
export function joinHexLanes(text,binary,map,count,size){
  if(!Number.isInteger(count)||count<1||count>size/32)throw new Error('Invalid hex count');
  const output=Buffer.alloc(size),state={at:0};let written=0,literal=0,source=0;
  for(let n=0;n<count;n++){
    const gap=get(map,state),code=get(map,state),upper=code&1,length=code-upper;
    if(length<32||gap>text.length-literal||length/2>binary.length-source||gap+length>size-written)throw new Error('Invalid hex lane');
    text.copy(output,written,literal,literal+gap);written+=gap;literal+=gap;
    for(let at=0;at<length/2;at++){
      const byte=binary[source++];
      for(const nibble of [byte>>>4,byte&15])output[written++]=nibble<10?48+nibble:(upper?55:87)+nibble;
    }
  }
  if(state.at!==map.length||source!==binary.length||text.length-literal!==size-written)throw new Error('Hex lane size mismatch');
  text.copy(output,written,literal);return output;
}
